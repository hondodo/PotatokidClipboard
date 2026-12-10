// KWS 训练样本库（粤语关键词识别）。
//
// 与 ESP 留言录音通道（datas/admin/esp_audio，只留最近 20 条、转发成功后删本地）
// 完全隔离：本模块专供采训练数据，样本永久保留，直到人工删除。
//
// 数据落 <adminDir>/kws_dataset/：
// - manifest.json：{ "<文件名>": { label, speaker, dist, env, size, ts } }
// - wav/<文件名>.wav
//
// 文件名约定（capture.py 产出）：<label>_<speaker>_<dist>_<env>_<NN>.wav
//   label ∈ KWS_LABELS；其余字段允许缺省，label 必须是第一段。
//
// 导出 zip 按 Edge Impulse 约定「顶层文件夹名 = 标签」分层：
//   wake/xxx.wav  c1/yyy.wav  noise/zzz.wav ...
// 用户下载后直接在 EI 的 Data acquisition 里上传整个 zip，标签自动归类。
//
// 依赖：只用 Node 内置模块（手写 STORE 模式 zip），不改 package.json。

'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const definds = require('./definds');

// 与 wav_capture/capture.py 的 LABELS 保持一致；key 即 EI 里的 label。
const KWS_LABELS = {
    wake: '唤醒词（土豆同学）',
    c1: '录留言',
    c2: '播留言',
    c3: '开灯',
    c4: '关灯',
    c5: '播音乐',
    c6: '停住',
    noise: '环境噪声',
    unknown: '其它粤语词',
};
const KWS_LABEL_ORDER = Object.keys(KWS_LABELS);

const KWS_MAX_FILE_BYTES = 2 * 1024 * 1024;   // 单条 1 秒 16k/16bit ≈ 32KB，2MB 足够兜底
const KWS_MAX_BATCH = 300;                    // 一次最多传 300 个文件
const KWS_MAX_TOTAL = 10000;                  // 总量上限，防御性
const KWS_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}\.wav$/i;
// 采集词表：全局一份，admin 可编辑，随设备配置下发；固件按 id 翻页。
const KWS_WORD_ID_RE = /^[a-z0-9_]{1,24}$/;
const KWS_WORD_MAX = 32;
const KWS_WORD_NAME_MAX = 24;
const DEFAULT_WORDS = () => KWS_LABEL_ORDER.map((id) => ({ id, name: KWS_LABELS[id] }));

function safeName(name) {
    const n = String(name || '').replace(/\\/g, '/').split('/').pop().trim();
    return KWS_NAME_RE.test(n) ? n : '';
}

// 当前有效词表：优先读 kwsWords.json，坏文件/空表回落默认 9 词。
// 每个 attach 实例注入 adminDir 后初始化一次；未初始化时用默认，保证模块级函数可用。
let WORDS_STATE = { ver: 0, words: DEFAULT_WORDS() };
// 词动作归一函数由 admin.js 注入（复用按键动作白名单）；未注入时只保留空动作。
let WORD_ACTION_NORMALIZER = null;

function normalizeWords(raw) {
    const out = [];
    const seen = new Set();
    for (const item of (Array.isArray(raw) ? raw : [])) {
        const id = String((item && item.id) || '').trim().toLowerCase();
        if (!KWS_WORD_ID_RE.test(id) || seen.has(id)) continue;
        const name = String((item && item.name) || '').trim().slice(0, KWS_WORD_NAME_MAX) || id;
        seen.add(id);
        const word = { id, name };
        // 词 → 动作：识别命中后设备本地执行（系统/录音类）或回服务端执行（HA/场景/遥控）。
        const action = typeof WORD_ACTION_NORMALIZER === 'function'
            ? WORD_ACTION_NORMALIZER(item && item.action) : null;
        if (action) word.action = action;
        out.push(word);
        if (out.length >= KWS_WORD_MAX) break;
    }
    if (!out.length) return DEFAULT_WORDS();
    return out;
}

function labelOf(name, fallback) {
    const first = String(name || '').split('_')[0].toLowerCase();
    if (WORDS_STATE.words.some((w) => w.id === first) || KWS_LABELS[first]) return first;
    const fb = String(fallback || '').toLowerCase();
    if (WORDS_STATE.words.some((w) => w.id === fb) || KWS_LABELS[fb]) return fb;
    return '';
}

