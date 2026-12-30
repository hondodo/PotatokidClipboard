'use strict';
// 音乐歌词（LRC）：曲库全量歌词池的解码、解析、匹配与按播放位置分页。
// 与电台字幕共用 /music/pending 的 sub|<job>|<seq>|<text> 搭车协议和 OLED 4 行页；
// 音乐不跑 ASR，位置来自固件上报的 mpos（已写入 I2S 的播放毫秒数）。
// 歌词池按「文件 ≠ 曲目」设计：一批 LRC 先全量入库，自动匹配当前曲库，
// 未命中的留在池里等后续新歌自动匹配或后台手动绑定。
const { wrapLines, PAGE_FRESH_MS, KEEPALIVE_MS } = require('./radio_subtitle');

const LEAD_MS = 400;          // 固件 1.2s 轮询，歌词略提前于声音，抵消平均轮询滞后
const MAX_LINES = 4;          // 固件 drawTextPage 只画 4 行
const MAX_BYTES = 150;        // 给 sub| 行 + 命令 + head| 留足 500 字节预算
const MAX_LRC_LINES = 4000;   // 异常文件兜底

// 解码 LRC 字节为 UTF-8 文本：
// 实测收集的一批歌词里 UTF-8 约 98%，其余为 UTF-16LE/BE（含无 BOM）和 GBK。
// Node 20+ 内置完整 ICU，TextDecoder('gbk') 可直接用，不引入额外依赖。
function decodeLrc(buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''));
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
        return new TextDecoder('utf-8').decode(b.subarray(3)).replace(/\r\n?/g, '\n');
    }
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
        return new TextDecoder('utf-16le').decode(b.subarray(2)).replace(/\r\n?/g, '\n');
    }
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(b.subarray(2)).replace(/\r\n?/g, '\n');
    }
    // 无 BOM 的 UTF-16：ASCII 时间标签 [00:xx.xx] 里每两个字节就有一个 0x00。
    if (b.length >= 8 && b.length % 2 === 0) {
        let zeros = 0;
        for (let i = 0; i < Math.min(b.length, 512); i++) if (b[i] === 0) zeros++;
        if (zeros > Math.min(b.length, 512) * 0.2) {
            const enc = b[0] === 0 && b[1] !== 0 ? 'utf-16be' : 'utf-16le';
            return new TextDecoder(enc).decode(b).replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
        }
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b).replace(/\r\n?/g, '\n'); }
    catch (_) {
        try { return new TextDecoder('gbk').decode(b).replace(/\r\n?/g, '\n'); }
        catch (_2) { return new TextDecoder('utf-8').decode(b).replace(/\r\n?/g, '\n'); }
    }
}

// 解析 LRC 文本为按时间升序的 [{ ms, text }]；支持一行多个时间标签、两位/三位小数。
// [ti:] / [ar:] / [al:] / [by:] / [offset:] 等元信息行没有时间戳，自然被忽略。
function parseLrc(text) {
    const out = [];
    const lines = String(text || '').split('\n');
    const re = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    for (let li = 0; li < lines.length && out.length < MAX_LRC_LINES; li++) {
        const line = lines[li].trim();
        if (!line || line[0] !== '[') continue;
        re.lastIndex = 0;
        const times = [];
        let m;
        while ((m = re.exec(line))) {
            const frac = m[3] ? Number(m[3].padEnd(3, '0')) : 0;
            times.push(Number(m[1]) * 60000 + Number(m[2]) * 1000 + frac);
        }
        if (!times.length) continue;
        const lyric = line.replace(re, '').trim().replace(/[|\r\n]/g, ' ');
        if (!lyric) continue;
        for (const ms of times) out.push({ ms, text: lyric });
    }
    out.sort((a, b) => a.ms - b.ms || a.text.localeCompare(b.text));
    // 同一毫秒有多行时只保留第一条（通常是封面/标题行，或重复标签）。
    return out.filter((row, i) => i === 0 || row.ms !== out[i - 1].ms);
}

// 文件名 -> { artist, title }。绝大多数是「歌手 - 歌名.lrc」，也有仅歌名或 _ 分隔。
function splitLrcFilename(filename) {
    const base = String(filename || '').replace(/\.lrc$/i, '').trim();
    const parts = base.split(/\s+[-–—_]\s+/);
    if (parts.length >= 2) return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
    return { artist: '', title: base };
}

