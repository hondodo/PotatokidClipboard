'use strict';
// 电台字幕旁路（伪流式）：纯函数（清洗/换行/公共前缀/能量）+ 伪流式状态机 + 旁路 ffmpeg 生命周期。
// 不接真实 ffmpeg / SenseVoice：用假子进程、本地 HTTP 桩和同步回调验证接线。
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

test('sanitize：段尾句号/逗号收敛掉，问号感叹号保留', () => {
    assert.equal(sub.sanitize('今日天气好好。'), '今日天气好好');
    assert.equal(sub.sanitize('我哋去饮茶，'), '我哋去饮茶');
    assert.equal(sub.sanitize('下一段接着讲，。'), '下一段接着讲');
    assert.equal(sub.sanitize('第一句。第二句。'), '第一句。第二句');
    assert.equal(sub.sanitize('你食咗饭未？'), '你食咗饭未？');
    assert.equal(sub.sanitize('真係好正！'), '真係好正！');
    assert.equal(sub.sanitize('好。'), '');
});

test('wrapLines/paginate：每行中文 12px/ASCII 6px 不超 116px，分页不丢字', () => {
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

test('commonPrefix：取相邻两次 tick 的公共前缀（防抖用）', () => {
    assert.equal(sub.commonPrefix('现在播重', '现在播放天气'), '现在播');
    assert.equal(sub.commonPrefix('现在播放天气', '现在播放天气预报'), '现在播放天气');
    assert.equal(sub.commonPrefix('', '现在播'), '');
    assert.equal(sub.commonPrefix('完全不同', '另一个'), '');
});

function tone(ms, amp = 6000) {
    const n = Math.round((16000 * ms) / 1000);
    const buf = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((i / 16) * Math.PI * 2) * amp), i * 2);
    return buf;
}
function silence(ms) { return Buffer.alloc(Math.round((16000 * ms) / 1000) * 2); }

// 可手动放行的 STT 桩：每次调用保存回调，测试里逐次 resolve。
function stubTranscribe() {
    const calls = [];
    const fn = (pcm, cb) => { const c = { len: pcm.length, cb, done: false }; calls.push(c); return true; };
    const reply = (i, text) => { const c = calls[i]; c.done = true; c.cb(null, { ok: true, text }); };
    return { fn, calls, reply };
}

test('伪流式：每 1s tick 重解码前缀并整行覆盖；静音定稿后滚动保留末行', () => {
    let now = 1000;
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: () => now, releaseMs: 0 });
    // 1.1s 语音 → 触发一次 1.0s 前缀 tick
    ps.feed(tone(1100));
    assert.equal(st.calls.length, 1, '满 1s 发起一次前缀解码');
    assert.equal(st.calls[0].len, sub.TICK_BYTES, '前缀长度=1s');
    st.reply(0, '现在播重');
    let p = ps.latest();
    assert.equal(p.text, '现在播重');
    const seq1 = p.seq;
    // 再 1s 语音 → 第二次 tick（2s 前缀），整行覆盖（不防抖）
    ps.feed(tone(1000));
    assert.equal(st.calls.length, 2);
    assert.equal(st.calls[1].len, sub.TICK_BYTES * 2, '第二 tick 送整句 2s 前缀');
    st.reply(1, '现在播放天气');
    p = ps.latest();
    assert.equal(p.text, '现在播放天气', '整行覆盖为最新结果');
    assert.ok(p.seq > seq1);
    // 停顿 300ms 定稿：最终解码整句（2s+），进滚动行缓冲
    ps.feed(silence(400));
    assert.equal(st.calls.length, 3, '句界定稿发一次最终解码');
    assert.equal(st.calls[2].len, 67200, '定稿 PCM=整句语音 2.1s，不含句尾静音');
    st.reply(2, '现在播放天气预报');
    p = ps.latest();
    assert.equal(p.text, '现在播放天气预报');
    // 第二句开始时，第一句仍在保留的已定稿行里
    ps.feed(tone(1100));
    assert.equal(st.calls.length, 4);
    st.reply(3, '下面看看');
    p = ps.latest();
    const lines = p.text.split('\n');
    assert.equal(lines[lines.length - 1], '下面看看', '临时行在末行');
    assert.ok(p.text.includes('现在播放天气预报'), '上一句定稿保留在滚动行里');
});

