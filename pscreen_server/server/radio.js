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
const { createPseudoStream, createSubtitleEngine } = require('./radio_subtitle');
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

function createRadioStreamService({
    stationOf = () => null, ffmpegBin = DEFAULT_FFMPEG, ffmpegEnv = DEFAULT_ENV, idleMs = 30000,
    log = () => {}, spawnFn = spawn,
    subtitleEnabled = () => false, subtitleSttUrl = () => '', subtitleDebounce = () => false,
}) {
    // key = 源站 URL。同台（同 URL）复用一路 ffmpeg；每台设备只是这条流的一个 subscriber。
    const sessions = new Map();
    // HLS 源（如 7 秒一分片）经 ffmpeg 转码后是「每 7 秒突发 ~84KB、中间 6~7 秒零字节」，
    // 而设备 PCM 环形缓冲按 44.1k/单声道播放速率恰好等于平均码率，没有余量建立水位，
    // 一遇抖动就抽空（ring=0、underrun 飙高、播几秒停几秒）。
    // 设备订阅走匀速整形：把突发块按 96kbps 恒定速率写给设备，消除空窗；
    // 浏览器试听/源诊断保留原直通扇出（浏览器缓冲大，且诊断 trace 依赖原字节时序）。
    const PACE_TICK_MS = 20;
    const PACE_BPS = 12500;                              // 96kbps + 4% 余量，稳态不积压
    const PACE_BYTES_PER_TICK = Math.round(PACE_BPS * PACE_TICK_MS / 1000); // 250B
    const PACE_MAX_QUEUE = 192 * 1024;                   // 积压 >15s 时 2x 追赶，防延迟无限增大
    // 电台 id → 源 URL：字幕查询不能每次重算节目快照（linked 台要读一堆文件），只记打开过的台。
    const stationUrls = new Map();
    const subtitleEngine = createSubtitleEngine({
        ffmpegBin, ffmpegEnv, spawnFn, log,
        enabled: subtitleEnabled, sttUrl: subtitleSttUrl,
    });
    function station(id) {
        if (!ID.test(String(id || ''))) throw new Error('电台编号无效');
        const s = stationOf(String(id));
        if (!s || !s.url) throw new Error('电台不存在');
        if (s.enabled === false) throw new Error('电台已停用');
        if (s.sourceType === 'linked' && (!s.linkState || s.linkState.status !== 'ok')) throw new Error(s.linkState?.message || '电台关联无法确认');
        return { ...s, url: validateSource(s.url) };
    }
    // 一路 ffmpeg → 多个 HTTP response。stdout data 扇出，背压超限的慢客户端直接结束（直播流允许落后客户端掉线重连）。
    function makeSession(key, sourceUrl) {
        const subscribers = new Set();
        const pacedSubscribers = new Set();
        let child = null, recycle = null, ended = false, stderrTail = '';
        let firstByteTimer = null;
        const sessionId = crypto.randomBytes(6).toString('hex');
        const born = performance.now();
        let firstOutputMs = null;
        const diagnostics = new Set();
        const report = (event, fields = {}) => { for (const fn of diagnostics) fn(event, { sessionId, sessionMs: Math.round(performance.now() - born), ...fields }); };
        // 字幕只在这条会话第一次被 /music/pending 查询时才启动识别（见 subtitlePage），
        // 没人要字幕就不额外解一路 PCM，也不调 SenseVoice。
        let subtitleTap = null;
        let pseudoStream = null;
        function ensureSubtitleTap() {
            if (!subtitleEnabled()) return null;
            if (!pseudoStream) {
                pseudoStream = createPseudoStream({
                    transcribe: (pcm, cb) => subtitleEngine.transcribe(pcm, cb),
                    debounce: () => subtitleDebounce(),
                    log,
                });
            }
            if (!subtitleTap) subtitleTap = subtitleEngine.createTap(chunk => { if (pseudoStream) pseudoStream.feed(chunk); });
            if (!subtitleTap.running) subtitleTap.start();
            return subtitleTap;
        }
        // rw_timeout 让上游卡住时 ffmpeg 自己在 6s 内失败退出，而不是无限等数据；
        // 现场：源站 15s 不给字节，设备只看到 HTTP 读超时(-11)，既没有错误也拿不到响应头。
        const args = ['-nostdin', '-loglevel', 'error', '-rw_timeout', '6000000', '-i', sourceUrl,
            '-vn', '-c:a', 'libmp3lame', '-b:a', '96k', '-ar', '44100', '-ac', '1', '-f', 'mp3', 'pipe:1'];
        // 首字节看门狗：响应头要等第一块音频才发出，超过这个时间还没有输出就直接失败，
        // 让设备立刻拿到 503（而不是干等 15s 读超时），日志里也能区分“源站没数据”和“服务器不可达”。
        const FIRST_BYTE_MS = 9000;
        function clearRecycle() { if (recycle) { clearTimeout(recycle); recycle = null; } }
        function scheduleRecycle() {
            clearRecycle();
            if (subscribers.size === 0 && pacedSubscribers.size === 0 && !ended) {
                recycle = setTimeout(() => { log('[radio] recycle ' + key.slice(0, 80)); destroy(); }, idleMs);
                if (recycle.unref) recycle.unref();
            }
        }
        // 还没有任何音频输出时，用 503 收尾（此时响应头未发，设备可据此判定源站失败）。
        function endSubscribers() {
            for (const res of subscribers) {
                try {
                    if (firstOutputMs === null && !res.headersSent) res.status(503).end();
                    else res.end();
                } catch (_) {}
            }
            subscribers.clear();
            for (const p of pacedSubscribers) {
                p.stop();
                try {
                    if (firstOutputMs === null && !p.res.headersSent) p.res.status(503).end();
                    else p.res.end();
                } catch (_) {}
            }
            pacedSubscribers.clear();
        }
        function destroy() {
            if (ended) return;
            ended = true; clearRecycle();
            if (subtitleTap) { try { subtitleTap.stop(); } catch (_) {} subtitleTap = null; }
            if (pseudoStream) { pseudoStream.reset(); pseudoStream = null; }
            if (firstByteTimer) { clearTimeout(firstByteTimer); firstByteTimer = null; }
            try { if (child && !child.killed) child.kill('SIGTERM'); } catch (_) {}
            endSubscribers();
            sessions.delete(key);
        }
        // 探测阶段：只请求源站头部确认可达（含一次重定向的安全校验），失败则不创建会话。
        // 真正的取流交给 ffmpeg；这里避免给所有设备下发一个必然 404/403 的 URL。
        try { log('[radio] spawn ' + key.slice(0, 80)); child = spawnFn(ffmpegBin, args, { env: ffmpegEnv, stdio: ['ignore', 'pipe', 'pipe'] }); }
        catch (e) { throw new Error('电台转码进程启动失败'); }
        child.on('error', () => { endSubscribers(); sessions.delete(key); ended = true; });
        child.stderr.on('data', d => { stderrTail = (stderrTail + d.toString()).slice(-2000); });
        child.on('error', e => report('spawn_error', { code: e.code || 'unknown' }));
        child.on('close', (code, signal) => report('process_exit', { code, signal, stderr: stderrTail.replace(/https?:\/\/\S+/g, '[url]').slice(-800) }));
        child.on('close', () => {
            ended = true; clearRecycle();
            if (subtitleTap) { try { subtitleTap.stop(); } catch (_) {} subtitleTap = null; }
            if (pseudoStream) { pseudoStream.reset(); pseudoStream = null; }
            if (firstByteTimer) { clearTimeout(firstByteTimer); firstByteTimer = null; }
            if (stderrTail) log('[radio] ffmpeg exit ' + key.slice(0, 60) + ' :: ' + stderrTail.split('\n').pop());
            if (firstOutputMs === null) log('[radio] no-first-byte ' + key.slice(0, 60));
            endSubscribers();
            sessions.delete(key);
        });
        firstByteTimer = setTimeout(() => {
            if (ended || firstOutputMs !== null) return;
            log('[radio] first-byte watchdog ' + key.slice(0, 60));
            destroy();
        }, FIRST_BYTE_MS);
        if (firstByteTimer.unref) firstByteTimer.unref();
        // 设备订阅的匀速整形器：把 HLS 7 秒突发块摊成 96kbps 恒定细流，
        // 让设备 PCM 环形缓冲始终有稳定水位，不再出现 6~7 秒空窗。
        function makePacer(res) {
            const p = {
                res, queue: [], bytes: 0, paused: false, bp: 0, timer: null, closed: false,
                stop() {
                    p.closed = true;
                    if (p.timer) { clearInterval(p.timer); p.timer = null; }
                    p.queue.length = 0; p.bytes = 0;
                },
                drop() {
                    p.stop(); pacedSubscribers.delete(p);
                    try { res.destroy(); } catch (_) {}
                    scheduleRecycle();
                },
                push(buf) {
                    if (p.closed || res.destroyed || res.writableEnded) return;
                    p.queue.push(buf); p.bytes += buf.length;
                    if (!p.timer) {
                        p.timer = setInterval(() => p.tick(), PACE_TICK_MS);
                        if (p.timer.unref) p.timer.unref();
                    }
                },
                tick() {
                    if (p.closed || res.destroyed || res.writableEnded) { p.drop(); return; }
                    if (p.paused) return;
                    let allow = PACE_BYTES_PER_TICK;
                    if (p.bytes > PACE_MAX_QUEUE) allow *= 2;   // 积压过深时追赶直播边缘
                    while (allow > 0 && p.queue.length) {
                        const head = p.queue[0];
                        const slice = head.length <= allow ? head : head.subarray(0, allow);
                        const ok = res.write(slice);
                        p.bytes -= slice.length;
                        if (slice.length === head.length) p.queue.shift();
                        else p.queue[0] = head.subarray(slice.length);
                        allow -= slice.length;
                        if (!ok) {
                            p.paused = true; p.bp++;
                            res.once('drain', () => { p.paused = false; });
                        }
                        if (p.bp > 40) { p.drop(); return; }
                    }
                },
            };
            return p;
        }
        child.stdout.on('data', buf => {
            if (subtitleTap) subtitleTap.feed(buf);
            if (firstOutputMs === null) {
                firstOutputMs = Math.round(performance.now() - born);
                if (firstByteTimer) { clearTimeout(firstByteTimer); firstByteTimer = null; }
                log('[radio] first-byte ' + key.slice(0, 60) + ' ' + firstOutputMs + 'ms');
                report('transcode_first_output', { bytes: buf.length });
            }
            for (const res of Array.from(subscribers)) {
                if (res.destroyed || res.writableEnded) { subscribers.delete(res); continue; }
                if (!res.write(buf)) {
                    res._radioBackpressure = (res._radioBackpressure || 0) + 1;
                    // 连续多次背压说明该客户端跟不上直播边缘，断开让其重连，避免拖累同台其他设备。
                    if (res._radioBackpressure > 40) { subscribers.delete(res); try { res.destroy(); } catch (_) {} scheduleRecycle(); }
                } else res._radioBackpressure = 0;
            }
            for (const p of Array.from(pacedSubscribers)) p.push(buf);
        });
        return {
            subscribe(res, diagnostic, pace = false) {
                if (diagnostic) {
                    diagnostics.add(diagnostic);
                    diagnostic('subscribe', { sessionId, sessionAgeMs: Math.round(performance.now() - born), firstOutputMs });
                    res.on('close', () => diagnostics.delete(diagnostic));
                }
                if (ended) throw new Error('电台转码已退出，请重试');
                clearRecycle();
                if (pace) {
                    const p = makePacer(res);
                    pacedSubscribers.add(p);
                    res.on('close', () => { p.stop(); pacedSubscribers.delete(p); scheduleRecycle(); });
                    return () => { p.stop(); pacedSubscribers.delete(p); };
                }
                subscribers.add(res);
                res._radioBackpressure = 0;
                res.on('close', () => { subscribers.delete(res); scheduleRecycle(); });
                return () => subscribers.delete(res);
            },
            destroy,
            get ended() { return ended; },
            get size() { return subscribers.size + pacedSubscribers.size; },
            // 只有设备带 sub=1 轮询时才会走到这里；返回值给 /music/pending 拼第二行。
            // bufms = 设备当前缓冲的毫秒数（固件上报），用于闭环对齐字幕与真实播放位置。
            subtitlePage(bufms) {
                ensureSubtitleTap();
                if (!pseudoStream) return null;
                if (bufms != null && bufms !== '') pseudoStream.setDeviceBufferedMs(bufms);
                return pseudoStream.latest();
            },
            stopSubtitle() {
                if (subtitleTap) { try { subtitleTap.stop(); } catch (_) {} subtitleTap = null; }
                if (pseudoStream) { pseudoStream.reset(); pseudoStream = null; }
            },
        };
    }
    // 返回一台设备专属的只读流接口（HTTP 路由把 response 交给它）。
    function open(deviceId, job, stationId) {
        if (!ID.test(String(job || ''))) throw new Error('播放任务编号无效');
        const st = station(stationId);
        stationUrls.set(String(stationId), st.url);
        let session = sessions.get(st.url);
        const reused = !!(session && !session.ended);
        if (!session || session.ended) { session = makeSession(st.url, st.url); sessions.set(st.url, session); }
        return { station: st, reused, subscribe: session.subscribe.bind(session) };
    }
    function stats() {
        return Array.from(sessions.entries()).map(([url, s]) => ({ source: url.slice(0, 120), subscribers: s.size }));
    }
    // 给 /music/pending 用：按电台 id 找当前会话的最新一页字幕；没有会话/没开启就返回 null。
    // bufms 同 subtitlePage：设备上报的缓冲毫秒，可缺省（旧固件）。
    function subtitleFor(stationId, bufms) {
        if (!subtitleEnabled()) return null;
        const url = stationUrls.get(String(stationId || ''));
        const session = url ? sessions.get(url) : null;
        if (!session || session.ended) return null;
        try { return session.subtitlePage(bufms); } catch (_) { return null; }
    }
    // 后台关掉字幕开关时立即停掉所有识别进程；重新打开后等下一次轮询自动重启。
    function stopSubtitles() { for (const s of sessions.values()) s.stopSubtitle(); }
    function closeAll() { for (const s of Array.from(sessions.values())) s.destroy(); sessions.clear(); }
    // subtitleEnabled 也挂到 service 上：admin.js 只持有 service，开关判断必须能从这里读到。
    return { open, station, validateSource, safeRedirect, stats, closeAll, subtitleFor, stopSubtitles, subtitleEnabled };
}

