'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const radio = require('../server/radio');

const ID = 'a'.repeat(24), ID2 = 'b'.repeat(24), ID_OFF = 'c'.repeat(24);

test('SSRF 防护：内网/回环/链路本地/CGNAT 全部拒绝', () => {
    const bad = [
        'http://localhost/stream', 'http://127.0.0.1/x', 'http://10.1.2.3/x', 'http://0.0.0.0/x',
        'http://192.168.1.1/x', 'http://172.16.0.1/x', 'http://172.31.255.255/x',
        'http://169.254.169.254/latest/meta-data', 'http://100.83.142.107/x',
        'ftp://example.com/x', 'file:///etc/passwd', 'http://u:p@example.com/x',
        'http://metadata.google.internal/x', 'not-a-url', '',
    ];
    for (const u of bad) assert.throws(() => radio.validateSource(u), undefined, u);
});

test('SSRF 防护：公网 http/https 放行', () => {
    for (const u of ['http://example.com/live.mp3', 'https://radio.example.org/stream?a=1', 'http://8.8.8.8/aac']) {
        assert.equal(typeof radio.validateSource(u), 'string', u);
    }
});

test('重定向校验：公网放行、内网与 ftp 拒绝', () => {
    assert.equal(radio.safeRedirect('http://cdn.example.com/x', 'http://origin.com/s'), true);
    assert.equal(radio.safeRedirect('/relative/path', 'http://origin.com/s'), true);
    assert.equal(radio.safeRedirect('http://192.168.1.1/x', 'http://origin.com/s'), false);
    assert.equal(radio.safeRedirect('ftp://example.com/x', 'http://origin.com/s'), false);
});

test('电台源必须来自目录：不存在/停用/内网源拒绝', () => {
    const cats = {
        [ID]: { url: 'http://example.com/a.mp3', enabled: true },
        [ID2]: { url: 'http://192.168.1.1/x', enabled: true },
        [ID_OFF]: { url: 'http://example.com/c.mp3', enabled: false },
    };
    const svc = radio.createRadioStreamService({ stationOf: id => cats[id] || null });
    assert.equal(typeof svc.station(ID).url, 'string');
    assert.throws(() => svc.station('d'.repeat(24)), /电台不存在/);
    assert.throws(() => svc.station(ID_OFF), /电台已停用/);
    assert.throws(() => svc.station(ID2), /内网/);
    assert.throws(() => svc.station('badid'), /编号无效/);
});

function fakeSpawnFactory(counter) {
    return () => {
        counter.n++;
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killed = false;
        child.kill = () => { child.killed = true; return true; };
        return child;
    };
}

test('同台复用一路 ffmpeg：两次 open 同一源站只起一个进程，不同源站各起一个', () => {
    const counter = { n: 0 };
    const cats = {
        [ID]: { url: 'http://example.com/shared.mp3', enabled: true },
        [ID2]: { url: 'http://example.com/other.mp3', enabled: true },
    };
    const svc = radio.createRadioStreamService({ stationOf: id => cats[id] || null, spawnFn: fakeSpawnFactory(counter), log: () => {} });
    svc.open('esp1', ID, ID);
    svc.open('esp2', ID, ID);
    assert.equal(counter.n, 1, '同一源站只起一路 ffmpeg');
    assert.equal(svc.stats().length, 1);
    svc.open('esp3', ID2, ID2);
    assert.equal(counter.n, 2, '不同源站各起一路');
    assert.equal(svc.stats().length, 2);
    svc.closeAll();
});

test('扇出：一份 ffmpeg stdout 同时写给多个订阅者', () => {
    const counter = { n: 0 };
    let captured;
    const spawnFn = () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.killed = false;
        child.kill = () => true; captured = child; counter.n++; return child;
    };
    const cats = { [ID]: { url: 'http://example.com/live.mp3', enabled: true } };
    const svc = radio.createRadioStreamService({ stationOf: id => cats[id] || null, spawnFn, log: () => {} });
    const a = svc.open('esp1', ID, ID), b = svc.open('esp2', ID, ID);
    const gotA = [], gotB = [];
    const ra = new EventEmitter(), rb = new EventEmitter();
    ra.destroyed = false; rb.destroyed = false;
    ra.write = buf => { gotA.push(buf); return true; };
    rb.write = buf => { gotB.push(buf); return true; };
    a.subscribe(ra); b.subscribe(rb);
    captured.stdout.emit('data', Buffer.from('mp3-frame'));
    assert.equal(gotA.length, 1); assert.equal(gotB.length, 1);
    assert.equal(Buffer.concat(gotA).toString(), 'mp3-frame');
    assert.equal(Buffer.concat(gotB).toString(), 'mp3-frame');
    svc.closeAll();
});

