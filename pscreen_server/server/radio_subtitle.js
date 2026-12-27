'use strict';
// 电台字幕旁路：把已经转码给设备的 MP3 再喂给第二个 ffmpeg 解成 16k PCM，
// 每 5 秒切一段调用备份机 SenseVoice；文本按小屏 4 行分页，供 /music/pending 搭车下发。
// 注意：这条链路只读音频，不参与设备播放，ASR 失败/超时只会丢字幕，不影响电台声音。
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');

const SAMPLE_RATE = 16000;
const SEGMENT_BYTES = SAMPLE_RATE * 2 * 5;   // 5s 单声道 s16le
const PAGE_FRESH_MS = 15000;                 // 超过 15s 的页不再下发，交给固件自动退回
const MAX_PAGES = 8;
const MAX_ACTIVE = 2;                        // 同时最多两个 STT 请求，超了直接丢段（直播不补旧课）
const LINE_PX = 116;                         // 固件按 122px 换行，这里留余量避免多出一行
const MAX_TEXT = 120;

function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }

// 去掉模型在纯音乐/噪声上常见的幻觉和零碎语气词；过滤后没有实义字符就返回空。
function sanitize(text) {
    let s = String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    s = s.replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, ' ').replace(/\s+/g, ' ').trim();
    s = s.replace(/^(?:嗯+|啊+|呃+|哦+)[，,。.！!？?\s]*/u, '').trim();
    s = s.replace(/\|/g, ' ').trim();
    if (!/[\u4e00-\u9fa5a-zA-Z0-9]/.test(s)) return '';
    if (s.length < 2) return '';
    if (/^(?:yeah|yep|thank you|thanks|okay|ok|oh|you|bye)[.!?]*$/i.test(s)) return '';
    // SenseVoice 是每 5 秒硬切一段识别的，段尾常被补一个句号/逗号，但下一段往往接着
    // 同一句往下说，屏上就成了「每页都挂一个句号」。收敛掉段尾的续句标点；
    // 问号/感叹号是实义，保留。
    s = s.replace(/[。．.，,、；;：:\s]+$/u, '');
    if (s.length < 2) return '';
    return s.slice(0, MAX_TEXT);
}

// 按固件 wqy12 的实际像素宽度（中文 12px、ASCII 6px）切成每页最多 4 行。
function paginate(text) {
    const lines = [];
    let line = '', width = 0;
    for (const ch of String(text || '')) {
        const w = /[\u0000-\u00ff]/.test(ch) ? 6 : 12;
        if (line && width + w > LINE_PX) { lines.push(line); line = ''; width = 0; }
        line += ch; width += w;
    }
    if (line) lines.push(line);
    const pages = [];
    for (let i = 0; i < lines.length; i += 4) pages.push(lines.slice(i, i + 4).join('\n'));
    return pages;
}

function buildWav(pcm, sampleRate = SAMPLE_RATE) {
    const head = Buffer.alloc(44);
    head.write('RIFF', 0);
    head.writeUInt32LE(36 + pcm.length, 4);
    head.write('WAVE', 8);
    head.write('fmt ', 12);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20);                 // PCM
    head.writeUInt16LE(1, 22);                 // mono
    head.writeUInt32LE(sampleRate, 24);
    head.writeUInt32LE(sampleRate * 2, 28);
    head.writeUInt16LE(2, 32);
    head.writeUInt16LE(16, 34);
    head.write('data', 36);
    head.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([head, pcm]);
}

// 分页队列：新文本按“阅读时长”排期（180ms/字，2.5~8s），设备轮询时只取已经到点的最新页。
// 多个设备轮询同一页不会互相抢；seq 让固件能忽略重复页。
function createPageQueue({ now = () => Date.now() } = {}) {
    let seq = 0, pages = [], lastAt = 0, lastText = '';
    function push(text) {
        const clean = sanitize(text);
        if (!clean || clean === lastText) return [];
        lastText = clean;
        const at = now();
        let cursor = Math.max(at, lastAt);
        const out = [];
        for (const page of paginate(clean)) {
            const dwellMs = clamp(page.replace(/\n/g, '').length * 180, 2500, 8000);
            const item = { seq: ++seq, text: page, dwellMs, at: cursor };
            pages.push(item); out.push(item); cursor += dwellMs;
        }
        lastAt = cursor;
        if (pages.length > MAX_PAGES) pages = pages.slice(-MAX_PAGES);
        return out;
    }
    function latest() {
        const t = now();
        for (let i = pages.length - 1; i >= 0; i--) {
            const p = pages[i];
            if (p.at <= t && t - p.at < PAGE_FRESH_MS) return { seq: p.seq, text: p.text, dwellMs: p.dwellMs };
        }
        return null;
    }
    function clear() { pages = []; lastText = ''; lastAt = 0; }
    return { push, latest, clear, get size() { return pages.length; } };
}