// 按原始地址精确关联，不以频道名、顺序或 URL 归一化结果猜测替代源。
function radioSourceSnapshot(screenDir) {
    try {
        const { composeFromDir } = require('./programs');
        if (!screenDir) throw new Error('未配置节目目录');
        const required = ['collect.m3u', 'audio.m3u', 'result.m3u', 'source.txt',
            'tv_name_hide.txt', 'tv_name_order.txt', 'remove_source.txt', 'remove_source_contains.txt'];
        for (const name of required) fs.readFileSync(path.join(screenDir, name), 'utf8');
        const { inputs, result } = composeFromDir(screenDir);
        fs.readFileSync(path.join(screenDir, inputs.remoteFile), 'utf8');
        const effective = new Set(result.finalChannels.flatMap(c => c.sources));
        const byUrl = new Map();
        for (const [file, channels] of [['collect.m3u', inputs.collect], [inputs.remoteFile, inputs.remote], ['audio.m3u', inputs.audio]]) {
            for (const c of channels) for (const url of c.sources) {
                if (!byUrl.has(url)) byUrl.set(url, { url, origins: [], active: effective.has(url) });
                const row = byUrl.get(url);
                if (!row.origins.some(o => o.file === file && o.name === c.name)) row.origins.push({ file, name: c.name, group: c.group || '' });
            }
        }
        const sources = [...byUrl.values()].map(row => {
            let reason = '';
            if (inputs.removed.has(row.url)) reason = '源已被排除：remove_source.txt';
            const pattern = [...inputs.removedContains].find(p => row.url.includes(p));
            if (pattern) reason = '源已被排除：remove_source_contains.txt → ' + pattern;
            if (!row.active && !reason) reason = '所属频道已被隐藏';
            let selectable = row.active;
            try { validateSource(row.url); } catch (e) { selectable = false; reason = e.message; }
            return { ...row, id: crypto.createHash('sha256').update(row.url).digest('hex').slice(0, 24), selectable, reason };
        });
        return { sources, error: '' };
    } catch (_) {
        return { sources: [], error: '暂时无法检查：节目文件缺失或读取失败' };
    }
}