test('伪流式：单句满 4s 强制定稿并开新句', () => {
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, releaseMs: 0 });
    ps.feed(tone(1100));
    st.reply(0, '一二三四');
    ps.feed(tone(1000));                       // 累计 2.1s
    st.reply(1, '一二三四五六');
    ps.feed(tone(1000));                       // 累计 3.1s
    st.reply(2, '一二三四五六七八');
    ps.feed(tone(1000));                       // 累计 4.1s → 到窗口强制 boundary，发定稿
    const finalIdx = st.calls.findIndex(c => c.len >= sub.WINDOW_BYTES);
    assert.ok(finalIdx >= 0, '满 4s 窗口发定稿解码');
    st.reply(finalIdx, '一二三四五六七八九十');
    ps.feed(tone(1100));                       // 新句
    const last = st.calls[st.calls.length - 1];
    assert.equal(last.len, sub.TICK_BYTES, '新句从 1s 前缀重新起算，不带上一句');
});

test('伪流式：静音不计入定稿 PCM', () => {
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, releaseMs: 0 });
    ps.feed(tone(1100));
    st.reply(0, '第一句');
    ps.feed(silence(400));                     // 定稿
    const finalCall = st.calls[st.calls.length - 1];
    assert.ok(finalCall.len >= sub.TICK_BYTES && finalCall.len <= sub.WINDOW_BYTES, '定稿 PCM 长度合理');
    st.reply(1, '第一句');
    assert.equal(ps.latest().text, '第一句');
});

test('伪流式：防抖开启时只提交相邻两次公共前缀，不回跳', () => {
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, debounce: () => true, releaseMs: 0 });
    ps.feed(tone(1100));
    st.reply(0, '现在播重');
    assert.equal(ps.latest(), null, '首次 tick 无「上一次」可比较，公共前缀为空');
    ps.feed(tone(1000));
    st.reply(1, '现在播放天气');
    assert.equal(ps.latest().text, '现在播', '第二次只提交公共前缀');
    ps.feed(tone(1000));
    st.reply(2, '现在播放天气预报');
    assert.equal(ps.latest().text, '现在播放天气');
});

test('伪流式：同一文本不重复发布、15s 无新页过期返回 null', () => {
    let now = 50000;
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: () => now, releaseMs: 0 });
    ps.feed(tone(1100));
    st.reply(0, '同样的文本');
    const p1 = ps.latest();
    assert.ok(p1);
    ps.feed(tone(1000));
    st.reply(1, '同样的文本');
    assert.equal(ps.latest().seq, p1.seq, '文本没变不递增 seq');
    now += sub.PAGE_FRESH_MS + 1;
    assert.equal(ps.latest(), null, '超过 15s 不再下发');
});

test('语音门限：底噪被伴奏抬到上限时，人声仍判为语音（否则字幕冻住）', () => {
    // 线上实测：noise 爬到 0.15（clamp 上限），旧阈值 0.375 远高于人声 RMS ~0.1，
    // 于是 speech 帧归零、tick=0，屏上只剩 keepalive 推同一页。
    assert.ok(sub.speechThreshold(0.15, 0.12) <= 0.04, '响节目里人声必须能进来');
    assert.ok(sub.speechThreshold(0.15, 0.3) <= 0.09);
    // 安静节目不受峰值封顶影响，仍按底噪的 2.5 倍
    assert.equal(sub.speechThreshold(0.01, 0.02), 0.012);
    assert.ok(sub.speechThreshold(0.01, 0.1) <= 0.03);
});

