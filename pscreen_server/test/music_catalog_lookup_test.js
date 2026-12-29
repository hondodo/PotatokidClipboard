'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMusicService } = require('../server/music');

function setup() {
    const d = {
        tracks: [
            { id: 't1', name: '小星星', artist: '儿歌', aliases: 'twinkle' },
            { id: 't2', name: '星月神话', artist: '金莎', aliases: '' },
            { id: 't3', name: '晴天', artist: '周杰伦', aliases: 'qingtian' },
            { id: 't4', name: '夜曲', artist: '周杰伦', aliases: '' },
            { id: 't5', name: '-secret', artist: '别人', aliases: '' },
        ],
        playlists: [
            { id: 'p1', name: '儿歌', tracks: ['t1', 't2'] },
            { id: 'p2', name: '周杰伦', tracks: ['t3', 't4'] },
        ],
        grants: {
            esp1: { tracks: ['t1', 't3', 't4'], playlists: ['p1'] },
            esp2: { tracks: [], playlists: ['p1', 'p2'] },
        },
    };
    const s = createMusicService({
        read: () => d, write: () => {},
        machineOf: id => (id === 'esp1' || id === 'esp2' ? { role: 'master' } : id === 'slave1' ? { role: 'slave' } : null),
    });
    return { s, d };
}

test('按需检索按歌名/别名/歌手匹配并按相关度排序', () => {
    const { s } = setup();
    const r = s.lookup('esp1', { keywords: ['周杰伦'] }, 20);
    assert.deepEqual(r.tracks.map(t => t.id), ['t3', 't4']);
    assert.equal(r.truncated, false);
    assert.equal(r.total, 2);
    // 别名命中
    assert.deepEqual(s.lookup('esp1', { keywords: ['twinkle'] }).tracks.map(t => t.id), ['t1']);
    // 精确名称优先于包含
    assert.deepEqual(s.lookup('esp1', { keywords: ['小星星', '星'] }).tracks.map(t => t.id), ['t1', 't2']);
});

test('按需检索严格遵守授权边界与主机角色', () => {
    const { s } = setup();
    // t2 通过歌单 p1 授权给 esp1；t5 未授权给任何主机，绝不能出现
    const all = s.lookup('esp1', { keywords: ['星', 'secret', '周杰伦'] }, 20);
    assert.deepEqual(all.tracks.map(t => t.id), ['t1', 't2', 't3', 't4']);
    assert.ok(!all.tracks.some(t => t.id === 't5'));
    assert.throws(() => s.lookup('slave1', { keywords: ['小星星'] }), /仅支持本机 ESP 主机播放/);
    assert.throws(() => s.lookup('unknown', { keywords: ['小星星'] }), /仅支持本机 ESP 主机播放/);
});

test('歌单限定与无关键词时只返回歌单清单', () => {
    const { s } = setup();
    const scoped = s.lookup('esp2', { keywords: ['星'], playlist: '儿歌' }, 20);
    assert.deepEqual(scoped.tracks.map(t => t.id), ['t1', 't2']);
    assert.deepEqual(scoped.playlist, { id: 'p1', name: '儿歌' });
    const bare = s.lookup('esp2', { keywords: [] }, 20);
    assert.deepEqual(bare.tracks, []);
    assert.equal(bare.playlists.length, 2);
    assert.equal(bare.total, 4);
});

test('候选上限可配置且钳制在 5~100，并标记截断', () => {
    const { s, d } = setup();
    d.tracks = Array.from({ length: 12 }, (_, i) => ({ id: 'x' + i, name: '测试' + i, artist: '', aliases: '' }));
    d.grants.esp1 = { tracks: d.tracks.map(t => t.id), playlists: [] };
    const small = s.lookup('esp1', { keywords: ['测试'] }, 5);
    assert.equal(small.tracks.length, 5);
    assert.equal(small.limit, 5);
    assert.equal(small.total, 12);
    assert.equal(small.truncated, true);
    const big = s.lookup('esp1', { keywords: ['测试'] }, 8);
    assert.equal(big.tracks.length, 8);
    assert.equal(big.limit, 8);
    assert.equal(s.lookup('esp1', { keywords: ['测试'] }, 1).limit, 5);
    assert.equal(s.lookup('esp1', { keywords: ['测试'] }, 999).limit, 100);
});

test('指令重写时能带上按需检索的候选目录，且默认 system 不再全量注入曲目', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const src = fs.readFileSync(path.join(__dirname, '../server/ai_reply.js'), 'utf8');
    assert.match(src, /本机可用歌单：\$\{JSON\.stringify\(/);
    assert.doesNotMatch(src, /可用目录：\$\{JSON\.stringify\(music \? music\.catalog/);
    const start = src.indexOf('function buildPlayableRetryMessages(');
    const end = src.indexOf('\nfunction ', start + 1);
    const ctx = { PLAYABLE_TIMING_KEY_RE: /afterMin|durationMin|schedule|at|time/, PLAYABLE_DEVICE_KEY_RE: /deviceId|target/,
        PLAYABLE_MEANINGFUL_EXTRA_RE: /(?:^|\.)(station|song|query|url)$/, MUSIC_KEYS: ['op', 'source', 'id'] };
    vm.createContext(ctx);
    vm.runInContext(src.slice(start, end), ctx);
    const msgs = ctx.buildPlayableRetryMessages('SYS', '放小星星', '{"raw":1}', 'music', '不允许目标设备或额外参数：music.durationMin',
        ['music.durationMin'], '【候选歌曲目录】{"tracks":[{"id":"t1","name":"小星星"}]}');
    assert.match(msgs[0].content, /【候选歌曲目录】/);
    assert.match(msgs[0].content, /"id":"t1"/);
    assert.match(msgs[0].content, /【输出修正，必须遵守】/);
});