function radioLinkState(station, snapshot) {
    if (station.sourceType !== 'linked') return { status: 'manual', message: '手动填写', origins: [] };
    if (snapshot.error) return { status: 'unknown', message: snapshot.error, origins: [] };
    const row = snapshot.sources.find(s => s.url === station.url);
    if (!row) return { status: 'missing', message: '源已从有效节目列表移除，请重新选择', origins: [] };
    return { status: row.selectable ? 'ok' : 'excluded', message: row.selectable ? '关联正常' : row.reason, origins: row.origins };
}

function createRadioCatalog({ adminDir, readJson, writeJson, screenDir }) {
    const path = require('path');
    const file = path.join(adminDir, 'radio', 'stations.json');
    const read = () => readJson(file, { stations: [] });
    const write = d => writeJson(file, d);
    const snapshot = () => radioSourceSnapshot(screenDir);
    function describe(s, snap) { return { ...s, sourceType: s.sourceType || 'manual', linkState: radioLinkState(s, snap) }; }
    function list() { const snap = snapshot(); return read().stations.map(s => describe(s, snap)); }
    function stationOf(id) {
        const s = read().stations.find(s => s.id === String(id));
        return s ? describe(s, s.sourceType === 'linked' ? snapshot() : {}) : null;
    }
    function normalizeStation(raw, prev) {
        const b = raw || {};
        const name = String(b.name || '').trim().slice(0, 80);
        if (!name) throw new Error('电台名称不能为空');
        const sourceType = b.sourceType || (prev && prev.sourceType) || 'manual';
        if (!['manual', 'linked'].includes(sourceType)) throw new Error('添加方式无效');
        const checkedUrl = validateSource(b.url);
        const url = sourceType === 'linked' ? String(b.url).trim() : checkedUrl;
        if (sourceType === 'linked' && !(prev && prev.sourceType === 'linked' && prev.url === url)) {
            const state = radioLinkState({ sourceType, url }, snapshot());
            if (state.status !== 'ok') throw new Error(state.message);
        }
        const id = prev ? prev.id : crypto.randomBytes(12).toString('hex');
        const grants = Array.isArray(b.grants) ? [...new Set(b.grants.map(v => String(v)).filter(Boolean))] : [];
        return { id, name, url, sourceType, aliases: String(b.aliases || '').trim().slice(0, 200),
            enabled: b.enabled !== false, grants };
    }
    // 电台字幕是全局开关（默认关）：所有台共用，不做单台配置。
    // subtitleDebounce：伪流式临时行只提交相邻两次 tick 的公共前缀（不闪不跳，每字晚约 1 个 tick）。
    function settings() { const d = read(); return { subtitle: d.subtitle === true, subtitleDebounce: d.subtitleDebounce === true }; }
    function setSubtitle(on, debounce) {
        const d = read(); d.subtitle = on === true;
        if (debounce !== undefined) d.subtitleDebounce = debounce === true;
        write(d); return settings();
    }
    return { file, read, write, list, snapshot, stationOf, normalizeStation, settings, setSubtitle };
}

