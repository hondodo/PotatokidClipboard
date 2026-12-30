'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const lrc = require('../server/music_lrc');

test('decodeLrc：UTF-8（含 BOM/CRLF）、UTF-16LE/BE、GBK 都能解成 UTF-8', () => {
    const text = '[ti:轻轻地告诉你]\n[00:00.50]轻轻地告诉你\r\n[00:03.20]月亮惹的祸';
    assert.equal(lrc.decodeLrc(Buffer.from(text, 'utf8')), text.replace(/\r\n/g, '\n'));
    assert.equal(lrc.decodeLrc(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')])),
        text.replace(/\r\n/g, '\n'));
    assert.equal(lrc.decodeLrc(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])), text.replace(/\r\n/g, '\n'));
    assert.equal(lrc.decodeLrc(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()])), text.replace(/\r\n/g, '\n'));
    assert.equal(lrc.decodeLrc(Buffer.from(text, 'utf16le')), text.replace(/\r\n/g, '\n'));
    // "轻轻地告诉你" 的 GBK 字节
    const gbkLyrics = Buffer.from([0xc7, 0xe1, 0xc7, 0xe1, 0xb5, 0xd8, 0xb8, 0xe6, 0xcb, 0xdf, 0xc4, 0xe3]);
    const gbk = Buffer.concat([Buffer.from('[ti:', 'ascii'), gbkLyrics, Buffer.from(']\n[00:01.00]', 'ascii'), gbkLyrics]);
    const out = lrc.decodeLrc(gbk);
    assert.ok(out.includes('轻轻地告诉你'));
});

test('parseLrc：多时间戳、两位/三位小数、元信息与空行忽略、按时间升序', () => {
    const src = [
        '[ti:Test]', '[ar:Singer]', '[offset:0]', '',
        '[00:03.20][00:10]第二句',
        '[00:00.50]第一句',
        '[01:02.345]第三句',
        '不是时间标签',
    ].join('\r\n');
    const rows = lrc.parseLrc(src);
    assert.deepEqual(rows, [
        { ms: 500, text: '第一句' },
        { ms: 3200, text: '第二句' },
        { ms: 10000, text: '第二句' },
        { ms: 62345, text: '第三句' },
    ]);
});

test('splitLrcFilename + matchLyricsToTracks：精确/宽松/唯一歌名命中，歧义不猜', () => {
    assert.deepEqual(lrc.splitLrcFilename('A-Lin - 她说 (Live).lrc'), { artist: 'A-Lin', title: '她说 (Live)' });
    assert.deepEqual(lrc.splitLrcFilename('一千零一个愿望.lrc'), { artist: '', title: '一千零一个愿望' });
    const tracks = [
        { id: 't1', name: '一千零一个愿望', artist: '4 In Love' },
        { id: 't2', name: 'アイロニ (反语)', artist: '4円' },
        { id: 't3', name: '她说', artist: 'A-Lin' },
        { id: 't4', name: '她说', artist: '其他歌手' },
    ];
    const items = [
        { id: 'l1', filename: '4 In Love - 一千零一个愿望.lrc', ...lrc.splitLrcFilename('4 In Love - 一千零一个愿望.lrc') },
        { id: 'l2', filename: '4円 (ヨエン) - アイロニ (反语).lrc', ...lrc.splitLrcFilename('4円 (ヨエン) - アイロニ (反语).lrc') },
        { id: 'l3', filename: '她说.lrc', ...lrc.splitLrcFilename('她说.lrc') },
        { id: 'l4', filename: '未知 - 不存在的歌.lrc', ...lrc.splitLrcFilename('未知 - 不存在的歌.lrc') },
    ];
    const r = lrc.matchLyricsToTracks(items, tracks);
    assert.equal(r.matched.find(x => x.id === 'l1').trackId, 't1');
    assert.equal(r.matched.find(x => x.id === 'l1').level, 'exact');
    assert.equal(r.matched.find(x => x.id === 'l2').trackId, 't2');
    assert.equal(r.matched.find(x => x.id === 'l2').level, 'loose');
    assert.equal(r.ambiguous.length, 1);
    assert.equal(r.ambiguous[0].id, 'l3');
    assert.deepEqual(r.ambiguous[0].candidates, ['t3', 't4']);
    assert.equal(r.unmatched.length, 1);
    assert.equal(r.unmatched[0].id, 'l4');
});

test('pageAt：前奏不显示、当前行居中带上下文、最多 4 行且不超字节预算', () => {
    const lines = [
        { ms: 1000, text: '第一句歌词很短' },
        { ms: 4000, text: '这是一句非常长的中文歌词需要按屏幕宽度折成两行显示出来' },
        { ms: 9000, text: '第三句歌词' },
    ];
    assert.equal(lrc.pageAt(lines, 0), null);
    const p1 = lrc.pageAt(lines, 1000, { leadMs: 0 });
    assert.equal(p1.index, 0);
    assert.ok(!p1.text.includes('第三句'));
    const p2 = lrc.pageAt(lines, 4000, { leadMs: 0 });
    assert.equal(p2.index, 1);
    assert.ok(p2.text.replace(/\n/g, '').includes('这是一句非常长的中文歌词'));
    assert.ok(p2.text.split('\n').length <= 4);
    assert.ok(Buffer.byteLength(p2.text) <= lrc.MAX_BYTES);
    const p3 = lrc.pageAt(lines, 9000, { leadMs: 0 });
    assert.equal(p3.index, 2);
    assert.ok(p3.text.includes('第三句歌词'));
});

test('createLyricPager：换页与同页 5s 保活都递增 seq，全局单调不回 1', () => {
    let t = 100000;
    const pager = lrc.createLyricPager({ now: () => t });
    const lines = [{ ms: 0, text: '第一行' }, { ms: 5000, text: '第二行' }, { ms: 20000, text: '第三行' }];
    const a = pager.page('t1', 0, lines);
    assert.ok(a.seq > 0);
    assert.equal(pager.page('t1', 100, lines).seq, a.seq, '同页未到保活周期时 seq 稳定');
    t += 5000;
    const keep = pager.page('t1', 200, lines);
    assert.ok(keep.seq > a.seq, '同页 5s 保活 seq 递增');
    const b = pager.page('t1', 20000, lines);
    assert.ok(b.seq > keep.seq, '换页时 seq 必须递增，不能重置为 1');
    assert.notEqual(b.text, a.text);
    t += 16000;
    const fresh = pager.page('t1', 20000, lines);
    assert.ok(fresh.seq > b.seq, '15s 无请求后重新取页仍递增，避免与固件已见 seq 碰撞');
    pager.clear('t1');
    assert.ok(pager.page('t1', 20000, lines).seq > fresh.seq, 'clear 后也不回退到 1');
});

test('createLyricPager：模拟 1.2s 轮询、每 4.8s 换句，每次换句 seq 都变化', () => {
    let t = 200000;
    const pager = lrc.createLyricPager({ now: () => t });
    const lines = Array.from({ length: 20 }, (_, i) => ({ ms: i * 4800, text: `第${i + 1}句歌词` }));
    let lastSeq = 0, lastText = '', changes = 0;
    for (let pos = 0; pos < 60000; pos += 1200) {
        const p = pager.page('song', pos, lines);
        if (p.text !== lastText) {
            assert.ok(p.seq > lastSeq, `换句时 seq 必须递增（pos=${pos}）`);
            changes++;
            lastText = p.text;
        }
        lastSeq = p.seq;
    }
    assert.ok(changes >= 10, '应覆盖多次换句');
});
