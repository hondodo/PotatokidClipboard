'use strict';
// 电台字幕旁路：纯函数（清洗/分页）+ 页面队列排期 + 旁路 ffmpeg 生命周期。
// 不接真实 ffmpeg / SenseVoice：用假子进程和本地 HTTP 桩验证接线。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const sub = require('../server/radio_subtitle');

test('sanitize：丢弃纯标点/语气词/英文幻觉，保留实义文本', () => {
    assert.equal(sub.sanitize(''), '');
    assert.equal(sub.sanitize('。，！？…'), '');
    assert.equal(sub.sanitize('Thank you.'), '');
    assert.equal(sub.sanitize('Yeah.'), '');
    assert.equal(sub.sanitize('[音乐]'), '');
    assert.equal(sub.sanitize('（掌声）'), '');
    assert.equal(sub.sanitize('嗯，'), '');
    assert.equal(sub.sanitize('一'), '');            // 太短，多为噪声
    assert.equal(sub.sanitize(' 中央人民广播电台 '), '中央人民广播电台');
    assert.equal(sub.sanitize('今日|天气\t晴'), '今日 天气 晴');
});

test('sanitize：5 秒硬切补的段尾句号/逗号收敛掉，问号感叹号保留', () => {
    assert.equal(sub.sanitize('今日天气好好。'), '今日天气好好');
    assert.equal(sub.sanitize('我哋去饮茶，'), '我哋去饮茶');
    assert.equal(sub.sanitize('下一段接着讲，。'), '下一段接着讲');
    // 句中句号是真实断句，只收敛最后一个
    assert.equal(sub.sanitize('第一句。第二句。'), '第一句。第二句');
    // 问号/感叹号有实义，不清洗
    assert.equal(sub.sanitize('你食咗饭未？'), '你食咗饭未？');
    assert.equal(sub.sanitize('真係好正！'), '真係好正！');
    // 去掉段尾标点后只剩一个字，仍按噪声丢弃
    assert.equal(sub.sanitize('好。'), '');
});

test('paginate：每页最多 4 行，中文 12px/ASCII 6px 不超 116px', () => {
    const text = '国务院新闻办公室今天举行新闻发布会，介绍当前经济运行情况并回答记者提问。';
    const pages = sub.paginate(text);
    assert.ok(pages.length >= 1);
    for (const page of pages) {
        const lines = page.split('\n');
        assert.ok(lines.length <= 4, '每页最多 4 行');
        for (const line of lines) {
            const width = [...line].reduce((n, ch) => n + (ch.charCodeAt(0) < 256 ? 6 : 12), 0);
            assert.ok(width <= 116, '行宽 ' + width + ' 超过 116px: ' + line);
        }
    }
    assert.equal(pages.join('').replace(/\n/g, ''), text, '分页不丢字');
});

test('分页队列：按阅读时长排期，只取已到点且 15s 内的最新页', () => {
    let now = 1000;
    const q = sub.createPageQueue({ now: () => now });
    const pushed = q.push('第一段新闻内容');
    assert.equal(pushed.length, 1);
    assert.equal(q.latest().seq, pushed[0].seq, '刚推入应立即可取');
    // 同一段文本重复推送不产生新页
    assert.deepEqual(q.push('第一段新闻内容'), []);
    // 第二段：第一页读完（dwell）之前不能提前露出
    const before = q.latest().seq;
    const next = q.push('第二段新闻内容');
    assert.equal(next.length, 1);
    now += Math.max(0, next[0].at - now) - 1;
    assert.equal(q.latest().seq, before, '第二页未到点不得下发');
    now = next[0].at;
    assert.equal(q.latest().seq, next[0].seq, '到点后切到第二页');
    // 超过 15s 没有新页：字幕过期，交给固件自动退回
    now += sub.PAGE_FRESH_MS + 1;
    assert.equal(q.latest(), null, '过期页不得再下发');
    q.push('第三段新闻内容');
    q.clear();
    assert.equal(q.size, 0);
});

function fakeChild() {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { writableLength: 0, written: [], ended: false, write(b) { this.written.push(b); }, end() { this.ended = true; } };
    child.killed = false;
    child.kill = () => { child.killed = true; };
    return child;
}

test('旁路 ffmpeg：关闭时不 spawn；开启后按 5s 切段送 STT；stop 收尾', async () => {
    const texts = [];
    const received = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const wav = Buffer.concat(chunks);
            received.push(wav.length);
            assert.equal(wav.slice(0, 4).toString(), 'RIFF', '上传的必须是 WAV');
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ ok: true, text: '这里是中央人民广播电台' }));
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const url = 'http://127.0.0.1:' + server.address().port + '/transcribe';

    let enabled = false;
    const spawned = [];
    const engine = sub.createSubtitleEngine({
        ffmpegBin: 'fake-ffmpeg',
        spawnFn: () => { const c = fakeChild(); spawned.push(c); return c; },
        enabled: () => enabled,
        sttUrl: () => url,
    });
    const tap = engine.createTap(t => texts.push(t));
    tap.start();
    assert.equal(spawned.length, 0, '字幕关闭时不得起 ffmpeg');
    tap.feed(Buffer.alloc(1024));
    assert.equal(spawned.length, 0, 'feed 也不得偷偷起进程');

    enabled = true;
    const pcm = Buffer.alloc(sub.SEGMENT_BYTES + 100, 1);
    tap.feed(pcm);
    assert.equal(spawned.length, 1, '开启后第一次 feed 启动旁路 ffmpeg');
    const child = spawned[0];
    child.stdout.emit('data', pcm);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(received.length, 1, '满 5s PCM 才送一次识别');
    assert.ok(received[0] > sub.SEGMENT_BYTES, 'WAV 头 + 5s 数据');
    assert.deepEqual(texts, ['这里是中央人民广播电台'], '识别文本进页面队列');

    tap.stop();
    assert.equal(child.stdin.ended, true);
    assert.equal(child.killed, true);
    assert.equal(tap.running, false);
    server.close();
});

test('识别结果被清洗后为空时不会渲染成字幕', async () => {
    const texts = [];
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, text: 'Thank you.' })); });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    let child = null;
    const engine = sub.createSubtitleEngine({
        spawnFn: () => { child = fakeChild(); return child; },
        enabled: () => true,
        sttUrl: () => 'http://127.0.0.1:' + server.address().port + '/transcribe',
    });
    const tap = engine.createTap(t => texts.push(t));
    tap.start();
    child.stdout.emit('data', Buffer.alloc(sub.SEGMENT_BYTES, 1));
    await new Promise(r => setTimeout(r, 200));
    tap.stop();
    assert.deepEqual(texts, [], '幻觉文本不得进入字幕');
    server.close();
});