test('引用计数回收：最后一个订阅者离开后延迟回收，期间有新订阅则取消', async () => {
    const counter = { n: 0 };
    const spawnFn = () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.killed = false;
        child.kill = () => { child.killed = true; return true; }; counter.n++; return child;
    };
    const cats = { [ID]: { url: 'http://example.com/live.mp3', enabled: true } };
    const svc = radio.createRadioStreamService({ stationOf: id => cats[id] || null, spawnFn, idleMs: 40, log: () => {} });
    const s = svc.open('esp1', ID, ID);
    const r1 = new EventEmitter(); r1.destroyed = false; r1.write = () => true;
    s.subscribe(r1);
    r1.emit('close');
    await new Promise(r => setTimeout(r, 15));
    // 回收窗口内新订阅 → 会话保留、不新起进程
    const s2 = svc.open('esp2', ID, ID);
    const r2 = new EventEmitter(); r2.destroyed = false; r2.write = () => true;
    s2.subscribe(r2);
    await new Promise(r => setTimeout(r, 60));
    assert.equal(svc.stats().length, 1, '新订阅取消回收');
    assert.equal(counter.n, 1, '复用同一进程');
    r2.emit('close');
    await new Promise(r => setTimeout(r, 80));
    assert.equal(svc.stats().length, 0, '最后一个离开后回收');
    svc.closeAll();
});

test('关联源：精确地址、删除、排除、隐藏、重新关联与读取失败', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radio-linked-'));
    const put = (name, value) => fs.writeFileSync(path.join(dir, name), value);
    const m3u = (name, url) => `#EXTM3U\n#EXTINF:-1,${name}\n${url}\n`;
    const url = 'https://example.com/live?a=1';
    for (const name of ['collect.m3u', 'audio.m3u', 'result.m3u', 'source.txt', 'tv_name_hide.txt', 'tv_name_order.txt', 'remove_source.txt', 'remove_source_contains.txt']) put(name, '');
    put('audio.m3u', m3u('电台甲', url));
    let db = { stations: [] };
    const catalog = radio.createRadioCatalog({ adminDir: dir, screenDir: dir, readJson: () => db, writeJson: (_, d) => { db = d; } });
    const s = catalog.normalizeStation({ name: '我的电台', url, sourceType: 'linked' });
    db.stations.push(s);
    const svc = radio.createRadioStreamService({ stationOf: catalog.stationOf });
    assert.equal(catalog.stationOf(s.id).linkState.status, 'ok');
    assert.equal(svc.station(s.id).url, url);
    put('audio.m3u', m3u('改名电台', url));
    assert.equal(catalog.stationOf(s.id).linkState.status, 'ok');
    put('collect.m3u', m3u('其他频道', url));
    put('audio.m3u', '');
    assert.equal(catalog.stationOf(s.id).linkState.status, 'ok', '其他列表仍有同地址则有效');
    put('remove_source.txt', url);
    assert.equal(catalog.stationOf(s.id).linkState.status, 'excluded');
    assert.throws(() => svc.station(s.id), /排除/);
    assert.equal(catalog.normalizeStation({ ...s, enabled: false }, s).enabled, false, '失效仍可禁用');
    put('remove_source.txt', '');
    put('remove_source_contains.txt', 'live?a');
    assert.match(catalog.stationOf(s.id).linkState.message, /remove_source_contains/);
    put('remove_source_contains.txt', '');
    put('tv_name_hide.txt', '其他频道');
    assert.match(catalog.stationOf(s.id).linkState.message, /隐藏/);
    put('tv_name_hide.txt', '');
    put('collect.m3u', m3u('其他频道', 'https://example.com/new'));
    assert.equal(catalog.stationOf(s.id).linkState.status, 'missing');
    assert.throws(() => svc.station(s.id), /移除/);
    assert.throws(() => catalog.normalizeStation({ name: '坏关联', url, sourceType: 'linked' }), /移除/);
    const next = catalog.normalizeStation({ ...s, url: 'https://example.com/new' }, s);
    assert.equal(next.id, s.id);
    assert.equal(next.name, s.name);
    assert.equal(catalog.normalizeStation({ name: '手动', url }).sourceType, 'manual');
    fs.unlinkSync(path.join(dir, 'audio.m3u'));
    assert.equal(catalog.stationOf(s.id).linkState.status, 'unknown');
    assert.throws(() => svc.station(s.id), /无法检查/);
    fs.rmSync(dir, { recursive: true });
});