test('保活：文本不变时每 5s 递增 seq，播放期间字幕页不再 15s 掉', () => {
    let now = 1000;
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: () => now, releaseMs: 0 });
    ps.feed(tone(1100));
    st.reply(0, '一直显示这句');
    let p = ps.latest();
    assert.equal(p.text, '一直显示这句');
    // 之后没有新音频（识别空档），但设备一直在轮询：每满 5s 必须换一个 seq
    for (let i = 0; i < 6; i++) {
        const prev = p.seq;
        now += 1000;
        p = ps.latest();
        assert.ok(p, '1s 轮询不得过期');
        assert.equal(p.text, '一直显示这句', '保活不改变文本');
        assert.equal(p.seq, prev, '未满 5s 不递增');
        now += sub.KEEPALIVE_MS - 1000;
        p = ps.latest();
        assert.equal(p.seq, prev + 1, '满 5s 递增一次 seq');
        assert.equal(p.text, '一直显示这句');
    }
    // 没人轮询：仍然按 PAGE_FRESH_MS 过期，避免电台停了屏上永久挂着旧字幕
    now += sub.PAGE_FRESH_MS + 1;
    assert.equal(ps.latest(), null);
});

test('伪流式：并发忙时 transcribe 返回 false 会跳过本 tick，下个 tick 补', () => {
    let busy = true;
    const calls = [];
    const fn = (pcm, cb) => { if (busy) return false; calls.push({ len: pcm.length, cb }); return true; };
    const ps = sub.createPseudoStream({ transcribe: fn, releaseMs: 0 });
    ps.feed(tone(1100));
    assert.equal(calls.length, 0, '忙时跳过');
    ps.feed(tone(1000));
    assert.equal(calls.length, 0, '仍忙仍跳过');
    busy = false;
    ps.feed(tone(100));                        // 再给一点音频补 tick
    assert.equal(calls.length, 1, '空闲后补发一个 tick');
    assert.equal(calls[0].len, 67200 + 1600, '补发时送当前整句前缀 2.15s');
});

test('伪流式：ctx 过期（定稿/新句）后丢弃旧 tick 回调', () => {
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, releaseMs: 0 });
    ps.feed(tone(1100));
    assert.equal(st.calls.length, 1);
    ps.feed(silence(400));                     // 定稿使上一 tick 失效，并发起最终解码
    assert.equal(st.calls.length, 2, '定稿请求已发出');
    st.reply(0, '迟到的旧结果');                // 旧 tick 的迟到回调
    assert.equal(ps.latest(), null, '旧句回调不得上屏');
    st.reply(1, '最终定稿');
    assert.equal(ps.latest().text, '最终定稿', '定稿结果正常上屏');
});

test('伪流式：reset 清空全部状态', () => {
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, releaseMs: 0 });
    ps.feed(tone(1100));
    st.reply(0, '有效文本');
    assert.ok(ps.latest());
    ps.reset();
    assert.equal(ps.latest(), null);
});

// 假时钟驱动拍节流：now() 手动推进、定时器不真跑（直接调 pump）。
function pacedClock() {
    let t = 1000;
    const timers = [];
    return {
        now: () => t,
        advance(ms) { t += ms; },
        setTimer: (fn, wait) => { timers.push({ fn, at: t + wait }); return timers.length; },
        clearTimer: id => { timers[id - 1] = null; },
        fireDue() { for (const tm of timers) if (tm && tm.at <= t) { tm.fn(); } },
    };
}

test('放出按墙钟折算：队列空转几秒后再来一段，欠下的拍一次补齐（否则字幕越拖越远）', () => {
    const clock = pacedClock();
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    ps.feed(tone(1000));                 // 首拍立即放出
    st.reply(0, '第一拍');
    clock.advance(4000);                 // 墙钟走了 4s，中间没有音频（切台/卡顿）
    ps.feed(tone(3000));                 // 下一段 3s 一次到达
    ps.pump();
    assert.equal(ps.queuedBytes, 0, '欠下的拍要一次补齐，实际剩 ' + ps.queuedBytes + 'B');
});