function attachRadio(app, opts) {
    const { requireAdmin, readJson, writeJson, jsonOk, jsonFail, log = () => {} } = opts;
    const catalog = createRadioCatalog({ adminDir: opts.adminDir, readJson, writeJson, screenDir: opts.screenDir });
    // 启动时读一次；后台改开关时同步更新（避免每个 pending 请求都读磁盘）。
    let subtitleOn = catalog.settings().subtitle;
    let subtitleDebounceOn = catalog.settings().subtitleDebounce;
    const service = createRadioStreamService({
        log,
        stationOf: id => (opts.stationOf || catalog.stationOf)(id),
        subtitleEnabled: () => subtitleOn,
        subtitleDebounce: () => subtitleDebounceOn,
        subtitleSttUrl: opts.subtitleSttUrl,
    });
    const traces = new Map();
    const traceFile = path.join(opts.adminDir, 'radio', 'preview-diagnostics.jsonl');
    function recordTrace(id, side, event, fields = {}) {
        const trace = traces.get(id);
        if (!trace || trace.events.length >= 240) return;
        const row = { traceId: id, at: new Date().toISOString(), side, event, ...fields };
        trace.events.push(row);
        try {
            fs.mkdirSync(path.dirname(traceFile), { recursive: true });
            if (fs.existsSync(traceFile) && fs.statSync(traceFile).size > 2 * 1024 * 1024) {
                const backup = traceFile + '.1';
                if (fs.existsSync(backup)) fs.unlinkSync(backup);
                fs.renameSync(traceFile, backup);
            }
            fs.appendFileSync(traceFile, JSON.stringify(row) + '\n', { mode: 0o600 });
        } catch (e) { log('[radio-diag] write failed ' + e.code); }
    }
    function previewStream(req, res, streamService, sourceId) {
        const traceId = String(req.query.trace || '');
        const start = performance.now();
        const requestId = crypto.randomBytes(6).toString('hex');
        const requestKind = req.query.probe === 'clip' ? 'finite_clip' : req.query.probe === '1' ? 'receive_probe' : 'player';
        const note = (event, fields = {}) => recordTrace(traceId, 'server', event, { requestId, requestKind, elapsedMs: Math.round(performance.now() - start), ...fields });
        note('request_received', { sourceId });
        let bytes = 0, backpressure = 0, first = true, last = 0;
        const write = res.write;
        res.write = function (chunk, ...args) {
            const ok = write.call(this, chunk, ...args);
            bytes += Buffer.byteLength(chunk); if (!ok) backpressure++;
            const elapsed = performance.now() - start;
            if (first || elapsed - last >= 5000) { note(first ? 'first_write' : 'send_progress', { bytes, backpressure }); first = false; last = elapsed; }
            return ok;
        };
        res.on('close', () => note('response_closed', { bytes, backpressure }));
        try {
            const stream = streamService.open('admin-preview', 'f'.repeat(24), sourceId);
            note('source_resolved', { reused: stream.reused });
            res.setHeader('Content-Type', 'audio/mpeg');
            res.setHeader('Cache-Control', 'no-store, no-transform');
            res.setHeader('X-Accel-Buffering', 'no');
            stream.subscribe(res, note);
        } catch (e) { note('request_failed', { message: String(e.message).slice(0, 200) }); if (!res.headersSent) res.status(400).end(); else res.end(); }
    }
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
            st.subscribe(res, null, true);              // oled-12.16：设备匀速整形消费 7 秒 HLS 突发
        } catch (e) { if (!res.headersSent) res.status(400).end(); else res.end(); }
    });
    // 后台电台目录 CRUD。试听走 /api/device/esp/radio/stream 需 job，管理员试听另给预览端点。
    const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { jsonFail(res, e.message); } };
    if (requireAdmin) {
        app.get('/api/admin/radio/stations', requireAdmin, (req, res) => jsonOk(res, { stations: catalog.list() }));
        const candidateService = createRadioStreamService({ log, stationOf: id => {
            const row = catalog.snapshot().sources.find(s => s.selectable && crypto.createHash('sha256').update(s.url).digest('hex').slice(0, 24) === id);
            return row ? { url: row.url } : null;
        } });
        app.post('/api/admin/radio/diagnostics', requireAdmin, wrap((req, res) => {
            const id = crypto.randomBytes(12).toString('hex');
            while (traces.size >= 100) traces.delete(traces.keys().next().value);
            traces.set(id, { events: [] });
            recordTrace(id, 'server', 'trace_created');
            jsonOk(res, { traceId: id });
        }));
        app.post('/api/admin/radio/diagnostics/:id', requireAdmin, wrap((req, res) => {
            const id = String(req.params.id);
            if (!traces.has(id)) throw new Error('试听编号已过期');
            for (const item of (Array.isArray(req.body?.events) ? req.body.events : []).slice(0, 20)) {
                const fields = {};
                for (const key of ['elapsedMs', 'currentTime', 'readyState', 'networkState', 'paused', 'muted', 'volume', 'buffered', 'message']) {
                    if (['number', 'boolean'].includes(typeof item[key])) fields[key] = item[key];
                    else if (typeof item[key] === 'string') fields[key] = item[key].slice(0, 500);
                }
                recordTrace(id, 'client', String(item.event || '').slice(0, 50), fields);
            }
            jsonOk(res, null);
        }));
        app.get('/api/admin/radio/diagnostics/:id', requireAdmin, wrap((req, res) => {
            const trace = traces.get(String(req.params.id));
            if (!trace) throw new Error('试听编号已过期，持久日志仍保留');
            jsonOk(res, trace);
        }));
        app.get('/api/admin/radio/source-preview', requireAdmin, (req, res) => {
            previewStream(req, res, candidateService, String(req.query.id || ''));
        });
        app.get('/api/admin/radio/sources', requireAdmin, wrap((req, res) => {
            const snap = catalog.snapshot();
            if (snap.error) throw new Error(snap.error);
            jsonOk(res, snap);
        }));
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
            if (st.sourceType === 'linked' && d.stations.some(s => s.id !== st.id && s.sourceType === 'linked' && s.url === st.url)) throw new Error('这条源已关联，请编辑已有电台');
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
        // 后台试听弹窗的实时字幕：复用试听会话的伪流式字幕页（不经过设备轮询），
        // 轮询时顺带 ensureSubtitleTap()，所以开启字幕后试听也能直接看到识别效果。
        app.get('/api/admin/radio/preview-subtitle', requireAdmin, (req, res) => {
            const id = String(req.query.station || '');
            const page = subtitleOn ? service.subtitleFor(id) : null;
            jsonOk(res, {
                enabled: subtitleOn, debounce: subtitleDebounceOn,
                text: page && page.text ? page.text : '', seq: page ? page.seq : 0,
            });
        });
        // 全局字幕开关：开启后设备轮询 /music/pending?sub=1 才会触发旁路识别。
        app.get('/api/admin/radio/settings', requireAdmin, (req, res) => jsonOk(res, { subtitle: subtitleOn, subtitleDebounce: subtitleDebounceOn }));
        app.post('/api/admin/radio/settings', requireAdmin, wrap((req, res) => {
            const body = req.body || {};
            const hasDebounce = Object.prototype.hasOwnProperty.call(body, 'subtitleDebounce');
            const nextSubtitle = body.subtitle === undefined ? subtitleOn : body.subtitle === true;
            const nextDebounce = hasDebounce ? body.subtitleDebounce === true : subtitleDebounceOn;
            catalog.setSubtitle(nextSubtitle, hasDebounce ? nextDebounce : undefined);
            subtitleOn = nextSubtitle;
            subtitleDebounceOn = nextDebounce;
            if (!subtitleOn) service.stopSubtitles();
            jsonOk(res, { subtitle: subtitleOn, subtitleDebounce: subtitleDebounceOn });
        }));
    }
    return { service, catalog, subtitleEnabled: () => subtitleOn, subtitleDebounce: () => subtitleDebounceOn };
}

module.exports = { createRadioStreamService, createRadioCatalog, attachRadio, validateSource, isPublicHostname, safeRedirect };
