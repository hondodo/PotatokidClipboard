'use strict';
// Run: NODE_PATH=pscreen_server/server/node_modules node pscreen_server/test/esp_call_test.js
// 语音通话闭环测试：H5 呼叫/接听/挂断/忙音、设备拨微信号、设备拨主机（双会话桥接）、拒接。
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const express = require('express');
const { attachEspTalk, H5_WS_PATH } = require('../server/esp_talk');

const datasDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-call-'));
const app = express();
app.use(express.json());
const machines = {
    'esp-a': { id: 'esp-a', name: '客厅主机', appVersion: 'oled-12.11', lastSeen: Date.now(), role: 'master' },
    'esp-b': { id: 'esp-b', name: '卧室主机', appVersion: 'oled-12.11', lastSeen: Date.now(), role: 'master' },
    'esp-slave': { id: 'esp-slave', name: '从机', appVersion: 'oled-12.11', lastSeen: Date.now(), role: 'slave' },
};
const contacts = [
    { number: '101', name: '妈妈', type: 'wechat', recipientId: 'r1' },
    { number: '102', name: '卧室', type: 'host', deviceId: 'esp-b' },
    { number: '103', name: '自己', type: 'host', deviceId: 'esp-a' },
];
const links = { abcd1234: 'esp-a' };
const wecomSent = [];
const events = [];
const wecomPush = {
    read: () => ({
        enabled: true,
        recipients: [{ id: 'r1', name: '妈妈', userId: 'u1' }],
        targets: { 'esp-a': 'r1' },
    }),
    sendText: (userId, content, label) => { wecomSent.push({ userId, content, label }); return Promise.resolve({ errcode: 0 }); },
};
const handle = attachEspTalk(app, {
    datasDir,
    requireAdmin: (req, res, next) => next(),
    jsonOk: (res, data, msg) => res.end(JSON.stringify({ code: 0, data, msg: msg || '' })),
    jsonFail: (res, msg, code, status, data) => {
        res.statusCode = status || 400;
        res.end(JSON.stringify({ code: 1, message: msg, data }));
    },
    safeDeviceId: (id) => String(id || '').replace(/[^a-zA-Z0-9_-]/g, ''),
    machineOf: (id) => machines[id] || null,
    adminOf: () => ({ role: 'admin' }),
    onTalkStart: (deviceId, info) => events.push({ type: 'talk_start', deviceId, ...info }),
    onTalkEnd: (deviceId, sessionId, reason, state) => events.push({ type: 'talk_end', deviceId, sessionId, reason, state }),
    onCallNotice: (deviceId, text) => events.push({ type: 'call_notice', deviceId, text }),
    contactsOf: () => contacts,
    deviceForCode: (code) => links[code] || '',
    codeForDevice: (id) => (id === 'esp-a' ? 'abcd1234' : ''),
    wecomPush,
    ringUrlFor: (id) => (id === 'esp-a' ? '/api/device/esp/ringtone/file?deviceId=esp-a' : ''),
    deviceNameOf: (id) => (machines[id] && machines[id].name) || id,
    h5CallerNameFor: () => '妈妈',
    log: () => {},
});
const server = http.createServer(app);
let port = 0;
let WebSocketClient = null;
try { WebSocketClient = require('ws'); } catch (_) {
    try { WebSocketClient = require(path.join(__dirname, '../server/node_modules/ws')); } catch (_) {}
}
handle.attachWs(server, '/api/admin/esp/talk/ws-up');