function parseMeta(name, label, size) {
    const parts = String(name).replace(/\.wav$/i, '').split('_');
    return {
        label,
        speaker: parts[1] || '',
        dist: parts[2] || '',
        env: parts[3] || '',
        size: Number(size) || 0,
        ts: Date.now(),
    };
}

function wavInfo(buf) {
    // 标准 44 字节 PCM WAV：校验 RIFF/WAVE + 采样率/声道/位宽，防误传 mp3 改名。
    if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    const sampleRate = buf.readUInt32LE(24);
    const channels = buf.readUInt16LE(22);
    const bits = buf.readUInt16LE(34);
    return { sampleRate, channels, bits };
}

function isPcm16k16bitMono(info) {
    return !!info && info.sampleRate === 16000 && info.channels === 1 && info.bits === 16;
}

// ---------------- 手写 STORE 模式 zip（无需第三方依赖） ----------------

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
        let c = i;
        for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function dosDateTime(d) {
    const time = ((d.getHours() & 0x1F) << 11) | ((d.getMinutes() & 0x3F) << 5) | ((d.getSeconds() / 2) & 0x1F);
    const date = (((d.getFullYear() - 1980) & 0x7F) << 9) | (((d.getMonth() + 1) & 0x0F) << 5) | (d.getDate() & 0x1F);
    return { time: time & 0xFFFF, date: date & 0xFFFF };
}

/** entries: [{ name: 'wake/xxx.wav', data: Buffer }] → Buffer(zip, STORE) */
function buildZip(entries) {
    const now = dosDateTime(new Date());
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const data = entry.data;
        const crc = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034B50, 0);
        local.writeUInt16LE(20, 4);          // version needed
        local.writeUInt16LE(0, 6);           // flags
        local.writeUInt16LE(0, 8);           // method: store
        local.writeUInt16LE(now.time, 10);
        local.writeUInt16LE(now.date, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        const localPart = Buffer.concat([local, nameBuf, data]);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014B50, 0);
        central.writeUInt16LE(20, 4);        // version made by
        central.writeUInt16LE(20, 6);        // version needed
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(0, 10);        // store
        central.writeUInt16LE(now.time, 12);
        central.writeUInt16LE(now.date, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);        // extra
        central.writeUInt16LE(0, 32);        // comment
        central.writeUInt16LE(0, 34);        // disk
        central.writeUInt16LE(0, 36);        // internal attrs
        central.writeUInt32LE(0, 38);        // external attrs
        central.writeUInt32LE(offset, 42);

        locals.push(localPart);
        centrals.push(Buffer.concat([central, nameBuf]));
        offset += localPart.length;
    }
    const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054B50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...locals, ...centrals, eocd]);
}

