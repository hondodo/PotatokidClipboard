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

test('job 必须 24 位 hex（固件 p==24，禁用 13 位时间戳）', () => {
    const cats = { [ID]: { url: 'http://example.com/live.mp3', enabled: true } };
    const svc = radio.createRadioStreamService({ stationOf: id => cats[id] || null });
    assert.throws(() => svc.open('esp1', String(Date.now()), ID), /任务编号无效/);
    assert.throws(() => svc.open('esp1', '12345678901234567890123', ID), /任务编号无效/); // 23 位
});
