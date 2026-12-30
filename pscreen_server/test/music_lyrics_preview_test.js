'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { attachMusic } = require('../server/music');
const { createLyricPool } = require('../server/music_lyrics');

const DEV = 'esp32s3-previewtest';

function fixture(extraOpts = {}) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-lyrics-preview-'));
    const root = path.join(base, 'music');
    fs.mkdirSync(path.join(root, 'lyrics'), { recursive: true });
    const tracks = [
        { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: '一千零一个愿望', artist: '4 In Love', durationMs: 60000 },
        { id: 'bbbbbbbbbbbbbbbbbbbbbbbb', name: '没有歌词的歌', artist: '测试', durationMs: 60000 },
    ];
    const lib = { tracks, playlists: [], grants: { [DEV]: { tracks: tracks.map(t => t.id), playlists: [] } } };
    fs.writeFileSync(path.join(root, 'library.json'), JSON.stringify(lib));
    for (const t of tracks) fs.writeFileSync(path.join(root, t.id + '.mp3'), Buffer.alloc(16));
    const seed = createLyricPool({ root, readTracks: () => tracks });
    seed.importFiles([{
        filename: '4 In Love - 一千零一个愿望.lrc',
        buffer: Buffer.from('[ti:一千零一个愿望]\n[00:00.50]愿望是糖果\n[00:03.20]愿望是彩虹\n[00:08.00]愿望是星光\n[00:12.00]明天就像是盒子里的\n[00:16.00]什么滋味 充满想象', 'utf8'),
    }]);
    const routes = {}, app = {};
    for (const m of ['get', 'post', 'delete', 'put']) app[m] = (p, ...fns) => { routes[m + ' ' + p] = fns[fns.length - 1]; };
    const jsonOk = (res, d) => res.send(d);
    const jsonFail = (res, msg) => res.status(400).send({ code: 1, msg });
    const service = attachMusic(app, {
        adminDir: base, requireAdmin: (req, res, next) => next(),
        readJson: (f, def) => fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : def,
        writeJson: (f, d) => fs.writeFileSync(f, JSON.stringify(d)),
        jsonOk, jsonFail, machineOf: () => ({ id: DEV, role: 'master' }), ...extraOpts,
    });
    const call = (route, query) => {
        let out = null;
        const req = { query, params: {}, body: {} };
        const res = { setHeader() {}, status() { return this; }, type() { return this; }, send(s) { out = s; } };
        routes[route](req, res);
        return out;
    };
    return { service, call };
}

test('歌词屏预览接口与设备 pending 共用同一 head|/sub| 文本和 500B 预算', () => {
    const { service, call } = fixture();
    const tid = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    service.execute(DEV, { op: 'play', source: 'track', id: tid }, 'button');
    const p = call('get /api/admin/music/lyrics/preview', { trackId: tid, posMs: 1000 });
    const pend = call('get /api/device/esp/music/pending', { deviceId: DEV, sub: '1', head: '1', mpos: '1000' });
    assert.equal(p.hasLyric, true);
    assert.equal(p.head, 'head|一千零一个愿望');
    assert.equal(p.seq > 0, true);
    assert.ok(p.lines.length >= 1 && p.lines.length <= 4);
    assert.ok(p.bytes <= p.budget);
    const pendLines = String(pend).split('\n');
    assert.equal(pendLines.includes(p.head), true);
    const pendSub = pendLines.find(l => l.startsWith('sub|'));
    assert.ok(pendSub);
    // 去掉 job 与 seq 后，歌词正文必须与预览完全一致
    assert.equal(pendSub.split('|').slice(3).join('|'), p.sub.split('|').slice(3).join('|'));
    assert.equal(pend.includes(p.lines[0]), true);
});

test('歌词屏预览按 posMs 翻页；无歌词歌曲返回 hasLyric=false', () => {
    const { service, call } = fixture();
    const tid = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    service.execute(DEV, { op: 'play', source: 'track', id: tid }, 'button');
    const a = call('get /api/admin/music/lyrics/preview', { trackId: tid, posMs: 1000 });
    const b = call('get /api/admin/music/lyrics/preview', { trackId: tid, posMs: 13000 });
    assert.equal(a.lines.join('~').includes('愿望是糖果'), true);
    assert.equal(b.lines.join('~').includes('明天就像是盒子里的'), true);
    assert.notEqual(a.lines.join('~'), b.lines.join('~'));
    // 重复同一位置文本稳定（只读，不影响设备）
    const a2 = call('get /api/admin/music/lyrics/preview', { trackId: tid, posMs: 1000 });
    assert.equal(a2.sub.split('|').slice(3).join('|'), a.sub.split('|').slice(3).join('|'));
    const none = call('get /api/admin/music/lyrics/preview', { trackId: 'bbbbbbbbbbbbbbbbbbbbbbbb', posMs: 1000 });
    assert.equal(none.hasLyric, false);
    assert.equal(none.head, '');
    assert.deepEqual(none.lines, []);
});

test('设备级独立音乐标题模板在 pending 与预览中同源生效', () => {
    const { service, call } = fixture({
        musicTitleHead: (deviceId, track) => deviceId === DEV
            ? `${track.name} · ${track.artist}` : track.name,
    });
    const tid = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    service.execute(DEV, { op: 'play', source: 'track', id: tid }, 'button');
    const p = call('get /api/admin/music/lyrics/preview', { trackId: tid, posMs: 1000, deviceId: DEV });
    const pend = call('get /api/device/esp/music/pending', { deviceId: DEV, sub: '1', head: '1', mpos: '1000' });
    assert.equal(p.head, 'head|一千零一个愿望 · 4 In Love');
    assert.ok(String(pend).includes('\n' + p.head));
    const other = call('get /api/admin/music/lyrics/preview', { trackId: tid, posMs: 1000, deviceId: 'other-dev' });
    assert.equal(other.head, 'head|一千零一个愿望');
});

test('后台歌词屏预览的 2× OLED 布局不裁剪第 4 行', () => {
    const js = fs.readFileSync(path.join(__dirname, '../web/admin_js/16-music.js'), 'utf8');
    const fw = fs.readFileSync(path.join(__dirname, '../../esp_devices/firmware/potatokid_esp/potatokid_esp.ino'), 'utf8');
    assert.ok(/drawTextCN\(3, 24 \+ row \* 13, line\)/.test(fw), '固件正文行距须为 13px、起始 24');
    const screen = js.match(/<div data-screen style="([^"]+)"/);
    assert.ok(screen, '必须存在 data-screen 预览容器');
    assert.ok(/width:256px;height:128px/.test(screen[1]), '预览须保持 128×64 的 2 倍尺寸');
    assert.ok(!/padding:/.test(screen[1]), '预览容器不得用 padding 挤压 128px 内容高度');
    assert.ok(/font-size:24px;line-height:26px/.test(screen[1]), '字号/行距须与固件 12px/13px 的 2 倍一致');
    const head = js.match(/<div data-screen-head style="([^"]+)"/);
    const lines = js.match(/<div data-screen-lines style="([^"]+)"/);
    assert.ok(/top:0;right:6px;height:24px/.test(head[1]), '标题行 2× 高度 24px');
    assert.ok(/top:24px;right:6px;height:104px/.test(lines[1]), '标题 24px + 正文 4×26px = 128px，不留溢出');
});