function attachKwsDataset(app, opts) {
    const {
        adminDir,
        requireAdmin,
        readJson,
        writeJson,
        jsonOk,
        jsonFail,
        // 设备侧采集上传用：校验 deviceId 是否已注册；不注入则不挂载设备上传接口。
        safeDeviceId,
        espMachineOrFail,
        // 词动作归一（admin.js 传 normalizeEspActionPart）：与按键动作同一套白名单，
        // 返回 null 表示「不执行」。
        normalizeWordAction,
        log = () => {},
    } = opts || {};
    if (!adminDir || !requireAdmin || !readJson || !writeJson || !jsonOk || !jsonFail) {
        throw new Error('attachKwsDataset 缺少必要依赖');
    }
    WORD_ACTION_NORMALIZER = typeof normalizeWordAction === 'function' ? normalizeWordAction : null;

    const datasetDir = path.join(adminDir, 'kws_dataset');
    const wavDir = path.join(datasetDir, 'wav');
    const manifestFile = path.join(datasetDir, 'manifest.json');
    const wordsFile = path.join(datasetDir, 'kwsWords.json');
    fs.mkdirSync(wavDir, { recursive: true });

    function readManifest() {
        const raw = readJson(manifestFile, null);
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    }
    function saveManifest(m) { writeJson(manifestFile, m); }
    function wavPath(name) { return path.join(wavDir, name); }

    // 词表：读文件 → 归一化 → 更新模块级缓存（labelOf / statsFrom 依赖它）。
    function readWords() {
        const raw = readJson(wordsFile, null);
        const words = normalizeWords(raw && raw.words);
        const ver = Number(raw && raw.ver) || 0;
        WORDS_STATE = { ver, words };
        return WORDS_STATE;
    }
    function saveWords(words) {
        const normalized = normalizeWords(words);
        const next = { ver: Date.now(), words: normalized };
        writeJson(wordsFile, next);
        WORDS_STATE = next;
        return next;
    }
    readWords(); // attach 时初始化一次

    // 上传：multipart 多文件，字段名 files；label 可作兜底（文件名无标签前缀时）
    const upload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: KWS_MAX_FILE_BYTES, files: KWS_MAX_BATCH },
    });

    /** 统计：总数 + 各标签计数 + 格式合规数（标签以当前词表为准） */
    function statsFrom(manifest) {
        const { words } = WORDS_STATE;
        const counts = {};
        const labels = {};
        const labelOrder = [];
        for (const w of words) { counts[w.id] = 0; labels[w.id] = w.name; labelOrder.push(w.id); }
        let nonstandard = 0;
        let totalSize = 0;
        for (const [name, meta] of Object.entries(manifest)) {
            const label = meta && (WORDS_STATE.words.some((w) => w.id === meta.label) || KWS_LABELS[meta.label])
                ? meta.label : labelOf(name, '');
            if (label) {
                if (counts[label] === undefined) { counts[label] = 0; labels[label] = KWS_LABELS[label] || label; labelOrder.push(label); }
                counts[label] += 1;
            }
            if (meta && meta.standard === false) nonstandard += 1;
            totalSize += (meta && meta.size) || 0;
        }
        return {
            total: Object.keys(manifest).length,
            counts,
            labels,
            labelOrder,
            nonstandard,
            totalSize,
            maxTotal: KWS_MAX_TOTAL,
            wordsVer: WORDS_STATE.ver,
        };
    }

    // ---------------- 采集词表接口 ----------------

    app.get('/api/admin/kws/words', requireAdmin, (req, res) => {
        try { return jsonOk(res, readWords()); }
        catch (error) { return jsonFail(res, `读取词表失败：${error.message}`); }
    });

    app.post('/api/admin/kws/words', requireAdmin, (req, res) => {
        try {
            const words = (req.body && req.body.words) || (Array.isArray(req.body) ? req.body : null);
            if (!Array.isArray(words) || !words.length) return jsonFail(res, '词表不能为空');
            const next = saveWords(words);
            log(`[kws] 词表已更新：${next.words.map((w) => w.id).join(',')} ver=${next.ver}`);
            return jsonOk(res, next, '词表已保存，设备下次心跳会同步');
        } catch (error) {
            return jsonFail(res, `保存词表失败：${error.message}`);
        }
    });

    app.get('/api/admin/kws/overview', requireAdmin, (req, res) => {
        try {
            return jsonOk(res, statsFrom(readManifest()));
        } catch (error) {
            return jsonFail(res, `读取训练集统计失败：${error.message}`);
        }
    });

    app.get('/api/admin/kws/list', requireAdmin, (req, res) => {
        try {
            const label = String(req.query.label || '').toLowerCase();
            const keyword = String(req.query.keyword || '').trim().toLowerCase();
            const manifest = readManifest();
            let items = Object.entries(manifest).map(([name, meta]) => ({
                name,
                label: (meta && meta.label) || labelOf(name, ''),
                speaker: (meta && meta.speaker) || '',
                dist: (meta && meta.dist) || '',
                env: (meta && meta.env) || '',
                size: (meta && meta.size) || 0,
                ms: Math.round((Math.max(0, (meta && meta.size) || 0) - 44) / 32), // 16kHz*16bit*1ch = 32KB/s
                ts: (meta && meta.ts) || 0,
                standard: meta ? meta.standard !== false : true,
                url: `/api/admin/kws/file/${encodeURIComponent(name)}`,
            }));
            if (KWS_LABELS[label]) items = items.filter((it) => it.label === label);
            if (keyword) items = items.filter((it) => it.name.toLowerCase().includes(keyword));
            items.sort((a, b) => b.ts - a.ts || a.name.localeCompare(b.name));
            return jsonOk(res, { items, stats: statsFrom(manifest) });
        } catch (error) {
            return jsonFail(res, `读取样本列表失败：${error.message}`);
        }
    });

    app.post('/api/admin/kws/upload', requireAdmin, upload.array('files', KWS_MAX_BATCH), (req, res) => {
        try {
            const files = Array.isArray(req.files) ? req.files : [];
            if (!files.length) return jsonFail(res, '未收到文件');
            const fallbackLabel = String((req.body && req.body.label) || '').toLowerCase();
            const manifest = readManifest();
            const added = [];
            const skipped = [];
            const errors = [];

            for (const file of files) {
                const name = safeName(file.originalname);
                if (!name) { errors.push(`${file.originalname}: 文件名不合法`); continue; }
                if (manifest[name] || fs.existsSync(wavPath(name))) {
                    skipped.push({ name, reason: '已存在' });
                    continue;
                }
                if (Object.keys(manifest).length + added.length >= KWS_MAX_TOTAL) {
                    errors.push(`${name}: 总量已达上限 ${KWS_MAX_TOTAL}`);
                    continue;
                }
                const buf = Buffer.isBuffer(file.buffer) ? file.buffer : Buffer.alloc(0);
                if (!buf.length || buf.length < 44) { errors.push(`${name}: 文件为空或过短`); continue; }
                if (buf.length > KWS_MAX_FILE_BYTES) { errors.push(`${name}: 文件超过 2MB`); continue; }
                const info = wavInfo(buf);
                if (!info) { errors.push(`${name}: 不是合法的 PCM WAV`); continue; }
                const label = labelOf(name, fallbackLabel);
                if (!label) { errors.push(`${name}: 无法识别标签（文件名需以 wake/c1..c6/noise/unknown 开头）`); continue; }

                const meta = parseMeta(name, label, buf.length);
                meta.standard = isPcm16k16bitMono(info);
                meta.sampleRate = info.sampleRate;
                meta.channels = info.channels;
                meta.bits = info.bits;
                fs.writeFileSync(wavPath(name), buf);
                manifest[name] = meta;
                added.push({ name, label, standard: meta.standard });
            }
            if (added.length) saveManifest(manifest);
            log(`[kws] 上传 ${added.length} 条，跳过 ${skipped.length}，失败 ${errors.length}`);
            return jsonOk(res, {
                added,
                skipped,
                errors,
                stats: statsFrom(manifest),
            }, `成功导入 ${added.length} 条`);
        } catch (error) {
            return jsonFail(res, `导入失败：${error.message}`);
        }
    });

    // 试听：<audio> 同源带 cookie，走 requireAdmin；sendFile 支持 Range。
    app.get('/api/admin/kws/file/:name', requireAdmin, (req, res) => {
        const name = safeName(req.params.name);
        const manifest = readManifest();
        if (!name || !manifest[name]) return jsonFail(res, '样本不存在', definds.code.FAILED, 404);
        const file = wavPath(name);
        if (!fs.existsSync(file)) return jsonFail(res, '样本文件丢失', definds.code.FAILED, 404);
        res.setHeader('Cache-Control', 'no-store');
        return res.type('audio/wav').sendFile(file);
    });

    app.post('/api/admin/kws/relabel', requireAdmin, (req, res) => {
        try {
            const name = safeName(req.body && req.body.name);
            const label = String((req.body && req.body.label) || '').toLowerCase();
            if (!name) return jsonFail(res, '文件名不合法');
            if (!KWS_LABELS[label]) return jsonFail(res, '标签不合法');
            const manifest = readManifest();
            if (!manifest[name]) return jsonFail(res, '样本不存在');
            manifest[name].label = label;
            saveManifest(manifest);
            return jsonOk(res, { name, label, stats: statsFrom(manifest) }, '标签已更新');
        } catch (error) {
            return jsonFail(res, `修改标签失败：${error.message}`);
        }
    });

    app.delete('/api/admin/kws/file/:name', requireAdmin, (req, res) => {
        try {
            const name = safeName(req.params.name);
            if (!name) return jsonFail(res, '文件名不合法');
            const manifest = readManifest();
            if (!manifest[name]) return jsonFail(res, '样本不存在');
            delete manifest[name];
            saveManifest(manifest);
            try { fs.unlinkSync(wavPath(name)); } catch (_) { /* 文件已不在 */ }
            return jsonOk(res, { name, stats: statsFrom(manifest) }, '已删除');
        } catch (error) {
            return jsonFail(res, `删除失败：${error.message}`);
        }
    });

    /** 导出 EI 格式 zip：顶层文件夹 = label。?label=c1,c2 可只导指定类别。 */
    app.get('/api/admin/kws/export', requireAdmin, (req, res) => {
        try {
            const manifest = readManifest();
            let names = Object.keys(manifest).filter((name) => fs.existsSync(wavPath(name)));
            const only = String(req.query.label || '').trim();
            if (only) {
                const wanted = new Set(only.split(',').map((s) => s.trim().toLowerCase()).filter((s) => KWS_LABELS[s]));
                if (wanted.size) names = names.filter((n) => wanted.has(manifest[n].label));
            }
            if (!names.length) return jsonFail(res, '没有可导出的样本');

            const entries = names.map((name) => {
                const meta = manifest[name];
                const label = KWS_LABELS[meta.label] ? meta.label : labelOf(name, '');
                // zip 内文件名去掉原始标签前缀，避免 EI 同时按文件名和文件夹名重复归类；
                // 保留 speaker/dist/env/序号，便于回查采集条件。
                const base = name.replace(/\.wav$/i, '').split('_').slice(1).join('_') || name.replace(/\.wav$/i, '');
                return {
                    name: `${label}/${base}.wav`,
                    data: fs.readFileSync(wavPath(name)),
                };
            });
            const zip = buildZip(entries);
            const stamp = new Date().toISOString().slice(0, 10);
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', `attachment; filename="potatokid-kws-${stamp}.zip"`);
            res.setHeader('Content-Length', String(zip.length));
            return res.end(zip);
        } catch (error) {
            return jsonFail(res, `导出失败：${error.message}`);
        }
    });

    // ---------------- 设备侧采集上传（免 admin 登录，deviceId 校验） ----------------
    // 固件走这条：POST /api/device/kws/sample?deviceId=xx&label=c1&ms=1000
    // body = 裸 WAV（44 字节头 + PCM）。与留言通道 esp/audio 完全隔离。
    if (typeof safeDeviceId === 'function' && typeof espMachineOrFail === 'function') {
        app.post('/api/device/kws/sample',
            express.raw({ type: ['audio/wav', 'application/octet-stream'], limit: '2mb' }),
            (req, res) => {
                const id = safeDeviceId(req.query.deviceId);
                const machine = espMachineOrFail(req, res, id);
                if (!machine) return undefined;
                const label = String(req.query.label || '').trim().toLowerCase();
                if (!WORDS_STATE.words.some((w) => w.id === label)) return jsonFail(res, '采集标签不在词表中');
                const buf = Buffer.isBuffer(req.body) ? req.body : null;
                if (!buf || buf.length < 44) return jsonFail(res, '录音数据为空或过短');
                if (buf.length > KWS_MAX_FILE_BYTES) return jsonFail(res, '录音文件过大');
                const info = wavInfo(buf);
                if (!info) return jsonFail(res, '不是合法的 PCM WAV');
                const manifest = readManifest();
                if (Object.keys(manifest).length >= KWS_MAX_TOTAL) return jsonFail(res, '样本库已满');
                // 文件名：<label>_<deviceId>_<时间戳>.wav；speaker 记设备 id，dist/env 留空。
                const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
                let name = `${label}_${safeId}_${Date.now()}.wav`;
                while (manifest[name] || fs.existsSync(wavPath(name))) {
                    name = `${label}_${safeId}_${Date.now()}_${Math.floor(Math.random() * 1000)}.wav`;
                }
                const meta = parseMeta(name, label, buf.length);
                meta.speaker = safeId;
                meta.standard = isPcm16k16bitMono(info);
                meta.sampleRate = info.sampleRate;
                meta.channels = info.channels;
                meta.bits = info.bits;
                meta.fromDevice = true;
                fs.writeFileSync(wavPath(name), buf);
                manifest[name] = meta;
                saveManifest(manifest);
                log(`[kws] 设备采集 ${safeId}/${label} ${buf.length}B`);
                // oled-7.70：回传按词表顺序的实时条数串，固件采集屏收到即刷新，
                // 不用等下一次心跳（60s）。顺序与 kws=|kwsname= 严格对齐。
                const fresh = statsFrom(manifest);
                const kwsCt = WORDS_STATE.words
                    .map((w) => Number((fresh.counts || {})[w.id]) || 0).join('|');
                return jsonOk(res, { name, label, size: buf.length, kwsCt }, '采集样本已上传');
            });
    }

    // oled-哑巴显示：供 ESP 普通页模板取各词实时条数（只读，不改数据）。
    const readStats = () => statsFrom(readManifest());
    return { statsFrom, buildZip, KWS_LABELS, datasetDir, readWords, readStats };
}

module.exports = { attachKwsDataset, KWS_LABELS, buildZip };
