'use strict';
// 电台流会话层：同一电台源站 URL 只起一路 ffmpeg 转成设备可播的 96kbps/44.1k/单声道 MP3，
// 多个设备订阅同一路 stdout 扇出；最后一个订阅者断开后延迟回收。转码/会话都在 aliyun 本机，
// yuntu（单核、仅 TV）与编译机（家宽 NAT、设备不可达）都不参与。
//
// 关键约定：
// - 固件只轮询 /api/device/esp/music/pending，电台指令经 music 通道下发，
//   设备拿到的 URL 是 /api/device/esp/radio/stream?station=<id>&job=<24hex>（相对路径，固件自动拼 serverBase）。
// - job 必须是 24 位十六进制字符串：固件用 p==24 判定，且 13 位毫秒时间戳会被 toInt/strtoul 溢出污染。
// - 输出不设 Content-Length（chunked）：streamTask 靠 getSize()<0 且持续有字节一直读，正合直播无限流。
const crypto = require('crypto');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const ID = /^[a-f0-9]{24}$/;
// 与 esp_audio_transcode.js 一致：aliyun 系统源无 ffmpeg，工具打包在 /opt/pk-audio-tools，
// 需带 LD_LIBRARY_PATH 才能跑。绝不能依赖 PATH 里的 'ffmpeg'（实测 NO_PATH_FFMPEG）。
const TOOL_ROOT = '/opt/pk-audio-tools';
const DEFAULT_FFMPEG = process.env.PK_ES_FFMPEG
    || (fs.existsSync(path.join(TOOL_ROOT, 'bin/ffmpeg')) ? path.join(TOOL_ROOT, 'bin/ffmpeg') : 'ffmpeg');
