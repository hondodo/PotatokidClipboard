'use strict';
// ESP 回声消除（AEC）远程拨打测试。
// 与 ai_reply.js 的远程录音测试完全独立：不使用 STT / LLM / TTS，也不占用 remoteTests 队列。
// 链路：后台发起 → 服务端用 ffmpeg 从曲库/电台/上传音频截取 30~60s 16k/mono/16bit PCM WAV
//      → 心跳 config.callTest 下发 48 字符一次性 token
//      → 固件领取 calltest|<toneUrl>|<sec>|<aec>|<delayMs> 并播放测试音
//      → 喇叭实际播放 PCM 作参考，单麦采集后跑 esp_aec，回传 raw / aec 两条 WAV
//      → 后台并列试听 + RMS/抑制 dB 指标。
// 所有缓冲与任务都在内存 Map（重启即失效），音频文件落 datas/esp_call/，不触碰现有播放链路。
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { validateSource } = require('./radio');

const TOOL_ROOT = '/opt/pk-audio-tools';
const FFMPEG_BIN = process.env.PK_ES_FFMPEG
    || (fs.existsSync(path.join(TOOL_ROOT, 'bin/ffmpeg')) ? path.join(TOOL_ROOT, 'bin/ffmpeg') : 'ffmpeg');
const FFMPEG_ENV = fs.existsSync(path.join(TOOL_ROOT, 'lib'))
    ? { ...process.env, LD_LIBRARY_PATH: [path.join(TOOL_ROOT, 'lib'), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') }
    : process.env;
const CLAIM_TTL_MS = 90000;      // 设备领取窗口
const UPLOAD_TTL_MS = 300000;    // 领取后回传窗口（含 60s 录音+双轨上传）
const TONE_LIMIT_MS = 45000;     // 电台/上传源 ffmpeg 最长耗时
const HISTORY_MAX = 30;          // 后台保留最近 30 次测试结果（含双轨 WAV）
const ID = /^[a-f0-9]{24}$/;
const TOKEN = /^[a-f0-9]{48}$/;
const TRACK_MAX_BYTES = 8 * 1024 * 1024;  // 60s 16k mono 16bit = 1.92MB + 44 头

function runFfmpeg(args, timeoutMs = TONE_LIMIT_MS) {
    return new Promise((resolve, reject) => {
        const proc = spawn(FFMPEG_BIN, args, { env: FFMPEG_ENV });
        let stderr = '';
        proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
        const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch (_) {}
            reject(new Error('测试音准备超时（源站响应过慢或不可达）'));
        }, timeoutMs);
        proc.on('error', (err) => { clearTimeout(timer); reject(err); });
        proc.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else reject(new Error('测试音转换失败：' + stderr.trim().slice(-300)));
        });
    });
}

function wavStats(buf) {
    if (!buf || buf.length < 44 || buf.slice(0, 4).toString('ascii') !== 'RIFF'
        || buf.slice(8, 12).toString('ascii') !== 'WAVE') return null;
    let pos = 12, dataOff = -1, dataLen = 0, rate = 0, channels = 0, bits = 0;
    while (pos + 8 <= buf.length) {
        const tag = buf.slice(pos, pos + 4).toString('ascii');
        const len = buf.readUInt32LE(pos + 4);
        if (tag === 'fmt ' && pos + 16 + 8 <= buf.length) {
            channels = buf.readUInt16LE(pos + 10);
            rate = buf.readUInt32LE(pos + 12);
            bits = buf.readUInt16LE(pos + 22);
        } else if (tag === 'data') {
            dataOff = pos + 8;
            dataLen = Math.min(len, buf.length - dataOff);
            break;
        }
        pos += 8 + len + (len % 2);
    }
    if (dataOff < 0 || bits !== 16 || channels < 1) return null;
    const samples = Math.floor(dataLen / 2);
    let sum = 0, peak = 0;
    for (let i = 0; i < samples; i++) {
        const v = buf.readInt16LE(dataOff + i * 2);
        sum += v * v;
        const a = v < 0 ? -v : v;
        if (a > peak) peak = a;
    }
    const rms = samples ? Math.sqrt(sum / samples) : 0;
    const db = (v) => v > 0 ? Math.round(20 * Math.log10(v / 32768) * 10) / 10 : -96;
    return {
        sampleRate: rate, channels, bits, samples,
        durationMs: rate ? Math.round(samples * 1000 / (rate * channels)) : 0,
        rmsDbfs: db(rms), peakDbfs: db(peak),
        _rms: rms,
    };
}