function postWav(url, wav, timeoutMs, cb) {
    let u;
    try { u = new URL(String(url || '')); } catch (_) { cb(new Error('字幕识别地址无效')); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav', 'Content-Length': wav.length },
        timeout: timeoutMs,
    }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', c => { if (body.length < 65536) body += c; });
        res.on('end', () => {
            if (res.statusCode !== 200) { cb(new Error('字幕识别 HTTP ' + res.statusCode)); return; }
            try {
                const out = JSON.parse(body);
                if (!out || out.ok === false) { cb(new Error('字幕识别失败')); return; }
                cb(null, out);
            } catch (e) { cb(new Error('字幕识别返回无法解析')); }
        });
    });
    req.on('timeout', () => req.destroy(new Error('字幕识别超时')));
    req.on('error', cb);
    req.end(wav);
}

// 每个电台会话一个 tap；tap 只在真正有人要字幕时启动，停止后清空 PCM 缓冲。
function createSubtitleEngine({
    ffmpegBin = 'ffmpeg', ffmpegEnv, sttUrl = () => '', enabled = () => true,
    spawnFn = spawn, log = () => {}, maxActive = MAX_ACTIVE,
} = {}) {
    let active = 0;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'mp3',
        '-probesize', '32768', '-analyzeduration', '0', '-i', 'pipe:0',
        '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1'];

    function transcribe(pcm, onText) {
        if (!enabled() || active >= maxActive) return;
        const url = String(sttUrl() || '').trim();
        if (!url) return;
        active++;
        postWav(url, buildWav(pcm), 15000, (err, out) => {
            active--;
            if (err) { log('[radio-sub] stt failed: ' + err.message); return; }
            const text = sanitize(out && out.text);
            if (text) onText(text);
        });
    }

    function createTap(onText) {
        let child = null, pcm = Buffer.alloc(0), stopping = false, lastFail = 0;
        function resetPcm() { pcm = Buffer.alloc(0); }
        function start() {
            if (child || !enabled()) return;
            if (Date.now() - lastFail < 3000) return;
            let c;
            try {
                c = spawnFn(ffmpegBin, args, { env: ffmpegEnv, stdio: ['pipe', 'pipe', 'pipe'] });
            } catch (e) { lastFail = Date.now(); log('[radio-sub] spawn failed: ' + e.message); return; }
            child = c; stopping = false; resetPcm();
            // 保留一小段 stderr：旁路 ffmpeg 异常退出时能直接看到原因，避免静默重试。
            let errTail = '';
            if (c.stderr) c.stderr.on('data', d => { errTail = (errTail + d).slice(-300); });
            log('[radio-sub] tap start pid=' + (c.pid || '?'));
            c.stdout.on('data', chunk => {
                pcm = pcm.length ? Buffer.concat([pcm, chunk]) : chunk;
                while (pcm.length >= SEGMENT_BYTES) {
                    const seg = pcm.subarray(0, SEGMENT_BYTES);
                    pcm = pcm.subarray(SEGMENT_BYTES);
                    transcribe(seg, onText);
                }
            });
            const done = () => {
                if (child !== c) return;
                child = null;
                resetPcm();
                if (!stopping) {
                    lastFail = Date.now();
                    log('[radio-sub] tap exit' + (c.exitCode != null ? ' code=' + c.exitCode : '') + (errTail.trim() ? ' stderr=' + errTail.trim() : ''));
                }
            };
            c.on('error', () => { lastFail = Date.now(); done(); });
            c.on('close', done);
        }
        function stop() {
            stopping = true;
            resetPcm();
            const c = child; child = null;
            if (c) { try { c.stdin.end(); } catch (_) {} try { c.kill('SIGTERM'); } catch (_) {} }
        }
        return {
            get running() { return !!child; },
            start,
            stop,
            feed(buf) {
                if (!enabled()) { stop(); return; }
                if (!child) start();
                if (!child || !child.stdin) return;
                // ffmpeg 解码远快于实时；真积压到 512KB 说明进程异常，丢弃这段避免内存上涨。
                if (child.stdin.writableLength > 512 * 1024) return;
                try { child.stdin.write(buf); } catch (_) { lastFail = Date.now(); stop(); }
            },
        };
    }
    return { createTap };
}

module.exports = { sanitize, paginate, buildWav, createPageQueue, createSubtitleEngine, postWav, SEGMENT_BYTES, PAGE_FRESH_MS };