test('突发拆分：3s 整段一次到达，按 1s 墙钟逐拍放出并逐拍解码', () => {
    const clock = pacedClock();
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    const burst = tone(3000);
    ps.feed(burst);
    // 起步多放一拍：一次放出 2s（抵掉识别 + 设备轮询的 ~1s 延后），余 1s 排队等拍
    assert.equal(st.calls.length, 1, '首拍立即解码 1s 前缀');
    assert.equal(st.calls[0].len, sub.TICK_BYTES);
    assert.equal(ps.queuedBytes, sub.TICK_BYTES, '余下 1s 排队等拍');
    st.reply(0, '第一拍');
    // 墙钟 1s：放第二拍 → 覆盖更长的前缀（起步已经多放一拍）
    clock.advance(1000);
    ps.pump();
    assert.equal(st.calls.length, 2, '第 2 拍');
    assert.ok(st.calls[1].len > st.calls[0].len, '第 2 拍覆盖更长前缀');
    st.reply(1, '第一拍第二拍第三拍');
    assert.equal(ps.latest().text, '第一拍第二拍第三拍', '3s 整段被摊成多次刷新');
    assert.equal(ps.queuedBytes, 0, '突发已全部放出');
    // 墙钟再 1s 没新音频：不再产生解码
    clock.advance(1000);
    ps.pump();
    assert.equal(st.calls.length, 2, '没新音频不空转解码');
});

test('突发拆分：7s 整段一次到达，4s 窗口切两句，之后每 1s 继续逐拍', () => {
    const clock = pacedClock();
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    ps.feed(tone(7000));
    // 首拍 1s
    st.reply(0, '一二三四五六七八');
    const seqAt = [];
    for (let i = 1; i <= 6; i++) {
        clock.advance(1000);
        ps.pump();
        // 每个新请求都立即回复（含定稿/临时）
        while (st.calls.length && !st.calls[st.calls.length - 1].done) {
            const idx = st.calls.findIndex(c => !c.done);
            st.reply(idx, '第' + (idx + 1) + '拍');
        }
        seqAt.push(ps.latest() ? ps.latest().seq : 0);
    }
    assert.equal(ps.queuedBytes, 0, '7s 全部放出');
    assert.ok(st.calls.length >= 7, '7 拍都有解码请求，实际 ' + st.calls.length);
    assert.ok(seqAt[seqAt.length - 1] > seqAt[0], '内容持续刷新');
});

test('突发拆分：源站 7s 分段到达间隔 7s，队列排空后等下段不重复放', () => {
    const clock = pacedClock();
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    ps.feed(tone(7000));
    let guard = 0;
    while (ps.queuedBytes > 0 && guard++ < 20) {
        clock.advance(1000);
        ps.pump();
        for (let i = 0; i < st.calls.length; i++) if (!st.calls[i].done) st.reply(i, '句' + i);
    }
    assert.equal(ps.queuedBytes, 0);
    const afterFirst = st.calls.length;
    // 再等 6 秒（到下一段 7s 到达前）都不应有新解码
    for (let i = 0; i < 6; i++) { clock.advance(1000); ps.pump(); }
    assert.equal(st.calls.length, afterFirst, '队列排空后空闲拍不产生解码');
    // 下一段 7s 到达：又能继续逐拍
    ps.feed(tone(7000));
    assert.ok(ps.queuedBytes > 0, '新段重新入队');
    clock.advance(1000); ps.pump();
    assert.ok(st.calls.length > afterFirst, '新段继续逐拍解码');
});

test('闭环对齐：设备缓冲大（6s）时保留积压，字幕不抢跑到直播边', () => {
    const clock = pacedClock();
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    ps.setDeviceBufferedMs(6000);        // 设备 6s 缓冲 → 目标积压 6-1.2=4.8s
    ps.feed(tone(10000));
    for (let i = 0; i < 12; i++) {
        clock.advance(1000);
        ps.pump();
        for (let j = 0; j < st.calls.length; j++) if (!st.calls[j].done) st.reply(j, '句' + j);
    }
    const qms = ps.queuedBytes / (sub.TICK_BYTES / 1000);
    assert.ok(qms > 2500, '不能把积压抽干（否则字幕抢到直播边变成提前），实际 ' + qms + 'ms');
    assert.ok(qms < 7000, '积压也不该继续上涨，实际 ' + qms + 'ms');
});