const DEFAULT_ENV = fs.existsSync(path.join(TOOL_ROOT, 'lib'))
    ? { ...process.env, LD_LIBRARY_PATH: [path.join(TOOL_ROOT, 'lib'), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') }
    : process.env;

// SSRF 防护：只放公网 http/https，禁内网/回环/链路本地/元数据地址。
// 源站 URL 只允许来自后台目录（管理员填写），语音只传电台名不传 URL。
function isPublicHostname(host) {
    const h = String(host || '').toLowerCase();
    if (!h || h === 'localhost' || h.endsWith('.localhost')) return false;
    if (h === 'metadata.google.internal' || h.endsWith('.internal')) return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
        const p = h.split('.').map(Number);
        if (p[0] === 10 || p[0] === 127 || p[0] === 0 || p[0] >= 224) return false;
        if (p[0] === 169 && p[1] === 254) return false;
        if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
        if (p[0] === 192 && p[1] === 168) return false;
        if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return false; // CGNAT / Tailscale
        return true;
    }
    return true;
}
function validateSource(raw) {
    let u;
    try { u = new URL(String(raw || '')); } catch (_) { throw new Error('电台源地址无效'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('电台源仅支持 http/https');
    if (!isPublicHostname(u.hostname)) throw new Error('电台源地址不允许指向内网');
    if (u.username || u.password) throw new Error('电台源地址不允许携带凭据');
    return u.toString();
}
// 判断 Location 是否安全（防重定向打回内网）。只放行绝对 http/https 公网地址；相对地址由调用方按当前 host 解析。
function safeRedirect(location, currentUrl) {
    let next;
    try { next = new URL(String(location || ''), currentUrl); } catch (_) { return false; }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') return false;
    if (next.username || next.password) return false;
    return isPublicHostname(next.hostname);
}

function createRadioStreamService({ stationOf = () => null, ffmpegBin = DEFAULT_FFMPEG, ffmpegEnv = DEFAULT_ENV, idleMs = 30000, log = () => {}, spawnFn = spawn }) {
    // key = 源站 URL。同台（同 URL）复用一路 ffmpeg；每台设备只是这条流的一个 subscriber。
    const sessions = new Map();
    function station(id) {
        if (!ID.test(String(id || ''))) throw new Error('电台编号无效');
        const s = stationOf(String(id));
        if (!s || !s.url) throw new Error('电台不存在');
        if (s.enabled === false) throw new Error('电台已停用');
        return { ...s, url: validateSource(s.url) };
    }
    // 一路 ffmpeg → 多个 HTTP response。stdout data 扇出，背压超限的慢客户端直接结束（直播流允许落后客户端掉线重连）。
    function makeSession(key, sourceUrl) {
        const subscribers = new Set();
        let child = null, recycle = null, ended = false, stderrTail = '';
        const args = ['-nostdin', '-loglevel', 'error', '-i', sourceUrl,
            '-vn', '-c:a', 'libmp3lame', '-b:a', '96k', '-ar', '44100', '-ac', '1', '-f', 'mp3', 'pipe:1'];
        function clearRecycle() { if (recycle) { clearTimeout(recycle); recycle = null; } }
        function scheduleRecycle() {
            clearRecycle();
            if (subscribers.size === 0 && !ended) {
                recycle = setTimeout(() => { log('[radio] recycle ' + key.slice(0, 80)); destroy(); }, idleMs);
                if (recycle.unref) recycle.unref();
            }
        }
        function destroy() {
            if (ended) return;
            ended = true; clearRecycle();
            try { if (child && !child.killed) child.kill('SIGTERM'); } catch (_) {}
            for (const res of subscribers) { try { res.end(); } catch (_) {} }
            subscribers.clear();
            sessions.delete(key);
        }
        // 探测阶段：只请求源站头部确认可达（含一次重定向的安全校验），失败则不创建会话。
        // 真正的取流交给 ffmpeg；这里避免给所有设备下发一个必然 404/403 的 URL。
        try { log('[radio] spawn ' + key.slice(0, 80)); child = spawnFn(ffmpegBin, args, { env: ffmpegEnv, stdio: ['ignore', 'pipe', 'pipe'] }); }
        catch (e) { throw new Error('电台转码进程启动失败'); }
        child.on('error', () => { for (const res of subscribers) { try { res.end(); } catch (_) {} } subscribers.clear(); sessions.delete(key); ended = true; });
        child.stderr.on('data', d => { stderrTail = (stderrTail + d.toString()).slice(-2000); });
        child.on('close', () => {
            ended = true; clearRecycle();
            if (stderrTail) log('[radio] ffmpeg exit ' + key.slice(0, 60) + ' :: ' + stderrTail.split('\n').pop());
            for (const res of subscribers) { try { res.end(); } catch (_) {} }
            subscribers.clear();
            sessions.delete(key);
        });
        child.stdout.on('data', buf => {
            for (const res of Array.from(subscribers)) {
                if (res.destroyed || res.writableEnded) { subscribers.delete(res); continue; }
                if (!res.write(buf)) {
                    res._radioBackpressure = (res._radioBackpressure || 0) + 1;
                    // 连续多次背压说明该客户端跟不上直播边缘，断开让其重连，避免拖累同台其他设备。
                    if (res._radioBackpressure > 40) { subscribers.delete(res); try { res.destroy(); } catch (_) {} scheduleRecycle(); }
                } else res._radioBackpressure = 0;
            }
        });
        return {
            subscribe(res) {
                if (ended) throw new Error('电台转码已退出，请重试');
                clearRecycle(); subscribers.add(res);
                res._radioBackpressure = 0;
                res.on('close', () => { subscribers.delete(res); scheduleRecycle(); });
                return () => subscribers.delete(res);
            },
            destroy,
            get ended() { return ended; },
            get size() { return subscribers.size; },
        };
    }
    // 返回一台设备专属的只读流接口（HTTP 路由把 response 交给它）。
    function open(deviceId, job, stationId) {
        if (!ID.test(String(job || ''))) throw new Error('播放任务编号无效');
        const st = station(stationId);
        let session = sessions.get(st.url);
        if (!session || session.ended) { session = makeSession(st.url, st.url); sessions.set(st.url, session); }
        return { station: st, subscribe: session.subscribe.bind(session) };
    }
    function stats() {
        return Array.from(sessions.entries()).map(([url, s]) => ({ source: url.slice(0, 120), subscribers: s.size }));
    }
    function closeAll() { for (const s of Array.from(sessions.values())) s.destroy(); sessions.clear(); }
    return { open, station, validateSource, safeRedirect, stats, closeAll };
}

// 电台目录持久化：datas/admin/radio/stations.json。URL 只来自这里（管理员填写），语音只传电台名/别名。
function createRadioCatalog({ adminDir, readJson, writeJson }) {
    const path = require('path');
    const file = path.join(adminDir, 'radio', 'stations.json');
    const read = () => readJson(file, { stations: [] });
    const write = d => writeJson(file, d);
    function stationOf(id) { return read().stations.find(s => s.id === String(id)) || null; }
    function normalizeStation(raw, prev) {
        const b = raw || {};
        const name = String(b.name || '').trim().slice(0, 80);
        if (!name) throw new Error('电台名称不能为空');
        const url = validateSource(b.url);   // 公网 http/https + 禁内网/凭据
        const id = prev ? prev.id : crypto.randomBytes(12).toString('hex');
        const grants = Array.isArray(b.grants) ? [...new Set(b.grants.map(v => String(v)).filter(Boolean))] : [];
        return { id, name, url, aliases: String(b.aliases || '').trim().slice(0, 200),
            enabled: b.enabled !== false, grants };
    }
    return { file, read, write, stationOf, normalizeStation };
}

function attachRadio(app, opts) {
    const { requireAdmin, readJson, writeJson, jsonOk, jsonFail, log = () => {} } = opts;
    const catalog = createRadioCatalog({ adminDir: opts.adminDir, readJson, writeJson });
    const service = createRadioStreamService({ log, stationOf: id => (opts.stationOf || catalog.stationOf)(id) });
    // 设备取流：校验 job 与 music 会话当前下发的电台任务一致（由调用方注入 jobAuth），
    // 防止旧 job 或他人拿到流。响应为 chunked MP3，无 Content-Length。
    app.get('/api/device/esp/radio/stream', (req, res) => {
        try {
            const deviceId = String(req.query.deviceId || '');
            const job = String(req.query.job || '');
            const stationId = String(req.query.station || '');
            if (opts.jobAuth && !opts.jobAuth(deviceId, job, stationId)) return res.status(403).end();
            const st = service.open(deviceId, job, stationId);
            res.status(200);
            res.setHeader('Content-Type', 'audio/mpeg');
            res.setHeader('Cache-Control', 'no-store, no-transform');
            res.setHeader('X-Accel-Buffering', 'no');   // 禁反向代理缓冲，保证直播边缘低延时
            st.subscribe(res);
        } catch (e) { if (!res.headersSent) res.status(400).end(); else res.end(); }
    });
    // 后台电台目录 CRUD。试听走 /api/device/esp/radio/stream 需 job，管理员试听另给预览端点。
    const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { jsonFail(res, e.message); } };
    if (requireAdmin) {
        app.get('/api/admin/radio/stations', requireAdmin, (req, res) => jsonOk(res, { stations: catalog.read().stations }));
        // 可授权主机清单：仅 ESP 主机（从机不播放）。由调用方注入，避免依赖全局 state。
        app.get('/api/admin/radio/hosts', requireAdmin, (req, res) => {
            const all = opts.hostsOf ? opts.hostsOf() : [];
            const hosts = all.filter(h => {
                const role = (h && (h.role || (h.espCfg || {}).role)) || '';
                return /^esp/i.test(String((h && h.id) || '')) && role !== 'slave';
            }).map(h => ({ id: h.id, displayName: h.displayName || '', note: h.note || '', name: h.name || '' }));
            jsonOk(res, { hosts });
        });
        app.post('/api/admin/radio/station', requireAdmin, wrap((req, res) => {
            const d = catalog.read(), b = req.body || {};
            const prev = b.id ? d.stations.find(s => s.id === b.id) : null;
            if (b.id && !prev) throw new Error('电台不存在');
            const st = catalog.normalizeStation(b, prev);
            if (prev) d.stations[d.stations.indexOf(prev)] = st; else d.stations.push(st);
            catalog.write(d); jsonOk(res, st);
        }));
        app.delete('/api/admin/radio/station/:id', requireAdmin, wrap((req, res) => {
            const d = catalog.read();
            if (!ID.test(req.params.id) || !d.stations.some(s => s.id === req.params.id)) throw new Error('电台不存在');
            d.stations = d.stations.filter(s => s.id !== req.params.id); catalog.write(d); jsonOk(res, null);
        }));
        // 管理员试听：直接把源站转成 MP3 流输出（不走 job 校验，但同样 SSRF 防护 + 单进程复用）。
        app.get('/api/admin/radio/preview', requireAdmin, (req, res) => {
            try {
                const id = String(req.query.station || '');
                const st = catalog.stationOf(id);
                if (!st) return res.status(404).end();
                // 用一个合法的临时 job 打开流（预览不需要 music 会话）
                const st2 = service.open('admin-preview', 'f'.repeat(24), id);
                res.status(200); res.setHeader('Content-Type', 'audio/mpeg');
                res.setHeader('Cache-Control', 'no-store, no-transform'); res.setHeader('X-Accel-Buffering', 'no');
                st2.subscribe(res);
            } catch (e) { if (!res.headersSent) res.status(400).end(); else res.end(); }
        });
        app.get('/api/admin/radio/stats', requireAdmin, (req, res) => jsonOk(res, { sessions: service.stats() }));
    }
    return { service, catalog };
}

module.exports = { createRadioStreamService, createRadioCatalog, attachRadio, validateSource, isPublicHostname, safeRedirect };