function postRaw(pathname, body, contentType) {
    return new Promise((resolve, reject) => {
        const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body || {}));
        const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST',
            headers: { 'Content-Type': contentType || 'application/json', 'Content-Length': data.length } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(data);
    });
}
const post = (p, body) => postRaw(p, body);
const postBinary = (p, buf) => postRaw(p, buf, 'application/octet-stream');
function get(pathname) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}
function readStreamChunk(pathname, waitMs) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (n) => { if (!done) { done = true; resolve(n); } };
        const req = http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
            res.once('data', (chunk) => { finish(chunk.length); req.destroy(); });
        });
        req.on('error', () => {});
        setTimeout(() => finish(0), waitMs || 600);
    });
}
const j = (r) => JSON.parse(r.text);
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const lastStart = (deviceId) => [...events].reverse().find((e) => e.type === 'talk_start' && e.deviceId === deviceId);
const lastEnd = (deviceId) => [...events].reverse().find((e) => e.type === 'talk_end' && e.deviceId === deviceId);

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;

    // 1) H5 呼叫主机：来电响铃 → 第二次呼叫忙音 → 接听 → H5 WS 鉴权 → 挂断
    {
        const start = j(await post('/api/m/abcd1234/call/start', {}));
        assert.equal(start.code, 0, start.message);
        const callId = start.data.callId;
        const st = lastStart('esp-a');
        assert.equal(st.mode, 'incoming');
        assert.equal(st.name, '妈妈');
        assert.equal(st.number, '手机');
        assert.equal(st.ringUrl, '/api/device/esp/ringtone/file?deviceId=esp-a');
        assert.ok(st.token);
        const busy = j(await post('/api/m/abcd1234/call/start', {}));
        assert.equal(busy.code, 1);
        assert.equal(busy.data && busy.data.busy, true);
        assert.ok(events.some((e) => e.type === 'call_notice' && e.deviceId === 'esp-a' && /通话中忙/.test(e.text)));
        const earlyDown = await get('/api/m/talk/down?code=abcd1234&callId=' + callId);
        assert.equal(earlyDown.status, 403);
        const claim = await get('/api/device/esp/talk/claim?deviceId=esp-a&token=' + st.token);
        assert.ok(claim.text.startsWith('calltalk|'), claim.text);
        const status = j(await get('/api/m/abcd1234/call/status?callId=' + callId));
        assert.equal(status.data.state, 'active');
        assert.equal(status.data.direction, 'out');
        assert.equal(status.data.role, 'caller');
        let downBytes = 0;
        const downReq = http.get({ host: '127.0.0.1', port, path: '/api/m/talk/down?code=abcd1234&callId=' + callId }, (res) => {
            res.on('data', (c) => { downBytes += c.length; });
        });
        downReq.on('error', () => {});
        const ws = new WebSocketClient('ws://127.0.0.1:' + port + H5_WS_PATH + '?code=abcd1234&callId=' + callId);
        await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
        ws.send(Buffer.alloc(640, 1));
        // 错误 callId 的 WS 必须被拒绝
        const badOpen = await new Promise((resolve) => {
            const bad = new WebSocketClient('ws://127.0.0.1:' + port + H5_WS_PATH + '?code=abcd1234&callId=' + '0'.repeat(24));
            bad.on('open', () => { bad.close(); resolve(true); });
            bad.on('error', () => resolve(false));
            bad.on('close', () => resolve(false));
        });
        assert.equal(badOpen, false);
        // H5 挂断
        const hang = j(await post('/api/m/abcd1234/call/hangup', { callId }));
        assert.equal(hang.data.ended, true);
        const end = lastEnd('esp-a');
        assert.equal(end.reason, '已挂断');
        assert.equal(end.state, 'ended');
        ws.close();
        downReq.destroy();
        await tick(30);
    }

    // 2) 设备拨微信号：企微通知 → H5 接听 → 设备收到 outgoing → 双向 → H5 挂断
    {
        const dial = await post('/api/device/esp/call/dial', { deviceId: 'esp-a', number: '101' });
        assert.ok(dial.text.startsWith('ok|'), dial.text);
        const [, token, name] = dial.text.split('|');
        assert.equal(name, '妈妈');
        await tick(20);
        assert.equal(wecomSent.length, 1);
        assert.equal(wecomSent[0].userId, 'u1');
        const m = /\/m\/abcd1234\?call=([a-f0-9]{24})/.exec(wecomSent[0].content);
        assert.ok(m, wecomSent[0].content);
        const callId = m[1];
        let status = j(await get('/api/m/abcd1234/call/status?callId=' + callId));
        assert.equal(status.data.state, 'ringing');
        assert.equal(status.data.direction, 'in');
        assert.equal(status.data.canAnswer, true);
        assert.equal(status.data.name, '妈妈');
        assert.equal(status.data.number, '101');
        const earlyClaim = await get('/api/device/esp/talk/claim?deviceId=esp-a&token=' + token);
        assert.equal(earlyClaim.text, '');
        const ans = j(await post('/api/m/abcd1234/call/answer', { callId }));
        assert.equal(ans.code, 0, ans.message);
        const st = lastStart('esp-a');
        assert.equal(st.mode, 'outgoing');
        const claim = await get('/api/device/esp/talk/claim?deviceId=esp-a&token=' + token);
        assert.ok(claim.text.startsWith('calltalk|'), claim.text);
        status = j(await get('/api/m/abcd1234/call/status?callId=' + callId));
        assert.equal(status.data.state, 'active');
        await postBinary('/api/device/esp/talk/up?deviceId=esp-a&token=' + token, Buffer.alloc(640, 2));
        let h5Bytes = 0;
        const h5Down = http.get({ host: '127.0.0.1', port, path: '/api/m/talk/down?code=abcd1234&callId=' + callId }, (res) => {
            res.on('data', (c) => { h5Bytes += c.length; });
        });
        h5Down.on('error', () => {});
        await tick(150);
        assert.ok(h5Bytes > 0, 'H5 下行应收到设备上行 PCM');
        await post('/api/m/abcd1234/call/hangup', { callId });
        h5Down.destroy();
        assert.equal(lastEnd('esp-a').reason, '已挂断');
    }

    // 3) 设备拨主机：被叫 incoming → 接听 → 主叫 outgoing → 双向桥接 → 主叫挂断
    {
        const dial = await post('/api/device/esp/call/dial', { deviceId: 'esp-a', number: '102' });
        assert.ok(dial.text.startsWith('ok|'), dial.text);
        const [, tokenA, name] = dial.text.split('|');
        assert.equal(name, '卧室');
        const stB = lastStart('esp-b');
        assert.equal(stB.mode, 'incoming');
        assert.equal(stB.name, '卧室');
        assert.equal(stB.number, '102');
        // 主叫正在响铃 → H5 呼 esp-a 忙 + 设备收到忙提示
        const busy = j(await post('/api/m/abcd1234/call/start', {}));
        assert.equal(busy.code, 1);
        assert.equal(busy.data && busy.data.busy, true);
        assert.ok(events.some((e) => e.type === 'call_notice' && e.deviceId === 'esp-a' && /通话中忙/.test(e.text)));
        // 被叫接听
        const claimB = await get('/api/device/esp/talk/claim?deviceId=esp-b&token=' + stB.token);
        assert.ok(claimB.text.startsWith('calltalk|'), claimB.text);
        const stA = lastStart('esp-a');
        assert.equal(stA.mode, 'outgoing');
        assert.equal(stA.token, tokenA);
        const claimA = await get('/api/device/esp/talk/claim?deviceId=esp-a&token=' + tokenA);
        assert.ok(claimA.text.startsWith('calltalk|'), claimA.text);
        // 双向桥接：A 上行 → B 下行；B 上行 → A 下行
        const downB = readStreamChunk('/api/device/esp/talk/down?deviceId=esp-b&token=' + stB.token, 500);
        const downA = readStreamChunk('/api/device/esp/talk/down?deviceId=esp-a&token=' + tokenA, 500);
        await postBinary('/api/device/esp/talk/up?deviceId=esp-a&token=' + tokenA, Buffer.alloc(640, 3));
        await postBinary('/api/device/esp/talk/up?deviceId=esp-b&token=' + stB.token, Buffer.alloc(640, 4));
        assert.ok(await downB > 0, 'B 下行应收到 A 的上行');
        assert.ok(await downA > 0, 'A 下行应收到 B 的上行');
        // 主叫挂断 → 对端收到「对方已挂断」
        await post('/api/device/esp/talk/end', { deviceId: 'esp-a', token: tokenA, reason: 'hangup' });
        assert.equal(lastEnd('esp-a').reason, '已挂断');
        assert.equal(lastEnd('esp-b').reason, '对方已挂断');
    }

    // 4) 设备拨主机：被叫拒接 → 主叫收到「对方已拒绝」
    {
        const dial = await post('/api/device/esp/call/dial', { deviceId: 'esp-a', number: '102' });
        assert.ok(dial.text.startsWith('ok|'), dial.text);
        const stB = lastStart('esp-b');
        const rej = await post('/api/device/esp/talk/end', { deviceId: 'esp-b', token: stB.token, reason: 'reject' });
        assert.equal(j(rej).code, 0);
        const endA = lastEnd('esp-a');
        assert.equal(endA.reason, '对方已拒绝');
        assert.equal(endA.state, 'failed');
        // 被叫也退出 ringing，可再次接听新呼叫
        const again = await post('/api/device/esp/call/dial', { deviceId: 'esp-a', number: '102' });
        assert.ok(again.text.startsWith('ok|'), again.text);
        const stB2 = lastStart('esp-b');
        await post('/api/device/esp/call/hangup', { deviceId: 'esp-a' });
        assert.equal(lastEnd('esp-a').reason, '主叫挂断');
        assert.equal(lastEnd('esp-b').reason, '对方已挂断');
        assert.ok(stB2.token);
        // 空闲后校验异常输入
        const selfDial = await post('/api/device/esp/call/dial', { deviceId: 'esp-a', number: '103' });
        assert.ok(selfDial.text.startsWith('fail|'), selfDial.text);
        const slaveDial = await post('/api/device/esp/call/dial', { deviceId: 'esp-slave', number: '102' });
        assert.ok(slaveDial.text.startsWith('fail|'), slaveDial.text);
        const missing = await post('/api/device/esp/call/dial', { deviceId: 'esp-a', number: '999' });
        assert.ok(missing.text.startsWith('fail|'), missing.text);
        const badNumber = await post('/api/device/esp/call/dial', { deviceId: 'esp-a', number: '12' });
        assert.ok(badNumber.text.startsWith('fail|'), badNumber.text);
    }

    // 5) 测试台自动接听与 H5 来电页区分：mode=auto vs mode=incoming
    {
        const auto = j(await post('/api/admin/esp/talk/start', { deviceId: 'esp-a', confirmed: true }));
        assert.equal(auto.code, 0, auto.message);
        assert.equal(lastStart('esp-a').mode, 'auto');
        await post('/api/admin/esp/talk/hangup', { deviceId: 'esp-a' });
        const h5 = j(await post('/api/m/abcd1234/call/start', {}));
        assert.equal(h5.code, 0, h5.message);
        assert.equal(lastStart('esp-a').mode, 'incoming');
        await post('/api/m/abcd1234/call/hangup', { callId: h5.data.callId });
    }

    console.log('PASS: esp_call H5 呼叫/忙音/接听/WS 鉴权/挂断、拨微信号、拨主机桥接/拒接、测试台自动接听区分');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
    try { server.close(); } catch (_) {}
    setTimeout(() => process.exit(process.exitCode || 0), 100);
});
