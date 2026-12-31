'use strict';

// ESP 主机控制面：短消息、ACK、断线补发。音频数据不走此通道。
// oled-12.05：升级握手必须带设备令牌（服务端 HMAC 签发，心跳下发，12 小时滚动窗口）。
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_PENDING = 128;
const EVENT_TTL_MS = 10 * 60 * 1000;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;
const TOKEN_BUCKET_MS = 12 * 60 * 60 * 1000;

function attachEspControlWs(httpServer, pathName = '/api/device/esp/control', options = {}) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });
    const online = new Map();
    const pending = new Map();

    // 令牌密钥落盘到 datas，服务重启/多实例保持一致；不放进仓库。
    let secret = null;
    function loadSecret() {
        if (secret) return secret;
        const file = options.dataFile ? String(options.dataFile) : '';
        try {
            if (file && fs.existsSync(file)) {
                const raw = fs.readFileSync(file, 'utf8').trim();
                if (/^[a-f0-9]{32,128}$/i.test(raw)) { secret = Buffer.from(raw, 'hex'); return secret; }
            }
        } catch (_) {}
        secret = crypto.randomBytes(32);
        if (file) {
            try {
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, secret.toString('hex') + '\n', { mode: 0o600 });
            } catch (e) {
                console.error('[esp-control] 令牌密钥写盘失败:', e && e.message || e);
            }
        }
        return secret;
    }
    loadSecret();

    const bucketNow = (ms = Date.now()) => Math.floor(ms / TOKEN_BUCKET_MS);
    const sign = (id, bucket) => crypto.createHmac('sha256', loadSecret())
        .update(String(id) + '|' + String(bucket)).digest('hex').slice(0, 24);
    function issueToken(deviceId) {
        const id = String(deviceId || '').trim();
        if (!DEVICE_ID_RE.test(id)) return '';
        const b = bucketNow();
        return b.toString(36) + '.' + sign(id, b);
    }
    function verifyToken(deviceId, token) {
        const parts = String(token || '').split('.');
        if (parts.length !== 2) return false;
        const b = parseInt(parts[0], 36);
        if (!Number.isFinite(b)) return false;
        const now = bucketNow();
        if (b !== now && b !== now - 1) return false;
        const want = Buffer.from(sign(deviceId, b));
        const got = Buffer.from(parts[1]);
        return want.length === got.length && crypto.timingSafeEqual(want, got);
    }

    function send(ws, frame) {
        if (!ws || ws.readyState !== ws.OPEN) return false;
        try { ws.send(JSON.stringify(frame)); return true; } catch (_) { return false; }
    }
    function devicePending(id) {
        let list = pending.get(id);
        if (!list) { list = []; pending.set(id, list); }
        return list;
    }
    function gc(id) {
        const list = devicePending(id);
        const now = Date.now();
        while (list.length && (now - list[0].createdAt > EVENT_TTL_MS || list.length > MAX_PENDING)) list.shift();
    }
    function replay(ws, id, lastAck) {
        const list = devicePending(id);
        gc(id);
        if (!list.length) return 0;
        // 以设备已确认的 eventId 为锚点：找到就只补它之后的事件；找不到（ACK 已消费/服务重启）
        // 说明 lastAck 不是待补队列里的项，全部补发，由设备按 lastAck 去重。
        const idx = lastAck ? list.findIndex((item) => item.eventId === lastAck) : -1;
        const from = idx >= 0 ? idx + 1 : 0;
        let n = 0;
        for (let i = from; i < list.length; i++) {
            const item = list[i];
            if (send(ws, { t: 'event', eventId: item.eventId, name: item.name, data: item.data, ts: item.createdAt })) n++;
        }
        return n;
    }
    function push(deviceId, name, data = {}) {
        const id = String(deviceId || '').trim();
        if (!DEVICE_ID_RE.test(id) || !/^[A-Za-z0-9_.:-]{1,64}$/.test(String(name || ''))) return '';
        const eventId = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
        const item = { eventId, name: String(name), data: data && typeof data === 'object' ? data : {}, createdAt: Date.now() };
        const list = devicePending(id); list.push(item); gc(id);
        const ws = online.get(id);
        if (ws) send(ws, { t: 'event', eventId, name: item.name, data: item.data, ts: item.createdAt });
        return eventId;
    }
    function isOnline(deviceId) { return online.has(String(deviceId || '')); }

    httpServer.on('upgrade', (request, socket, head) => {
        let url;
        try { url = new URL(request.url, 'http://localhost'); } catch (_) { return; }
        if (url.pathname !== pathName) return;
        const id = String(url.searchParams.get('deviceId') || '').trim();
        const token = String(url.searchParams.get('token') || '');
        if (!DEVICE_ID_RE.test(id)) {
            socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
            socket.destroy(); return;
        }
        if (!verifyToken(id, token)) {
            console.log(`[esp-control] auth reject device=${id}`);
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            socket.destroy(); return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, id));
    });
    wss.on('connection', (ws, id) => {
        ws.deviceId = id; ws.isAlive = true;
        const old = online.get(id); if (old && old !== ws) { try { old.close(4001, 'replaced'); } catch (_) {} }
        online.set(id, ws);
        console.log(`[esp-control] connected device=${id}`);
        send(ws, { t: 'ready', deviceId: id, serverTime: Date.now() });
        ws.on('pong', () => { ws.isAlive = true; });
        ws.on('message', (raw) => {
            let frame; try { frame = JSON.parse(raw.toString()); } catch (_) { return send(ws, { t: 'error', code: 400, msg: 'invalid json' }); }
            if (!frame || typeof frame.t !== 'string') return;
            if (frame.t === 'ping') return send(ws, { t: 'pong', ts: Date.now() });
            if (frame.t === 'hello') {
                console.log(`[esp-control] hello device=${id} fw=${frame.fw || '?'} role=${frame.role || '?'}`);
                return send(ws, { t: 'hello_ok', deviceId: id, serverTime: Date.now() });
            }
            if (frame.t === 'resume') {
                const lastAck = String(frame.lastAck || '');
                const n = replay(ws, id, lastAck);
                console.log(`[esp-control] resume device=${id} lastAck=${lastAck || '-'} replayed=${n}`);
                return;
            }
            if (frame.t === 'ack') {
                const eventId = String(frame.eventId || '');
                const list = devicePending(id);
                const i = list.findIndex((x) => x.eventId === eventId);
                if (i >= 0) list.splice(i, 1);
                console.log(`[esp-control] ack device=${id} eventId=${eventId} hit=${i >= 0 ? 1 : 0}`);
                return send(ws, { t: 'ack_ok', eventId });
            }
            if (frame.t === 'report') return send(ws, { t: 'result', id: frame.id || '', ok: true });
            send(ws, { t: 'error', code: 400, msg: `unknown type: ${frame.t}` });
        });
        ws.on('close', (code) => {
            if (online.get(id) === ws) {
                online.delete(id);
                console.log(`[esp-control] closed device=${id} code=${code}`);
            }
        });
        ws.on('error', (err) => {
            console.log(`[esp-control] error device=${id} msg=${err && err.message || err}`);
        });
    });
    const heartbeat = setInterval(() => {
        for (const ws of wss.clients) {
            if (!ws.isAlive) { try { ws.terminate(); } catch (_) {} } else { ws.isAlive = false; try { ws.ping(); } catch (_) {} }
        }
    }, 30000);
    heartbeat.unref?.();
    httpServer.on('close', () => { clearInterval(heartbeat); wss.close(); });
    console.log(`[esp-control] WebSocket 已挂载: ${pathName}`);
    return { push, isOnline, online, pending, issueToken, verifyToken };
}

module.exports = { attachEspControlWs };