test('闭环对齐：设备缓冲小（300ms，卡顿后）时抽干积压，字幕贴住播放位置', () => {
    const clock = pacedClock();
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    ps.setDeviceBufferedMs(300);         // 缓冲比补偿量还小 → 目标积压 0
    ps.feed(tone(6000));
    for (let i = 0; i < 10; i++) {
        clock.advance(1000);
        ps.pump();
        for (let j = 0; j < st.calls.length; j++) if (!st.calls[j].done) st.reply(j, '句' + j);
    }
    assert.equal(ps.queuedBytes, 0, '积压必须追平到 0，实际 ' + ps.queuedBytes + 'B');
});

test('闭环对齐：没人上报 bufms 时保持旧的墙钟 1:1（老固件不受影响）', () => {
    const clock = pacedClock();
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    ps.setDeviceBufferedMs('bad');       // 非法值忽略
    ps.feed(tone(3000));
    clock.advance(1000); ps.pump();
    clock.advance(1000); ps.pump();
    assert.equal(ps.queuedBytes, 0, '3s 突发按 1s 一拍放完');
});

test('突发拆分：reset 清掉排队音频与定时器，之后 pump 不再放出旧数据', () => {
    const clock = pacedClock();
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    ps.feed(tone(3000));
    assert.equal(ps.queuedBytes, sub.TICK_BYTES * 1, '起步多放一拍，余 1s');
    ps.reset();
    assert.equal(ps.queuedBytes, 0, 'reset 清空队列');
    const before = st.calls.length;
    clock.advance(3000);
    ps.pump();
    assert.equal(st.calls.length, before, 'reset 后旧排队音频不再解码');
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

test('旁路 ffmpeg：关闭时不 spawn；开启后 PCM 交给 onChunk；stop 收尾', () => {
    const chunks = [];
    let enabled = false;
    const spawned = [];
    const engine = sub.createSubtitleEngine({
        ffmpegBin: 'fake-ffmpeg',
        spawnFn: () => { const c = fakeChild(); spawned.push(c); return c; },
        enabled: () => enabled,
        sttUrl: () => 'http://127.0.0.1:1/transcribe',
    });
    const tap = engine.createTap(chunk => chunks.push(chunk));
    tap.start();
    assert.equal(spawned.length, 0, '字幕关闭时不得起 ffmpeg');
    tap.feed(Buffer.alloc(1024));
    assert.equal(spawned.length, 0, 'feed 也不得偷偷起进程');

    enabled = true;
    tap.feed(Buffer.alloc(1024));
    assert.equal(spawned.length, 1, '开启后第一次 feed 启动旁路 ffmpeg');
    const child = spawned[0];
    const pcm = Buffer.alloc(6400, 1);
    child.stdout.emit('data', pcm);
    assert.equal(chunks.length, 1, 'PCM 原样交给 onChunk');
    assert.equal(chunks[0].length, 6400);

    tap.stop();
    assert.equal(child.stdin.ended, true);
    assert.equal(child.killed, true);
    assert.equal(tap.running, false);
    // 停掉后旧进程残留的 stdout 不能再喂给状态机（曾导致 pseudoStream 已置 null 时 .feed 抛 TypeError）。
    child.stdout.emit('data', Buffer.alloc(6400, 2));
    assert.equal(chunks.length, 1, 'stop 之后不再回调 onChunk');
});

test('STT 请求：16k WAV 上传并回调结果；并发上限生效', async () => {
    const received = [];
    let release;
    const server = http.createServer((req, res) => {
        const parts = [];
        req.on('data', c => parts.push(c));
        req.on('end', () => {
            const wav = Buffer.concat(parts);
            received.push(wav.length);
            assert.equal(wav.slice(0, 4).toString(), 'RIFF', '上传的必须是 WAV');
            release = () => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, text: '这里是中央人民广播电台' })); };
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const url = 'http://127.0.0.1:' + server.address().port + '/transcribe';
    const engine = sub.createSubtitleEngine({
        ffmpegBin: 'fake-ffmpeg', spawnFn: () => fakeChild(),
        enabled: () => true, sttUrl: () => url, maxActive: 1,
    });
    const got = [];
    assert.equal(engine.transcribe(Buffer.alloc(1600, 1), (err, out) => got.push(err || out)), true);
    assert.equal(engine.transcribe(Buffer.alloc(1600, 1), () => {}), false, '达到并发上限返回 false');
    await new Promise(r => setTimeout(r, 150));
    assert.equal(received.length, 1);
    assert.ok(received[0] > 1600, 'WAV 头 + PCM');
    release();
    await new Promise(r => setTimeout(r, 150));
    assert.equal(got[0].text, '这里是中央人民广播电台');
    server.close();
});

test('临时行只增不减：新一拍更短或空串时保留已显示文本，改写仍生效', () => {
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, releaseMs: 0 });
    ps.feed(tone(1100));
    st.reply(0, '现在播放天气预报');
    assert.equal(ps.latest().text, '现在播放天气预报');
    const seq1 = ps.latest().seq;
    // 第二拍整句重识别把尾字吞掉（新结果是旧文本的前缀）→ 屏上不得变短
    ps.feed(tone(1000));
    st.reply(1, '现在播放天气');
    assert.equal(ps.latest().text, '现在播放天气预报', '纯缩短时保留已显示文本');
    assert.equal(ps.latest().seq, seq1, '文本没变就不推进 seq');
    // 空串（模型偶发无输出）也不许把整行清掉
    ps.feed(tone(1000));
    st.reply(2, '');
    assert.equal(ps.latest().text, '现在播放天气预报', '空结果不得清空临时行');
    // 中间字符改写（真纠错）仍要换新结果
    ps.feed(tone(1000));
    st.reply(3, '现在播放天气预报员');
    assert.equal(ps.latest().text, '现在播放天气预报员', '变长照常覆盖');
});

