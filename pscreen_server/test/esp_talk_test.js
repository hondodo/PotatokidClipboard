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
    adminOf: (r) => (r.cookies && r.cookies.pk_admin === 'ok' ? { role: 'admin' } : null),
    log: () => {},
});
const server = http.createServer(app);
let port = 0;
let WebSocketClient = null;
try { WebSocketClient = require('ws'); } catch (_) {
    try { WebSocketClient = require(path.join(__dirname, '../server/node_modules/ws')); } catch (_) {}
}
if (WebSocketClient) {
    handle.attachWs(server, '/api/admin/esp/talk/ws-up');
}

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

    // 双向各推 240ms 的 8000 幅值 PCM（分块编码，模拟真实 chunked 分片）
    for (let i = 0; i < 12; i++) {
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
    await sleep(5200);   // 设备链路黑洞会同时重连上下行，服务端留 5s 重连宽限
    assert.equal(s.ended, true, '设备上行结束且超过重连宽限应触发通话收尾');
    assert.equal(s.state, 'ended');
    const adminWav = fs.readFileSync(path.join(datasDir, 'esp_talk', session.id + '_admin.wav'));
    const espWav = fs.readFileSync(path.join(datasDir, 'esp_talk', session.id + '_esp.wav'));
    assert.equal(adminWav.slice(0, 4).toString('ascii'), 'RIFF');
    assert.equal(espWav.slice(0, 4).toString('ascii'), 'RIFF');
    assert.equal(adminWav.readUInt32LE(40), adminWav.length - 44);
    assert.equal(espWav.readUInt32LE(40), espWav.length - 44);
    assert(adminWav.length > 44 + 6400 && espWav.length > 44 + 6400);
    const audioA = await req('GET', '/api/admin/esp/talk/audio/' + session.id + '/admin');
    assert.equal(audioA.status, 200, '历史录音应可试听');
    assert.equal(audioA.body.slice(0, 4).toString('ascii'), 'RIFF');
    const hist = await req('GET', '/api/admin/esp/talk/history');
    assert.equal(JSON.parse(hist.body.toString()).data.items.length, 1);
    const hangup = await req('POST', '/api/admin/esp/talk/hangup',
        JSON.stringify({ deviceId: 'esp32s3-test' }), { 'Content-Type': 'application/json' });
    assert.equal(JSON.parse(hangup.body.toString()).data.ended, false);
    devDownS.req.destroy(); admDownS.req.destroy(); admUp.req.destroy();

    // 第二轮：浏览器上行 WS（HTTP/1.1 明文下 Chrome 不支持 ReadableStream POST）
    if (WebSocketClient) {
        const started2 = await req('POST', '/api/admin/esp/talk/start',
            JSON.stringify({ deviceId: 'esp32s3-test', aec: true, delayMs: 95, confirmed: true }),
            { 'Content-Type': 'application/json' });
        assert.equal(started2.status, 200);
        const session2 = JSON.parse(started2.body.toString()).data;
        const s2 = handle.sessions.get('esp32s3-test');
        const claim2 = await req('GET', '/api/device/esp/talk/claim?deviceId=esp32s3-test&token=' + s2.token);
        assert.equal(claim2.body.toString(), 'calltalk|95|1|' + session2.id);
        const devDown2 = await new Promise((resolve, reject) => {
            const r = http.get({ host: '127.0.0.1', port, path: '/api/device/esp/talk/down?deviceId=esp32s3-test&token=' + s2.token }, (res) => resolve({ req: r, res }));
            r.on('error', reject);
        });
        const admDown2 = await new Promise((resolve, reject) => {
            const r = http.get({ host: '127.0.0.1', port, path: '/api/admin/esp/talk/admin-down?sessionId=' + session2.id }, (res) => resolve({ req: r, res }));
            r.on('error', reject);
        });
        const devUp2 = streamReq('POST', '/api/device/esp/talk/up?deviceId=esp32s3-test&token=' + s2.token);
        let devDown2Signal = false;
        devDown2.res.on('data', (c) => { if (c.includes(0x1f, 0x40)) devDown2Signal = true; });
        admDown2.res.resume();

        // 未登录 WS 必须拒绝
        const badWs = await new Promise((resolve) => {
            const w = new WebSocketClient('ws://127.0.0.1:' + port + '/api/admin/esp/talk/ws-up?sessionId=' + session2.id);
            w.on('open', () => { w.close(); resolve('open'); });
            w.on('error', () => resolve('rejected'));
        });
        assert.equal(badWs, 'rejected', '未登录 WS 应被拒绝');

        const ws = new WebSocketClient('ws://127.0.0.1:' + port + '/api/admin/esp/talk/ws-up?sessionId=' + session2.id,
            { headers: { Cookie: 'pk_admin=ok' } });
        await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
        for (let i = 0; i < 12; i++) {
            ws.send(pcmChunk(640));
            devUp2.req.write(chunkedFrame(pcmChunk(640)));
            await sleep(20);
        }
        await sleep(150);
        assert(devDown2Signal, 'WS 上行 PCM 应转发到设备下行');
        assert(s2.stats.lastAdminUpAt > session2.createdAt, 'WS 上行应刷新时间戳');
        ws.close();
        await sleep(150);
        assert.equal(s2.ended, true, 'WS 关闭应触发通话收尾');
        assert.equal(s2.reason, '后台麦克风已停止');
        const wav2 = fs.readFileSync(path.join(datasDir, 'esp_talk', session2.id + '_admin.wav'));
        assert.equal(wav2.readUInt32LE(40), wav2.length - 44);
        assert(wav2.length >= 44 + 6400);
        const del = await req('DELETE', '/api/admin/esp/talk/' + session2.id);
        assert.equal(del.status, 200, '结束后的历史记录应可删除');
        devDown2.req.destroy(); admDown2.req.destroy(); devUp2.req.destroy();
        console.log('PASS: esp_talk browser WS uplink, auth, WAV finalize, history audio/delete');
    }
    console.log('PASS: esp_talk full-duplex HTTP PCM streams, WAV finalize, history');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
    try { for (const s of handle.sessions.values()) handle.endSession(s, 'test end'); } catch (_) {}
    try { server.closeAllConnections?.(); server.close(); } catch (_) {}
    try { fs.rmSync(datasDir, { recursive: true, force: true }); } catch (_) {}
    setTimeout(() => process.exit(process.exitCode || 0), 50);
});
