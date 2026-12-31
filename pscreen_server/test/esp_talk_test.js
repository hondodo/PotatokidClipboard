'use strict';
// Run: node pscreen_server/test/esp_talk_test.js
// 纯 HTTP 全双工对讲协议闭环测试：不依赖固件与真实硬件。
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const express = require('express');
const { attachEspTalk } = require('../server/esp_talk');

const datasDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-talk-'));
const app = express();
app.use(express.json());
const handle = attachEspTalk(app, {
    datasDir,
    requireAdmin: (req, res, next) => next(),
    jsonOk: (res, data) => res.end(JSON.stringify({ code: 0, data })),
    jsonFail: (res, msg) => { res.statusCode = 400; res.end(JSON.stringify({ code: 1, message: msg })); },
    safeDeviceId: (id) => String(id || '').replace(/[^a-zA-Z0-9_-]/g, ''),
    machineOf: (id) => id === 'esp32s3-test' ? { id, appVersion: 'oled-9.90', lastSeen: Date.now() } : null,
    log: () => {},
});
const server = http.createServer(app);
let port = 0;

function req(method, url, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        r.on('error', reject);
        if (body) r.write(body);
        r.end();
    });
}
function streamReq(method, url) {
    const r = http.request({ host: '127.0.0.1', port, method, path: url,
        headers: { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' } });
    r.on('response', (res) => res.resume());
    r.on('error', () => {});
    r.flushHeaders();   // 保持请求体打开，等测试写入分块 PCM
    return { req: r, res: null };
}
function pcmChunk(n) {
    const b = Buffer.alloc(n);
    for (let i = 0; i < n; i += 2) b.writeInt16LE(8000, i);
    return b;
}
function chunkedFrame(buf) {
    return Buffer.concat([Buffer.from(buf.length.toString(16) + '\r\n', 'ascii'), buf, Buffer.from('\r\n', 'ascii')]);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    const started = await req('POST', '/api/admin/esp/talk/start',
        JSON.stringify({ deviceId: 'esp32s3-test', aec: true, delayMs: 95, confirmed: true }),
        { 'Content-Type': 'application/json' });
    assert.equal(started.status, 200);
    const session = JSON.parse(started.body.toString()).data;
    assert.equal(session.state, 'ringing');
    assert.equal(session.delayMs, 95);
    const s = handle.sessions.get('esp32s3-test');
    assert(s && s.token);

    const bad = await req('GET', '/api/device/esp/talk/claim?deviceId=esp32s3-test&token=' + 'a'.repeat(48));
    assert.equal(bad.body.toString(), '');
    const claim = await req('GET', '/api/device/esp/talk/claim?deviceId=esp32s3-test&token=' + s.token);
    assert.equal(claim.body.toString(), 'calltalk|95|1|' + session.id);

    // 四个双向流同时建立
    const devDownS = await new Promise((resolve, reject) => {
        const r = http.get({ host: '127.0.0.1', port, path: '/api/device/esp/talk/down?deviceId=esp32s3-test&token=' + s.token }, (res) => resolve({ req: r, res }));
        r.on('error', reject);
    });
    const admDownS = await new Promise((resolve, reject) => {
        const r = http.get({ host: '127.0.0.1', port, path: '/api/admin/esp/talk/admin-down?sessionId=' + session.id }, (res) => resolve({ req: r, res }));
        r.on('error', reject);
    });
    const devUp = streamReq('POST', '/api/device/esp/talk/up?deviceId=esp32s3-test&token=' + s.token);
    const admUp = streamReq('POST', '/api/admin/esp/talk/admin-up?sessionId=' + session.id);

    let devDownBytes = 0, admDownBytes = 0, devSawSignal = false, admSawSignal = false;
    devDownS.res.on('data', (c) => {
        devDownBytes += c.length;
        if (c.includes(0x1f, 0x40)) devSawSignal = true;  // 8000 little-endian = 0x1f40
    });
    admDownS.res.on('data', (c) => {
        admDownBytes += c.length;
        if (c.includes(0x1f, 0x40)) admSawSignal = true;
    });

    // 双向各推 200ms 的 8000 幅值 PCM（分块编码，模拟真实 chunked 分片）
    for (let i = 0; i < 10; i++) {
        admUp.req.write(chunkedFrame(pcmChunk(640)));
        devUp.req.write(chunkedFrame(pcmChunk(640)));
        await sleep(20);
    }
    await sleep(150);
    assert(devDownBytes > 6400, '设备应收到连续下行 PCM（含静音填充）: ' + devDownBytes);
    assert(admDownBytes > 6400, '浏览器应收到连续上行 PCM（含静音填充）: ' + admDownBytes);
    assert(devSawSignal, '设备下行应包含后台麦克风真实信号');
    assert(admSawSignal, '浏览器下行应包含设备 AEC 后真实信号');
    assert(s.stats.downBytes > 0 && s.stats.upBytes > 0);

    devUp.req.end('0\r\n\r\n');
    await sleep(120);
    assert.equal(s.ended, true, '设备上行结束应触发通话收尾');
    assert.equal(s.state, 'ended');
    const adminWav = fs.readFileSync(path.join(datasDir, 'esp_talk', session.id + '_admin.wav'));
    const espWav = fs.readFileSync(path.join(datasDir, 'esp_talk', session.id + '_esp.wav'));
    assert.equal(adminWav.slice(0, 4).toString('ascii'), 'RIFF');
    assert.equal(espWav.slice(0, 4).toString('ascii'), 'RIFF');
    assert.equal(adminWav.readUInt32LE(40), adminWav.length - 44);
    assert.equal(espWav.readUInt32LE(40), espWav.length - 44);
    assert(adminWav.length > 44 + 6400 && espWav.length > 44 + 6400);
    const hist = await req('GET', '/api/admin/esp/talk/history');
    assert.equal(JSON.parse(hist.body.toString()).data.items.length, 1);
    const hangup = await req('POST', '/api/admin/esp/talk/hangup',
        JSON.stringify({ deviceId: 'esp32s3-test' }), { 'Content-Type': 'application/json' });
    assert.equal(JSON.parse(hangup.body.toString()).data.ended, false);
    devDownS.req.destroy(); admDownS.req.destroy(); admUp.req.destroy();
    console.log('PASS: esp_talk full-duplex HTTP PCM streams, WAV finalize, history');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
    try { for (const s of handle.sessions.values()) handle.endSession(s, 'test end'); } catch (_) {}
    try { server.closeAllConnections?.(); server.close(); } catch (_) {}
    try { fs.rmSync(datasDir, { recursive: true, force: true }); } catch (_) {}
    setTimeout(() => process.exit(process.exitCode || 0), 50);
});