test('后台列表渲染：来源标签、红色异常、未知状态、禁用试听和重新选源', () => {
    const vm = require('node:vm');
    const nodes = { 'radio-list': {}, 'radio-count': {}, 'radio-filter': { value: '' } };
    const ctx = vm.createContext({ window: {}, document: { getElementById: id => nodes[id] }, esc: v => String(v).replaceAll('<', '&lt;') });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../web/admin_js/19-radio.js'), 'utf8'), ctx);
    vm.runInContext(`radioStations = [
        { id: '1', name: '关联异常', url: 'https://example.com/a', sourceType: 'linked', linkState: { status: 'missing', message: '源已移除' } },
        { id: '2', name: '手填电台', url: 'https://example.com/b' },
        { id: '3', name: '读取失败', url: 'https://example.com/c', sourceType: 'linked', linkState: { status: 'unknown', message: '暂时无法检查' } }
    ]; renderRadioList();`, ctx);
    assert.match(nodes['radio-list'].innerHTML, /radio-invalid/);
    assert.match(nodes['radio-list'].innerHTML, /radio-unknown/);
    assert.match(nodes['radio-list'].innerHTML, /手动填写/);
    assert.match(nodes['radio-list'].innerHTML, /重新选源/);
    assert.match(nodes['radio-list'].innerHTML, /data-radio-preview="1" type="button" disabled/);
    nodes['radio-filter'].value = 'manual';
    vm.runInContext('renderRadioList()', ctx);
    assert.doesNotMatch(nodes['radio-list'].innerHTML, /关联异常/);
    assert.match(nodes['radio-list'].innerHTML, /手填电台/);
});

test('job 必须 24 位 hex（固件 p==24，禁用 13 位时间戳）', () => {
    const cats = { [ID]: { url: 'http://example.com/live.mp3', enabled: true } };
    const svc = radio.createRadioStreamService({ stationOf: id => cats[id] || null });
    assert.throws(() => svc.open('esp1', String(Date.now()), ID), /任务编号无效/);
    assert.throws(() => svc.open('esp1', '12345678901234567890123', ID), /任务编号无效/); // 23 位
});

test('设备匀速整形：HLS 7 秒突发块摊成恒定细流，不留空窗', async () => {
    let captured;
    const spawnFn = () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.killed = false;
        child.kill = () => true; captured = child; return child;
    };
    const cats = { [ID]: { url: 'http://example.com/live.mp3', enabled: true } };
    const svc = radio.createRadioStreamService({ stationOf: id => cats[id] || null, spawnFn, log: () => {} });
    const s = svc.open('esp1', ID, ID);
    const got = [];
    const r = new EventEmitter();
    r.destroyed = false; r.write = buf => { got.push(buf); return true; };
    s.subscribe(r, null, true);
    const bytes = () => got.reduce((n, b) => n + b.length, 0);
    captured.stdout.emit('data', Buffer.alloc(84000, 0x41));  // 模拟 7 秒 HLS 分片突发
    await new Promise(res => setTimeout(res, 20));
    assert.ok(bytes() > 0 && bytes() < 1000, '不一次性突发吐完');
    await new Promise(res => setTimeout(res, 400));
    const a = bytes();
    assert.ok(a > 3000 && a < 8000, `400ms 匀速约 5000B，实际 ${a}`);
    await new Promise(res => setTimeout(res, 400));
    const b = bytes() - a;
    assert.ok(b > 3000 && b < 8000, `下个 400ms 仍匀速，实际 ${b}`);
    captured.stdout.emit('data', Buffer.alloc(84000, 0x42));  // 下一分片到达
    r.emit('close');
    svc.closeAll();
});
