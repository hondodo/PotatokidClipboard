'use strict';
// 曲库歌词池：全量 LRC 入库 + 自动匹配 + 手动绑定 + 播放时按位置分页。
// 一个曲目最多绑定一份歌词；一份歌词只绑定一个曲目。
// 未匹配的歌词留在池里，后续曲库新增/改名歌曲时自动重试，也可在后台手动绑定。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
    decodeLrc, parseLrc, splitLrcFilename, matchLyricsToTracks, createLyricPager,
} = require('./music_lrc');

const INDEX_FILE = 'lyrics-index.json';
const LYRICS_DIR = 'lyrics';

function createLyricPool({ root, readTracks }) {
    const dir = path.join(root, LYRICS_DIR);
    const indexFile = path.join(root, INDEX_FILE);
    fs.mkdirSync(dir, { recursive: true });
    const pager = createLyricPager();
    const cache = new Map();

    function readIndex() {
        try { return JSON.parse(fs.readFileSync(indexFile, 'utf8')); }
        catch (_) { return { items: [] }; }
    }
    function saveIndex(d) {
        const tmp = indexFile + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(d));
        fs.renameSync(tmp, indexFile);
    }
    function filePath(id) { return path.join(dir, id + '.lrc'); }
    function loadLines(item) {
        const cached = cache.get(item.id);
        if (cached) return cached.lines;
        try {
            const lines = parseLrc(decodeLrc(fs.readFileSync(filePath(item.id))));
            cache.set(item.id, { lines });
            return lines;
        } catch (_) { return []; }
    }
    function boundMap(d) {
        const m = new Map();
        for (const it of d.items || []) if (it.trackId) m.set(it.trackId, it.id);
        return m;
    }
    function summary(d) {
        const items = (d || readIndex()).items || [];
        return { items, total: items.length, bound: items.filter(it => it.trackId).length, unbound: items.filter(it => !it.trackId).length };
    }
    function hasLyric(trackId) { return boundMap(readIndex()).has(String(trackId || '')); }
    function page(trackId, posMs) {
        const id = String(trackId || '');
        const item = (readIndex().items || []).find(it => it.trackId === id);
        if (!item) { pager.clear(id); return null; }
        return pager.page(id, posMs, loadLines(item));
    }

    // 对池里未绑定的歌词重跑自动匹配（曲库上传/改名/点「重新匹配」时调用）。
    function autoMatch() {
        const d = readIndex(), tracks = readTracks() || [];
        const bound = boundMap(d);
        const candidates = (d.items || []).filter(it => !it.trackId);
        const result = matchLyricsToTracks(candidates, tracks);
        let count = 0;
        for (const m of result.matched) {
            if (bound.has(m.trackId)) continue;   // 已有歌词占用，保留人工选择，不抢占
            const item = d.items.find(it => it.id === m.id);
            if (!item) continue;
            item.trackId = m.trackId;
            item.match = m.level;
            bound.set(m.trackId, item.id);
            pager.clear(m.trackId);
            count++;
        }
        if (count) saveIndex(d);
        return count;
    }

    // 批量导入 LRC：按「文件名 + UTF-8 正文」哈希去重，统一转成 UTF-8 存储。
    function importFiles(files) {
        const d = readIndex();
        const byId = new Map((d.items || []).map(it => [it.id, it]));
        let added = 0, updated = 0, skipped = 0, invalid = 0;
        for (const f of files || []) {
            const filename = path.basename(String(f.filename || '未命名.lrc')).slice(0, 200);
            if (!/\.lrc$/i.test(filename)) { skipped++; continue; }
            const utf8 = decodeLrc(f.buffer);
            const lines = parseLrc(utf8);
            if (!lines.length) { invalid++; continue; }
            const id = crypto.createHash('sha1').update(filename + '\u0000' + utf8).digest('hex').slice(0, 16);
            const { artist, title } = splitLrcFilename(filename);
            const prev = byId.get(id);
            const item = {
                id, filename, artist, title, lines: lines.length,
                trackId: prev ? prev.trackId : null,
                match: prev ? prev.match : null,
                importedAt: prev ? prev.importedAt : Date.now(),
            };
            fs.writeFileSync(filePath(id), utf8, 'utf8');
            cache.delete(id);
            if (prev) Object.assign(prev, item);
            else { d.items.push(item); byId.set(id, item); }
            if (prev) updated++; else added++;
        }
        saveIndex(d);
        const autoMatched = autoMatch();
        return { added, updated, skipped, invalid, autoMatched, ...summary(readIndex()) };
    }

    // 手动绑定 / 解绑（trackId 为空表示解绑）；一对一，覆盖时旧歌词回到未匹配池。
    function bind(id, trackId) {
        const d = readIndex(), item = (d.items || []).find(it => it.id === id);
        if (!item) throw new Error('歌词不存在');
        const target = trackId ? String(trackId) : null;
        if (target && !(readTracks() || []).some(t => t.id === target)) throw new Error('歌曲不存在');
        if (target) {
            const old = d.items.find(it => it.trackId === target && it.id !== id);
            if (old) { old.trackId = null; old.match = null; pager.clear(target); }
        }
        if (item.trackId) pager.clear(item.trackId);
        item.trackId = target;
        item.match = target ? 'manual' : null;
        saveIndex(d);
        return item;
    }
    function unbindTrack(trackId) {
        const d = readIndex();
        let changed = false;
        for (const it of d.items || []) if (it.trackId === trackId) {
            it.trackId = null; it.match = null; changed = true;
        }
        if (changed) saveIndex(d);
        pager.clear(trackId);
        return changed;
    }
    function remove(id) {
        const d = readIndex(), before = (d.items || []).length;
        const item = d.items.find(it => it.id === id);
        if (!item) return false;
        if (item.trackId) pager.clear(item.trackId);
        d.items = d.items.filter(it => it.id !== id);
        saveIndex(d);
        cache.delete(id);
        try { fs.unlinkSync(filePath(id)); } catch (_) {}
        return d.items.length < before;
    }
    function text(id) {
        const d = readIndex(), item = d.items.find(it => it.id === id);
        if (!item) return null;
        return { filename: item.filename, text: decodeLrc(fs.readFileSync(filePath(id))) };
    }
    return { summary, hasLyric, page, autoMatch, importFiles, bind, unbindTrack, remove, text };
}

module.exports = { createLyricPool, INDEX_FILE, LYRICS_DIR };