// 归一化歌名/歌手：全角半角统一、小写、去标点与空格；「(Live)」「(1)」等版本后缀保留以区分不同版本。
function normKey(s) {
    return String(s || '').normalize('NFKC').toLowerCase()
        .replace(/[\s_\-–—·•.,，。!！?？:：;；()（）\[\]【】{}\'"“”‘’`~^&*+/\\|]+/g, ' ')
        .replace(/\s+/g, ' ').trim();
}
// 次级归一化：再去掉括号及其中内容（如「4円 (ヨエン)」->「4円」、「她说 (Live)」->「她说」），
// 用于容忍歌手注音/版本后缀差异；仅当精确匹配无结果时启用。
function looseKey(s) {
    return normKey(String(s || '').replace(/[（(][^）)]*[）)]/g, ' '));
}

// 把歌词池条目匹配到曲库：
// 1) 归一化 歌手+歌名精确；2) 去括号后 歌手+歌名；3) 歌名全局唯一命中；
// 4) 歌名命中多首 / 只命中歌手 -> 交给后台手动绑定，绝不自动猜。
function matchLyricsToTracks(items, tracks) {
    const exact = new Map(), loose = new Map(), byTitle = new Map();
    for (const t of tracks || []) {
        const a = normKey(t.artist), n = normKey(t.name);
        if (a && n) exact.set(a + '\u0000' + n, t.id);
        const la = looseKey(t.artist), ln = looseKey(t.name);
        if (la && ln && !loose.has(la + '\u0000' + ln)) loose.set(la + '\u0000' + ln, t.id);
        if (n) {
            if (!byTitle.has(n)) byTitle.set(n, []);
            byTitle.get(n).push(t.id);
        }
    }
    const matched = [], ambiguous = [], unmatched = [];
    for (const item of items || []) {
        const a = normKey(item.artist), n = normKey(item.title);
        let trackId = (a && n) ? exact.get(a + '\u0000' + n) : null;
        let level = 'exact';
        if (!trackId) {
            const la = looseKey(item.artist), ln = looseKey(item.title);
            trackId = (la && ln) ? loose.get(la + '\u0000' + ln) : null;
            level = 'loose';
        }
        if (!trackId && n) {
            const cands = byTitle.get(looseKey(item.title)) || byTitle.get(n) || [];
            if (cands.length === 1) { trackId = cands[0]; level = 'title'; }
            else if (cands.length > 1) { ambiguous.push({ id: item.id, filename: item.filename, candidates: cands }); continue; }
        }
        if (trackId) matched.push({ id: item.id, trackId, level });
        else unmatched.push({ id: item.id, filename: item.filename });
    }
    return { matched, ambiguous, unmatched };
}

// 按播放位置取一页歌词：当前行居中，上下各补一行上下文，按固件 122px 规则折行，最多 4 行。
// 返回 { index, text, key }，text 的换行用 \n（下发时由调用方换成 ~）。
function pageAt(lines, posMs, { leadMs = LEAD_MS, maxLines = MAX_LINES, maxBytes = MAX_BYTES } = {}) {
    if (!Array.isArray(lines) || !lines.length) return null;
    const at = (Number(posMs) || 0) + leadMs;
    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].ms <= at) idx = i;
        else break;
    }
    if (idx < 0) return null;   // 前奏还没到第一句，不显示歌词
    const cur = wrapLines(lines[idx].text);
    const prev = idx > 0 ? wrapLines(lines[idx - 1].text) : [];
    const next = idx + 1 < lines.length ? wrapLines(lines[idx + 1].text) : [];
    const picked = [];
    // 当前行优先，至少留 1 行；有余量再补上一行末尾、下一行开头。
    const prevTake = prev.slice(-1);
    const nextTake = next.slice(0, 1);
    for (const l of prevTake) if (picked.length < maxLines) picked.push(l);
    for (const l of cur) if (picked.length < maxLines) picked.push(l);
    for (const l of nextTake) if (picked.length < maxLines) picked.push(l);
    let text = picked.join('\n');
    // 字节超预算时先丢下一行，再丢上一行，最后截断当前行。
    while (Buffer.byteLength(text) > maxBytes && picked.length > 1) {
        if (picked[picked.length - 1] === nextTake[nextTake.length - 1] && picked.length > prevTake.length + cur.length) picked.pop();
        else if (prevTake.length && picked[0] === prevTake[0]) picked.shift();
        else picked.pop();
        text = picked.join('\n');
    }
    if (Buffer.byteLength(text) > maxBytes) {
        let s = '', bytes = 0;
        for (const ch of text) {
            const n = Buffer.byteLength(ch);
            if (bytes + n > maxBytes) break;
            s += ch; bytes += n;
        }
        text = s;
    }
    return { index: idx, text, key: String(idx) + '\u0000' + text };
}

// 分页保活：固件只在 seq 变化时才刷新歌词页并把字幕页续到 15s 后。
// seq 必须**单调递增**：换句（key 变）时也要递增，绝不能重置为 1——
// 正常歌曲每 4~5s 换一句，若换句重置 seq=1，固件会认为 seq 没变而不刷新歌词、
// 也不续期，15s 超时跳回首页再被 seq=1 拉回来（真机实测「不同步 + 跳首页」根因）。
// 全局以秒级时间戳起底，跨曲目/解绑/服务重启都不会与固件已见过的 seq 碰撞。
let globalSeq = Math.floor(Date.now() / 1000) & 0x7fffffff;
function nextLyricSeq() {
    globalSeq = (globalSeq + 1) & 0x7fffffff;
    return globalSeq;
}
function createLyricPager({ now = () => Date.now(), keepAliveMs = KEEPALIVE_MS, freshMs = PAGE_FRESH_MS } = {}) {
    const state = new Map();
    function page(trackId, posMs, lines) {
        const hit = pageAt(lines, posMs);
        if (!hit) { state.delete(String(trackId)); return null; }
        const id = String(trackId);
        let s = state.get(id);
        if (!s || s.key !== hit.key || now() - s.at >= freshMs) {
            s = { key: hit.key, seq: nextLyricSeq(), at: now() };
        } else if (now() - s.at >= keepAliveMs) {
            s.seq = nextLyricSeq();
            s.at = now();
        }
        state.set(id, s);
        return { seq: s.seq, text: hit.text, index: hit.index };
    }
    function clear(trackId) { state.delete(String(trackId)); }
    return { page, clear };
}

module.exports = {
    decodeLrc, parseLrc, splitLrcFilename, normKey, looseKey, matchLyricsToTracks,
    pageAt, createLyricPager, LEAD_MS, MAX_LINES, MAX_BYTES,
};