function publicJob(job) {
    if (!job) return null;
    return {
        id: job.id, state: job.state, deviceId: job.deviceId,
        sourceType: job.sourceType, sourceLabel: job.sourceLabel, offsetSec: job.offsetSec,
        sec: job.sec, aec: job.aec, delayMs: job.delayMs,
        createdAt: job.createdAt, claimedAt: job.claimedAt || 0, finishedAt: job.finishedAt || 0,
        reason: job.reason || '',
        metrics: job.metrics || null,
        rawUrl: job.files.raw ? '/api/admin/esp/call-test/audio/' + job.id + '/raw' : '',
        aecUrl: job.files.aec ? '/api/admin/esp/call-test/audio/' + job.id + '/aec' : '',
        toneUrl: job.files.tone ? '/api/admin/esp/call-test/audio/' + job.id + '/tone' : '',
    };
}

function attachEspCall(app, opts) {
    const {
        adminDir, datasDir, requireAdmin, jsonOk, jsonFail, safeDeviceId,
        machineOf, radioCatalog, log = () => {}, onStart = () => {},
    } = opts;
    const root = path.join(datasDir, 'esp_call');
    const historyFile = path.join(root, 'history.json');
    const fsync = () => { try { fs.mkdirSync(root, { recursive: true }); } catch (_) {} };
    const jobs = new Map();   // deviceId -> job（每台主机只保留最新一次）
    let history = [];         // 后台历史记录（含已完成/失败/超时），重启后仍可查与试听

    function deleteAudioFiles(id) {
        for (const track of ['tone', 'upload', 'raw', 'aec']) {
            try { fs.unlinkSync(path.join(root, id + '_' + track + '.wav')); } catch (_) {}
            try { fs.unlinkSync(path.join(root, id + '_upload')); } catch (_) {}
        }
    }
    function loadHistory() {
        fsync();
        try {
            const arr = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
            history = Array.isArray(arr) ? arr : [];
        } catch (_) { history = []; }
    }
    function saveHistory() {
        fsync();
        while (history.length > HISTORY_MAX) {
            const old = history.pop();
            if (old && old.id && ID.test(String(old.id))) deleteAudioFiles(old.id);
        }
        try { fs.writeFileSync(historyFile, JSON.stringify(history, null, 2)); } catch (_) {}
    }
    function upsertHistory(job) {
        const rec = publicJob(job);
        const idx = history.findIndex((h) => h && h.id === rec.id);
        if (idx >= 0) history[idx] = rec;
        else history.unshift(rec);
        history.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        saveHistory();
    }
    loadHistory();

    function jobById(id) {
        if (!ID.test(String(id || ''))) return null;
        for (const j of jobs.values()) if (j.id === id) return j;
        return null;
    }
    function expire(job) {
        if (!job) return;
        const limit = job.state === 'queued' ? CLAIM_TTL_MS : UPLOAD_TTL_MS;
        if (job.state === 'queued' || job.state === 'claimed' || job.state === 'playing') {
            if (Date.now() >= job.createdAt + 10 * 60 * 1000 || Date.now() >= (job.claimedAt || job.createdAt) + limit) {
                job.state = 'expired';
                job.reason = '超时未完成';
                cleanupTone(job);
                upsertHistory(job);
            }
        }
    }
    function cleanupTone(job) {
        for (const key of ['tone', 'upload']) {
            if (job.files[key]) {
                try { fs.unlinkSync(job.files[key]); } catch (_) {}
                job.files[key] = '';
            }
        }
    }
    function removeJob(job) {
        for (const key of Object.keys(job.files)) {
            if (job.files[key]) { try { fs.unlinkSync(job.files[key]); } catch (_) {} }
        }
        if (jobs.get(job.deviceId) === job) jobs.delete(job.deviceId);
        history = history.filter((h) => h && h.id !== job.id);
        saveHistory();
    }
    function callTestFor(deviceId) {
        const job = jobs.get(deviceId);
        if (!job) return '';
        expire(job);
        return job.state === 'queued' && TOKEN.test(job.token) ? job.token : '';
    }

    // 后台音源下拉：直接读曲库索引与电台目录，不另存副本。
    app.get('/api/admin/esp/call-test/sources', requireAdmin, (req, res) => {
        let tracks = [];
        try {
            const lib = JSON.parse(fs.readFileSync(path.join(adminDir, 'music', 'library.json'), 'utf8'));
            tracks = (Array.isArray(lib.tracks) ? lib.tracks : [])
                .filter(t => t && ID.test(String(t.id || '')) && fs.existsSync(path.join(adminDir, 'music', t.id + '.mp3')))
                .map(t => ({ id: t.id, name: t.name || t.title || t.id }));
        } catch (_) {}
        let stations = [];
        try {
            stations = (radioCatalog && typeof radioCatalog.list === 'function' ? radioCatalog.list() : [])
                .filter(s => s && s.enabled !== false)
                .map(s => ({ id: s.id, name: s.name || s.id }));
        } catch (_) {}
        return jsonOk(res, { tracks, stations });
    });

    const uploadRaw = express.raw({ type: ['audio/wav', 'audio/x-wav', 'application/octet-stream'], limit: '12mb' });

    app.post('/api/admin/esp/call-test', requireAdmin, async (req, res) => {
        try {
            const body = req.body || {};
            if (body.confirmed !== true && body.confirmed !== 'true') return jsonFail(res, '请确认现场录音与播放授权');
            const device = safeDeviceId(String(body.deviceId || ''));
            const machine = machineOf(device);
            if (!machine || !/^esp/i.test(device) || (machine.role || (machine.espCfg || {}).role) === 'slave')
                return jsonFail(res, '请选择有效的 ESP 主机');
            const ver = /^oled-(\d+)\.(\d+)$/.exec(String(machine.appVersion || ''));
            if (!ver || Number(ver[1]) < 9 || (Number(ver[1]) === 9 && Number(ver[2]) < 88))
                return jsonFail(res, '请先等待设备升级至 oled-9.89 或更新版本');
            if (!machine.lastSeen || Date.now() - Number(machine.lastSeen) > 90000)
                return jsonFail(res, '设备近期未上报，请确认在线后再拨打');
            const sec = Number(body.sec) === 60 ? 60 : 30;
            const offsetSec = Math.max(0, Math.min(600, Number(body.offsetSec) || 0));
            const delayMs = Math.max(0, Math.min(600, Number(body.delayMs) === 0 ? 0 : (Number(body.delayMs) || 95)));
            const aec = body.aec !== false && body.aec !== 'false';
            const sourceType = ['music', 'radio', 'upload'].includes(body.sourceType) ? body.sourceType : 'music';
            const previous = jobs.get(device);
            if (previous && (previous.state === 'queued' || previous.state === 'claimed' || previous.state === 'playing'))
                return jsonFail(res, '该主机已有测试在进行，请等待结束或先取消');

            fsync();
            const id = crypto.randomBytes(12).toString('hex');
            const token = crypto.randomBytes(24).toString('hex');
            const tonePath = path.join(root, id + '_tone.wav');
            let inputArg = null, sourceLabel = '', uploadPath = '';
            if (sourceType === 'music') {
                const trackId = String(body.trackId || '');
                if (!ID.test(trackId)) return jsonFail(res, '请选择曲库中的音乐片段');
                const mp3 = path.join(adminDir, 'music', trackId + '.mp3');
                if (!fs.existsSync(mp3)) return jsonFail(res, '曲目音频不存在');
                inputArg = ['-ss', String(offsetSec), '-i', mp3];
                try {
                    const lib = JSON.parse(fs.readFileSync(path.join(adminDir, 'music', 'library.json'), 'utf8'));
                    const t = (lib.tracks || []).find(x => x && x.id === trackId);
                    sourceLabel = '曲库：' + (t && (t.name || t.title) ? (t.name || t.title) : trackId);
                } catch (_) { sourceLabel = '曲库：' + trackId; }
            } else if (sourceType === 'radio') {
                const stations = radioCatalog && typeof radioCatalog.list === 'function' ? radioCatalog.list() : [];
                const st = stations.find(s => s && s.id === String(body.stationId || ''));
                if (!st) return jsonFail(res, '请选择电台片段');
                let url = '';
                try { url = validateSource(String(body.sourceUrl || st.url || '')); }
                catch (e) { return jsonFail(res, e.message); }
                inputArg = ['-i', url];   // 直播流不支持 -ss 回溯，按接入时刻截取
                sourceLabel = '电台：' + (st.name || st.id);
            } else {
                const b64 = String(body.fileBase64 || '');
                if (!b64 || b64.length > 4.2 * 1024 * 1024)
                    return jsonFail(res, '请上传用于测试的音频文件（MP3/WAV/M4A 等，≤3MB）');
                const buf = Buffer.from(b64.replace(/^data:[^;]+;base64,/, ''), 'base64');
                if (buf.length < 1024) return jsonFail(res, '上传的音频文件过短');
                uploadPath = path.join(root, id + '_upload');
                fs.writeFileSync(uploadPath, buf);
                inputArg = ['-ss', String(offsetSec), '-i', uploadPath];
                sourceLabel = '上传：' + String(body.fileName || '音频').slice(0, 60);
            }
            // apad + -t 保证即使源片段 shorter 也补静音到固定 sec，便于麦克风/AEC 对齐比较。
            // 固件 ampStreamTask 的 WAV 解析器只读前 44 字节找 data 段：
            // 必须去掉 ffmpeg 默认写入的 LIST/INFO 元数据 chunk（否则头 184 字节 → bad wav，测试音不播）。
            await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y', ...inputArg,
                '-af', 'apad', '-t', String(sec),
                '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
                '-map_metadata', '-1', '-fflags', '+bitexact',
                '-f', 'wav', tonePath,
            ], TONE_LIMIT_MS);
            if (uploadPath) { try { fs.unlinkSync(uploadPath); } catch (_) {} uploadPath = ''; }
            if (!fs.existsSync(tonePath) || fs.statSync(tonePath).size < 44 + 16000 * 2)
                return jsonFail(res, '测试音生成失败，请换一个音源重试');

            const job = {
                id, token, deviceId: device, sourceType, sourceLabel, offsetSec, sec, aec, delayMs,
                state: 'queued', createdAt: Date.now(), claimedAt: 0, finishedAt: 0, reason: '',
                files: { tone: tonePath, upload: '', raw: '', aec: '' },
                metrics: {}, tracks: {},
            };
            jobs.set(device, job);
            upsertHistory(job);
            // oled-12.05：控制 WS 立刻唤醒设备领取测试任务；离线时仍靠心跳 config.callTest 补偿。
            try { onStart(device, { token, taskId: id }); } catch (_) {}
            log('[esp-call] queued device=' + device + ' id=' + id + ' sec=' + sec + ' aec=' + aec
                + ' delayMs=' + delayMs + ' source=' + sourceLabel);
            return jsonOk(res, publicJob(job), '已下发拨打请求，等待设备接听（最多 90 秒）');
        } catch (e) {
            return jsonFail(res, e.message || '发起测试失败');
        }
    });

    app.get('/api/admin/esp/call-test/status/:deviceId', requireAdmin, (req, res) => {
        const job = jobs.get(safeDeviceId(req.params.deviceId));
        if (job) expire(job);
        return jsonOk(res, publicJob(job));
    });

    // 后台历史记录（含已完成/失败/超时/取消，按时间倒序，重启后仍可查与并列试听）。
    app.get('/api/admin/esp/call-test/history', requireAdmin, (req, res) => {
        for (const job of jobs.values()) expire(job);
        return jsonOk(res, { items: history });
    });

    app.post('/api/admin/esp/call-test/cancel', requireAdmin, (req, res) => {
        const job = jobs.get(safeDeviceId(String((req.body || {}).deviceId || '')));
        if (!job) return jsonOk(res, { cancelled: false });
        const active = job.state === 'queued' || job.state === 'claimed' || job.state === 'playing';
        if (active) {
            job.state = 'cancelled';
            job.reason = '后台取消';
            cleanupTone(job);
        }
        if (active) upsertHistory(job);
        if (!active || (req.body || {}).clear === true) removeJob(job);
        return jsonOk(res, { cancelled: active });
    });

    app.delete('/api/admin/esp/call-test/:id', requireAdmin, (req, res) => {
        const job = jobById(req.params.id);
        if (!job) return jsonFail(res, '测试记录不存在');
        removeJob(job);
        return jsonOk(res, { removed: true });
    });

    // 设备领取：一次性消费 token；旧固件不认识 callTest 字段，完全不会请求本接口。
    app.get('/api/device/esp/call-test/claim', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.type('text/plain');
        const device = safeDeviceId(String(req.query.deviceId || ''));
        const token = String(req.query.token || '');
        const job = jobs.get(device);
        if (!job || job.state !== 'queued' || job.token !== token || !TOKEN.test(token)) return res.end('');
        expire(job);
        if (job.state !== 'queued' || !job.files.tone || !fs.existsSync(job.files.tone)) return res.end('');
        job.state = 'claimed';
        job.claimedAt = Date.now();
        upsertHistory(job);
        const tone = '/api/device/esp/call-test/tone/' + job.id + '.wav?token=' + token;
        log('[esp-call] claimed device=' + device + ' id=' + job.id + ' queueMs=' + (job.claimedAt - job.createdAt));
        return res.end('calltest|' + tone + '|' + job.sec + '|' + (job.aec ? 1 : 0) + '|' + job.delayMs);
    });

    // 测试音下载：支持 Range（固件 ampStreamTask 需要 Content-Length 与分块）。
    app.get('/api/device/esp/call-test/tone/:file', (req, res) => {
        const m = /^([a-f0-9]{24})\.wav$/.exec(String(req.params.file || ''));
        const job = m ? jobById(m[1]) : null;
        if (!job || job.token !== String(req.query.token || '') || !job.files.tone
            || !fs.existsSync(job.files.tone)) return res.status(404).end();
        res.setHeader('Cache-Control', 'no-store, no-transform');
        res.type('audio/wav');
        return res.sendFile(job.files.tone);
    });

    // 设备回传 raw / aec 两条 WAV。固件在 netTask 内非阻塞分片上传，不建新任务。
    app.post('/api/device/esp/call-test/upload', uploadRaw, (req, res) => {
        try {
            const device = safeDeviceId(String(req.query.deviceId || ''));
            const token = String(req.query.token || '');
            const track = String(req.query.track || '');
            const job = jobs.get(device);
            if (!job || job.token !== token || !TOKEN.test(token)
                || !['queued', 'claimed', 'playing'].includes(job.state)) return jsonFail(res, '测试任务无效或已结束', 403, 403);
            if (track !== 'raw' && track !== 'aec') return jsonFail(res, '未知的录音轨道');
            const buf = Buffer.isBuffer(req.body) ? req.body : null;
            if (!buf || buf.length < 44 || buf.length > TRACK_MAX_BYTES) return jsonFail(res, '录音数据为空或超限');
            const st = wavStats(buf);
            if (!st) return jsonFail(res, '不是合法的 16bit WAV 数据');
            const dest = path.join(root, job.id + '_' + track + '.wav');
            fs.writeFileSync(dest, buf);
            job.files[track] = dest;
            job.tracks[track] = st;
            job.state = 'playing';
            if (job.state === 'playing' && (!job.aec || job.files.aec)) {
                job.state = 'done';
                job.finishedAt = Date.now();
                cleanupTone(job);
                const r = job.tracks.raw;
                const a = job.tracks.aec;
                job.metrics = {
                    rawRmsDbfs: r ? r.rmsDbfs : null,
                    rawPeakDbfs: r ? r.peakDbfs : null,
                    aecRmsDbfs: a ? a.rmsDbfs : null,
                    aecPeakDbfs: a ? a.peakDbfs : null,
                    suppressionDb: (r && a && r._rms > 0 && a._rms > 0)
                        ? Math.round(20 * Math.log10(r._rms / a._rms) * 10) / 10 : null,
                    durationMs: r ? r.durationMs : 0,
                    aecEnabled: job.aec,
                    delayMs: job.delayMs,
                    aecMode: String(req.query.aecMode || ''),
                    aecMs: Number(req.query.aecMs) || 0,
                };
                if (r) delete r._rms;
                if (a) delete a._rms;
            }
            upsertHistory(job);
            log('[esp-call] upload device=' + device + ' id=' + job.id + ' track=' + track
                + ' bytes=' + buf.length + ' rms=' + st.rmsDbfs + 'dBFS state=' + job.state);
            return jsonOk(res, { accepted: true, state: job.state, metrics: job.metrics });
        } catch (e) {
            return jsonFail(res, e.message || '上传失败');
        }
    });

    // 设备端异常上报（内存不足、AEC 创建失败、采集超时等），后台立刻看到原因而不必干等。
    app.post('/api/device/esp/call-test/fail', (req, res) => {
        const job = jobs.get(safeDeviceId(String((req.body || {}).deviceId || '')));
        if (!job || job.token !== String((req.body || {}).token || '')) return jsonFail(res, '任务不匹配', 403, 403);
        if (job.state === 'queued' || job.state === 'claimed' || job.state === 'playing') {
            job.state = 'failed';
            job.finishedAt = Date.now();
            job.reason = String((req.body || {}).reason || '设备端异常').slice(0, 200);
            cleanupTone(job);
            upsertHistory(job);
            log('[esp-call] failed device=' + job.deviceId + ' id=' + job.id + ' reason=' + job.reason);
        }
        return jsonOk(res, { accepted: true });
    });

    // 后台试听/下载 raw、aec 与测试音。
    app.get('/api/admin/esp/call-test/audio/:id/:track', requireAdmin, (req, res) => {
        const job = jobById(req.params.id);
        const track = String(req.params.track || '');
        if (!job || !['raw', 'aec', 'tone'].includes(track) || !job.files[track]
            || !fs.existsSync(job.files[track])) return res.status(404).end();
        res.setHeader('Cache-Control', 'no-store');
        res.type('audio/wav');
        return res.sendFile(job.files[track]);
    });

    return { callTestFor, jobs };
}

module.exports = { attachEspCall, wavStats, runFfmpeg, CLAIM_TTL_MS, UPLOAD_TTL_MS };
