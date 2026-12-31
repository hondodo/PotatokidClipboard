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
const ADPCM = require('../server/esp_adpcm');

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

    // 第三轮：16k ADPCM 压缩（enc=adpcm），设备下行 83B/10ms，上行解码后浏览器仍收 PCM
    {
        const started3 = await req('POST', '/api/admin/esp/talk/start',
            JSON.stringify({ deviceId: 'esp32s3-test', aec: true, delayMs: 95, confirmed: true }),
            { 'Content-Type': 'application/json' });
        assert.equal(started3.status, 200);
        const session3 = JSON.parse(started3.body.toString()).data;
        const s3 = handle.sessions.get('esp32s3-test');
        const claim3 = await req('GET', '/api/device/esp/talk/claim?deviceId=esp32s3-test&token=' + s3.token);
        assert.equal(claim3.body.toString(), 'calltalk|95|1|' + session3.id);
        const devDown3 = await new Promise((resolve, reject) => {
            const r = http.get({ host: '127.0.0.1', port,
                path: '/api/device/esp/talk/down?deviceId=esp32s3-test&token=' + s3.token + '&enc=adpcm' },
                (res) => resolve({ req: r, res }));
            r.on('error', reject);
        });
        const admDown3 = await new Promise((resolve, reject) => {
            const r = http.get({ host: '127.0.0.1', port,
                path: '/api/admin/esp/talk/admin-down?sessionId=' + session3.id },
                (res) => resolve({ req: r, res }));
            r.on('error', reject);
        });
        const devUp3 = streamReq('POST', '/api/device/esp/talk/up?deviceId=esp32s3-test&token=' + s3.token + '&enc=adpcm');
        const admUp3 = streamReq('POST', '/api/admin/esp/talk/admin-up?sessionId=' + session3.id);

        const devDownChunks = [];
        let admDownBytes = 0, admSawSignal = false;
        devDown3.res.on('data', (c) => devDownChunks.push(c));
        admDown3.res.on('data', (c) => {
            admDownBytes += c.length;
            if (c.includes(0x1f, 0x40)) admSawSignal = true;
        });
        const encState = { pred: 0, idx: 0 };
        for (let i = 0; i < 12; i++) {
            admUp3.req.write(chunkedFrame(pcmChunk(640)));
            const frames = ADPCM.encodeFrames(pcmChunk(640), encState);
            devUp3.req.write(chunkedFrame(Buffer.concat(frames)));
            await sleep(20);
        }
        await sleep(150);
        const devWire = Buffer.concat(devDownChunks);
        const nFrames = Math.floor(devWire.length / ADPCM.FRAME_WIRE_BYTES);
        assert(nFrames >= 6, '设备应收到连续 ADPCM 帧流: ' + devWire.length);
        let devSawSignal = false;
        for (let i = 0; i < nFrames; i++) {
            const pcm = ADPCM.decodeFrame(devWire, undefined, i * ADPCM.FRAME_WIRE_BYTES);
            if (pcm.includes(0x1f, 0x40)) devSawSignal = true;
        }
        assert(devSawSignal, '设备下行 ADPCM 应解码出后台麦克风真实信号');
        assert(admSawSignal, '浏览器下行应收到设备 ADPCM 解码后的 PCM 真实信号');
        assert(admDownBytes > 6400, '浏览器下行仍是 16k PCM: ' + admDownBytes);
        assert.equal(s3.espAdpcm, true);
        assert(s3.stats.realUpBytes > 0 && s3.stats.downBytes > 0);
        assert(s3.stats.downBytes < admDownBytes / 2, '设备下行压缩后应显著小于浏览器 PCM 速率');

        devUp3.req.end('0\r\n\r\n');
        await sleep(5200);
        assert.equal(s3.ended, true, 'ADPCM 上行结束且超过宽限应收尾');
        const espWav3 = fs.readFileSync(path.join(datasDir, 'esp_talk', session3.id + '_esp.wav'));
        assert.equal(espWav3.readUInt32LE(40), espWav3.length - 44, 'ADPCM 上行录制的 WAV 长度应正确');
        assert(espWav3.includes(0x1f, 0x40), 'ADPCM 上行录制的 WAV 应包含真实 PCM 信号');
        devDown3.req.destroy(); admDown3.req.destroy(); admUp3.req.destroy();
        console.log('PASS: esp_talk 16k ADPCM compressed uplink/downlink, PCM transcode, WAV finalize');
    }
    console.log('PASS: esp_talk full-duplex HTTP PCM streams, WAV finalize, history');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
    try { for (const s of handle.sessions.values()) handle.endSession(s, 'test end'); } catch (_) {}
    try { server.closeAllConnections?.(); server.close(); } catch (_) {}
    try { fs.rmSync(datasDir, { recursive: true, force: true }); } catch (_) {}
    setTimeout(() => process.exit(process.exitCode || 0), 50);
});