test('定稿失败/空结果：回退用句内临时文本，整句不留洞', () => {
    const st = stubTranscribe();
    const ps = sub.createPseudoStream({ transcribe: st.fn, releaseMs: 0 });
    ps.feed(tone(1100));
    st.reply(0, '现在播报新闻');
    ps.feed(tone(1000));
    st.reply(1, '现在播报新闻联播');
    // 停顿定稿：最终解码失败
    ps.feed(silence(400));
    const finalIdx = st.calls.length - 1;
    assert.ok(st.calls[finalIdx].len > sub.TICK_BYTES, '定稿请求已发出');
    st.calls[finalIdx].cb(new Error('字幕识别超时'));
    let p = ps.latest();
    assert.equal(p.text, '现在播报新闻联播', '定稿失败回退临时文本，句子不消失');
    // 第二句：定稿返回空串（清洗后为空）同样回退
    ps.feed(tone(1100));
    st.reply(st.calls.length - 1, '下面看看天气');
    ps.feed(silence(400));
    st.calls[st.calls.length - 1].cb(null, { ok: true, text: '。' });
    p = ps.latest();
    const lines = p.text.split('\n');
    assert.equal(lines[lines.length - 1], '下面看看天气', '空结果也回退临时文本');
    assert.ok(p.text.includes('现在播报新闻联播'), '上一句仍在滚动区');
});

test('STT 响应一直滴数据不结束时，墙钟兜底只回调一次，不会永久占住并发名额', async () => {
    // 场景：对端一直发心跳/半截 JSON，socket 的 inactivity timeout 永不触发。
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.write('{"ok":true,');
            const tick = setInterval(() => { try { res.write(' '); } catch (_) {} }, 20);
            res.on('close', () => clearInterval(tick));
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const url = 'http://127.0.0.1:' + server.address().port + '/transcribe';
    let calls = 0;
    const err = await new Promise(resolve => {
        sub.postWav(url, sub.buildWav(Buffer.alloc(320)), 50, e => { calls++; resolve(e); });
    });
    assert.equal(calls, 1, '只能回调一次');
    assert.ok(err instanceof Error, '应报超时而不是静默挂住');
    await new Promise(r => setTimeout(r, 200));
    assert.equal(calls, 1, '兜底之后不得再回调');
    if (server.closeAllConnections) server.closeAllConnections();
    server.close();
});
