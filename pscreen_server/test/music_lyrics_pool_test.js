'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLyricPool } = require('../server/music_lyrics');

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-lyrics-'));
    const tracks = [
        { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: '一千零一个愿望', artist: '4 In Love' },
        { id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: 'アイロニ (反语)', artist: '4円' },
    ];
    const pool = createLyricPool({ root, readTracks: () => tracks });
    return { root, tracks, pool };
}
const lrcText = '[ti:一千零一个愿望]\n[00:00.50]愿望是糖果\n[00:03.20]愿望是彩虹\n[00:08.00]愿望是星光';
const gbkLyrics = Buffer.from([0xc7, 0xe1, 0xc7, 0xe1, 0xb5, 0xd8, 0xb8, 0xe6, 0xcb, 0xdf, 0xc4, 0xe3]);

test('importFiles：GBK/UTF-16 解码入库、重复导入更新不重复、自动匹配曲库', () => {
    const { pool } = fixture();
    const files = [
        { filename: '4 In Love - 一千零一个愿望.lrc', buffer: Buffer.from(lrcText, 'utf8') },
        { filename: '4円 (ヨエン) - アイロニ (反语).lrc', buffer: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('[00:01.00]アイロニ\n[00:04.00]反語', 'utf16le')]) },
        { filename: '杨钰莹 - 轻轻地告诉你.lrc', buffer: Buffer.concat([Buffer.from('[00:01.00]', 'ascii'), gbkLyrics]) },
        { filename: 'readme.txt', buffer: Buffer.from('not a lyric') },
        { filename: 'empty.lrc', buffer: Buffer.from('[ti:没有时间戳]', 'utf8') },
    ];
    const r = pool.importFiles(files);
    assert.equal(r.added, 3);
    assert.equal(r.skipped, 1);
    assert.equal(r.invalid, 1);
    assert.equal(r.autoMatched, 2);
    assert.equal(r.bound, 2);
    assert.equal(r.unbound, 1);
    assert.equal(pool.hasLyric('aaaaaaaaaaaaaaaaaaaaaaaa'), true);
    assert.equal(pool.hasLyric('bbbbbbbbbbbbbbbbbbbbbbbb'), true);
    assert.equal(pool.text(r.items[0].id).text.includes('愿望是糖果'), true);
    assert.equal(pool.text(r.items[1].id).text.includes('アイロニ'), true);
    assert.equal(pool.text(r.items[2].id).text.includes('轻轻地告诉你'), true);
    const again = pool.importFiles(files.slice(0, 1));
    assert.equal(again.added, 0);
    assert.equal(again.updated, 1);
    assert.equal(again.total, 3);
});

test('bind：手动一对一绑定，覆盖旧绑定后旧歌词回到未匹配池；解绑不删文件', () => {
    const { pool } = fixture();
    const r = pool.importFiles([
        { filename: 'A - 一千零一个愿望.lrc', buffer: Buffer.from(lrcText, 'utf8') },
        { filename: 'B - 一千零一个愿望.lrc', buffer: Buffer.from('[00:00.50]另一版歌词', 'utf8') },
    ]);
    const first = r.items[0].id, second = r.items[1].id, tid = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    pool.bind(first, tid);
    assert.equal(pool.hasLyric(tid), true);
    pool.bind(second, tid);
    assert.equal(pool.summary().items.find(i => i.id === first).trackId, null);
    assert.equal(pool.summary().items.find(i => i.id === second).match, 'manual');
    assert.ok(pool.page(tid, 1000).text.includes('另一版歌词'));
    pool.bind(second, null);
    assert.equal(pool.hasLyric(tid), false);
    assert.equal(pool.summary().total, 2);
    assert.equal(pool.remove(second), true);
    assert.equal(pool.summary().total, 1);
});

test('page + autoMatch：曲库后加歌自动命中，按 mpos 返回当前句且带保活 seq', () => {
    const { pool, tracks } = fixture();
    pool.importFiles([{ filename: '未知歌手 - 渴望.lrc', buffer: Buffer.from('[00:00.50]渴望\n[00:03.20]张开翅膀', 'utf8') }]);
    assert.equal(pool.hasLyric('cccccccccccccccccccccccc'), false);
    tracks.push({ id: 'cccccccccccccccccccccccc', name: '渴望', artist: '未知歌手' });
    assert.equal(pool.autoMatch(), 1);
    const p1 = pool.page('cccccccccccccccccccccccc', 1000);
    assert.ok(p1.text.includes('渴望'));
    assert.ok(p1.seq > 0);
    const p2 = pool.page('cccccccccccccccccccccccc', 4000);
    assert.ok(p2.text.includes('张开翅膀'));
    assert.ok(p2.seq > p1.seq, '换句时 seq 必须递增，固件才会刷新歌词');
    pool.unbindTrack('cccccccccccccccccccccccc');
    assert.equal(pool.page('cccccccccccccccccccccccc', 4000), null);
});
