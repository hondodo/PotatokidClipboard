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

// ===== KWS 命中日志分析（误触 vs 主动唤醒） =====
// 日志行：{"serverAt":1797206518001,"deviceId":"...","t":30040806,"s":"[kws] hit wake conf=0.70 act=- dsp=43ms nn=2ms"}
// 打点窗口内 + 测试标签 = 主动唤醒（真）；其余全部算误触。时间基准统一用服务端 Date.now()，
// 与日志里的 serverAt 同源；不要用设备 uptime 字段 t。
const KWS_HIT_RE = /\[kws\]\s+hit\s+(\S+)\s+conf=([0-9.]+)/;

function listEspLogFiles(espLogDir, days) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(espLogDir); } catch (_error) { return out; }
  const cutoff = new Date();
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - (Math.max(1, Number(days) || 7) - 1));
  const pad = (n) => String(n).padStart(2, '0');
  const cutoffStr = `${cutoff.getFullYear()}-${pad(cutoff.getMonth() + 1)}-${pad(cutoff.getDate())}`;
  for (const name of names) {
    const m = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!m || m[1] < cutoffStr) continue;
    out.push({ date: m[1], path: path.join(espLogDir, name) });
  }
  out.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function analyzeKwsHits(espLogDir, hitState, days, testLabel) {
  const windows = (hitState && Array.isArray(hitState.windows)) ? hitState.windows : [];
  const label = testLabel || 'wake';
  const bins = [];
  for (let lo = 0.50; lo < 0.999; lo += 0.05) {
    bins.push({ lo: Math.round(lo * 100) / 100, hi: Math.round((lo + 0.05) * 100) / 100, real: 0, wrong: 0 });
  }
  const daily = [];
  const devices = {};
  const realConf = [];
  const wrongConf = [];
  let total = 0, real = 0, wrong = 0, wakeWrong = 0, lines = 0;
  const files = listEspLogFiles(espLogDir, days);
  for (const f of files) {
    let content = '';
    try { content = fs.readFileSync(f.path, 'utf8'); } catch (_error) { continue; }
    const day = { date: f.date, total: 0, real: 0, wrong: 0, wakeWrong: 0 };
    for (const line of content.split('\n')) {
      if (!line || line.indexOf('[kws] hit ') < 0) continue;
      lines++;
      let obj;
      try { obj = JSON.parse(line); } catch (_error) { continue; }
      const m = KWS_HIT_RE.exec(obj.s || '');
      if (!m) continue;
      const hitLabel = m[1];
      const conf = parseFloat(m[2]);
      if (!isFinite(conf)) continue;
      const at = Number(obj.serverAt) || 0;
      const inWindow = windows.some((w) => at >= Number(w.start) && at <= Number(w.end));
      const isReal = inWindow && hitLabel === label;
      const bucket = isReal ? 'real' : 'wrong';
      total++; day.total++;
      if (isReal) { real++; day.real++; realConf.push(conf); }
      else {
        wrong++; day.wrong++; wrongConf.push(conf);
        if (hitLabel === 'wake') { wakeWrong++; day.wakeWrong++; }
      }
      const bi = Math.min(bins.length - 1, Math.max(0, Math.floor((conf - 0.50) / 0.05)));
      bins[bi][bucket]++;
      const dev = obj.deviceId || '-';
      if (!devices[dev]) devices[dev] = { id: dev, real: 0, wrong: 0 };
      devices[dev][bucket]++;
    }
    daily.push(day);
  }
  realConf.sort((a, b) => a - b);
  wrongConf.sort((a, b) => a - b);
  const deviceList = Object.values(devices).sort((a, b) => (b.wrong - a.wrong) || (b.real - a.real));
  const realMed = percentile(realConf, 0.5);
  const wrongMed = percentile(wrongConf, 0.5);
  const wrongP95 = percentile(wrongConf, 0.95);
  const realP05 = percentile(realConf, 0.05);
  const separable = realConf.length >= 3 && wrongConf.length >= 3 && wrongP95 !== null && realP05 !== null && wrongP95 < realP05;
  return {
    meta: {
      days: Math.max(1, Number(days) || 7), files: files.map((f) => f.date), windows,
      testLabel: label, lines, generatedAt: Date.now(),
    },
    total, real, wrong, wakeWrong,
    ratio: {
      realPct: total ? Math.round(real / total * 1000) / 10 : 0,
      wrongPct: total ? Math.round(wrong / total * 1000) / 10 : 0,
    },
    bins, daily, devices: deviceList,
    conf: {
      realMedian: realMed, wrongMedian: wrongMed, wrongP95, realP05,
      realMin: realConf.length ? realConf[0] : null,
      realMax: realConf.length ? realConf[realConf.length - 1] : null,
      wrongMin: wrongConf.length ? wrongConf[0] : null,
      wrongMax: wrongConf.length ? wrongConf[wrongConf.length - 1] : null,
    },
    separable,
  };
}

// 清空命中日志：只删 events-*.jsonl 中的 [kws] hit 命中行，其它日志行（心跳/开关等）原样保留。
// 判定口径与 analyzeKwsHits 一致（line.indexOf('[kws] hit ')），但不过滤 JSON 合法性，
// 连历史脏行一并清掉，避免清完仍被分析误读。不限 days —— 换固件要从零开始统计。
function clearKwsHitLogs(espLogDir) {
  let removed = 0, files = 0;
  let names = [];
  try { names = fs.readdirSync(espLogDir); } catch (_error) { return { removed, files }; }
  for (const name of names) {
    if (!/^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
    const file = path.join(espLogDir, name);
    let content = '';
    try { content = fs.readFileSync(file, 'utf8'); } catch (_error) { continue; }
    if (content.indexOf('[kws] hit ') < 0) continue;
    const lines = content.split('\n');
    const kept = lines.filter((line) => line.indexOf('[kws] hit ') < 0);
    removed += lines.length - kept.length;
    fs.writeFileSync(file, kept.join('\n'));
    files++;
  }
  return { removed, files };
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
    // 命中分析：打点窗口状态 + 日志目录（服务端与 my-server 同机，日志就在 datas/esp_log）。
    const hittestFile = path.join(datasetDir, 'kwsHittest.json');
    const espLogDir = opts.espLogDir || path.join(adminDir, '..', 'esp_log');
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

    // 后台录音试听后转入 EI：复用原始 WAV，标签由管理员在录音列表中选择。
    function addSampleBuffer(label, buf, speaker) {
        label = String(label || '').trim().toLowerCase();
        if (!WORDS_STATE.words.some((w) => w.id === label)) throw new Error('训练标签不在词表中');
        if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.length > KWS_MAX_FILE_BYTES) throw new Error('录音文件无效或过大');
        const info = wavInfo(buf);
        if (!info || !isPcm16k16bitMono(info)) throw new Error('该录音不是 16kHz/16bit/单声道 WAV');
        const manifest = readManifest();
        if (Object.keys(manifest).length >= KWS_MAX_TOTAL) throw new Error('样本库已满');
        const safeSpeaker = String(speaker || 'admin').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'admin';
        let name = `${label}_${safeSpeaker}_${Date.now()}.wav`;
        while (manifest[name] || fs.existsSync(wavPath(name))) name = `${label}_${safeSpeaker}_${Date.now()}_${Math.floor(Math.random() * 1000)}.wav`;
        const meta = parseMeta(name, label, buf.length);
        meta.speaker = safeSpeaker;
        meta.standard = true;
        meta.sampleRate = info.sampleRate;
        meta.channels = info.channels;
        meta.bits = info.bits;
        meta.fromAdminRecording = true;
        fs.writeFileSync(wavPath(name), buf);
        manifest[name] = meta;
        saveManifest(manifest);
        return { name, label, size: buf.length, stats: statsFrom(manifest) };
    }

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

    // ---------------- 命中日志分析：主动唤醒打点 + 误触统计 ----------------
    // 打点状态落 datas/admin/kws_dataset/kwsHittest.json：
    //   { windows:[{start,end,label}], active:{start,label}|null }
    // start/stop 用服务端 Date.now()，与日志 serverAt 同源，避免设备时钟漂移。
    function readHittest() {
        const raw = readJson(hittestFile, null);
        return {
            windows: (raw && Array.isArray(raw.windows)) ? raw.windows : [],
            active: (raw && raw.active && Number(raw.active.start)) ? raw.active : null,
        };
    }
    function saveHittest(state) { writeJson(hittestFile, state); }
    function pruneHittest(state) {
        // 只保留最近 30 天窗口，避免状态无限增长。
        const cutoff = Date.now() - 30 * 86400 * 1000;
        state.windows = state.windows.filter((w) => Number(w.end || w.start) >= cutoff);
        return state;
    }

    app.get('/api/admin/kws/hittest', requireAdmin, (req, res) => {
        try { return jsonOk(res, readHittest()); }
        catch (error) { return jsonFail(res, `读取打点状态失败：${error.message}`); }
    });

    app.post('/api/admin/kws/hittest/start', requireAdmin, (req, res) => {
        try {
            const label = KWS_LABELS[String((req.body && req.body.label) || 'wake')] ? String(req.body.label) : 'wake';
            const state = pruneHittest(readHittest());
            state.active = { start: Date.now(), label };
            saveHittest(state);
            log(`[kws] 命中分析打点开始 label=${label}`);
            return jsonOk(res, state, '打点已开始，现在去喊唤醒词，喊完点结束');
        } catch (error) { return jsonFail(res, `开始打点失败：${error.message}`); }
    });

    app.post('/api/admin/kws/hittest/stop', requireAdmin, (req, res) => {
        try {
            const state = pruneHittest(readHittest());
            if (!state.active) return jsonFail(res, '当前没有进行中的打点');
            const end = Date.now();
            if (end - Number(state.active.start) < 200) return jsonFail(res, '打点时间太短，请至少喊完一句');
            state.windows.push({ start: Number(state.active.start), end, label: state.active.label || 'wake' });
            state.active = null;
            saveHittest(state);
            log(`[kws] 命中分析打点结束，窗口数=${state.windows.length}`);
            return jsonOk(res, state, '打点已结束，这段窗口内的命中会算作主动唤醒');
        } catch (error) { return jsonFail(res, `结束打点失败：${error.message}`); }
    });

    app.post('/api/admin/kws/hittest/clear', requireAdmin, (req, res) => {
        try { saveHittest({ windows: [], active: null }); return jsonOk(res, { windows: [], active: null }, '打点记录已清空'); }
        catch (error) { return jsonFail(res, `清空打点失败：${error.message}`); }
    });

    // GET /api/admin/kws/hitanalyze?days=7&label=wake
    app.get('/api/admin/kws/hitanalyze', requireAdmin, (req, res) => {
        try {
            const days = Math.max(1, Math.min(60, Number(req.query.days) || 7));
            const label = KWS_LABELS[String(req.query.label || 'wake')] ? String(req.query.label) : 'wake';
            const state = readHittest();
            const result = analyzeKwsHits(espLogDir, state, days, label);
            result.hittest = state;
            return jsonOk(res, result);
        } catch (error) { return jsonFail(res, `分析命中日志失败：${error.message}`); }
    });

    // 清空命中日志：只删 [kws] hit 命中行，其它日志原样保留；不动打点窗口（打点独立按钮清）。
    app.post('/api/admin/kws/hits/clear', requireAdmin, (req, res) => {
        try {
            const result = clearKwsHitLogs(espLogDir);
            log(`[kws] 命中日志已清空 removed=${result.removed} files=${result.files}`);
            return jsonOk(res, result, `已清除 ${result.removed} 条命中记录（涉及 ${result.files} 个日志文件）`);
        } catch (error) { return jsonFail(res, `清空命中日志失败：${error.message}`); }
    });

    // 命中诊断与训练样本隔离：默认关闭、最多 1000 条/设备、全局 5000 条、保留七天。
    const diagDir = path.join(adminDir, 'kws_diagnostics');
    const diagIndex = path.join(diagDir, 'index.json');
    const diagNameRe = /^[a-f0-9]{32}\.wav$/;
    // 人工复核标签：只认这三类，与设备原始命中 label 分开存，便于对照「模型判成什么 vs 实际是什么」。
    const DIAG_REVIEWS = ['noise', 'unknown', 'wake'];
    // Edge Impulse 多文件上传靠文件名的标签前缀识别：<label>.<名称>.wav
    function diagExportName(row) {
        const clean = (s) => String(s || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);
        return `${row.review}.${clean(row.deviceId)}_${clean(row.eventId)}_${Number(row.ts) || 0}.wav`;
    }
    function readDiagnostics() {
        const rows = readJson(diagIndex, []);
        return Array.isArray(rows) ? rows : [];
    }
    function pruneDiagnostics(rows) {
        const cutoff = Date.now() - 7 * 86400000;
        const kept = [];
        const counts = new Map();
        for (const row of rows.slice().sort((a, b) => b.ts - a.ts)) {
            if (!diagNameRe.test(row.name || '')) continue;
            const count = counts.get(row.deviceId) || 0;
            if (row.ts < cutoff || kept.length >= 5000 || count >= 1000) {
                try { fs.unlinkSync(path.join(diagDir, row.name)); }
                catch (error) { if (error.code !== 'ENOENT') throw error; }
            } else {
                kept.push(row);
                counts.set(row.deviceId, count + 1);
            }
        }
        return kept;
    }
    function cleanDiagnostics() {
        if (!fs.existsSync(diagDir)) return [];
        const rows = pruneDiagnostics(readDiagnostics());
        writeJson(diagIndex, rows);
        return rows;
    }
    const diagCleanup = setInterval(() => {
        try { cleanDiagnostics(); } catch (error) { log(`KWS diagnostic cleanup: ${error.message}`); }
    }, 3600000);
    diagCleanup.unref();
    const DIAG_DISPLAY_MAX = 400;   // 最多展示最近 400 条（存储仍保留 7 天/5000 条上限）
    const DIAG_PAGE_SIZE = 100;     // 每页 100 条
    app.get('/api/admin/kws/diagnostics', requireAdmin, (req, res) => {
        try {
            const id = String(req.query.deviceId || '');
            const rows = cleanDiagnostics().filter((r) => !id || r.deviceId === id);
            const reviewed = rows.filter((r) => DIAG_REVIEWS.includes(r.review)).length;
            const capped = rows.slice(0, DIAG_DISPLAY_MAX);
            const totalPages = Math.max(1, Math.ceil(capped.length / DIAG_PAGE_SIZE));
            let page = Math.max(1, Math.min(totalPages, Number(req.query.page) || 1));
            const items = capped.slice((page - 1) * DIAG_PAGE_SIZE, page * DIAG_PAGE_SIZE);
            return jsonOk(res, {
                total: rows.length, reviewed, displayed: capped.length,
                page, pageSize: DIAG_PAGE_SIZE, totalPages, items,
            });
        } catch (error) { return jsonFail(res, `读取诊断失败：${error.message}`); }
    });
    // 人工复核打标：review 独立于设备原始 label；传空串/null 表示撤销。仅作用于未过期的诊断行。
    app.post('/api/admin/kws/diagnostics/review', requireAdmin, (req, res) => {
        try {
            const name = String((req.body && req.body.name) || '');
            const review = String((req.body && req.body.review) || '').toLowerCase();
            if (!diagNameRe.test(name)) return jsonFail(res, '诊断文件名不合法');
            if (review && !DIAG_REVIEWS.includes(review)) return jsonFail(res, '复核标签仅支持 noise / unknown / wake');
            const rows = readDiagnostics();
            const row = rows.find((r) => r.name === name && r.ts >= Date.now() - 7 * 86400000);
            if (!row) return jsonFail(res, '诊断不存在或已过期');
            if (review) row.review = review; else delete row.review;
            writeJson(diagIndex, rows);
            return jsonOk(res, { name, review: review || null }, review ? '复核标签已保存' : '复核标签已撤销');
        } catch (error) { return jsonFail(res, `保存复核标签失败：${error.message}`); }
    });
    // 删除诊断音频：names 为文件名数组（同时支持单条删除）；只删合法且存在于索引的行。
    app.post('/api/admin/kws/diagnostics/delete', requireAdmin, (req, res) => {
        try {
            const rawNames = (req.body && req.body.names);
            const names = Array.isArray(rawNames) ? rawNames.map((n) => String(n || '')) : [];
            if (!names.length) return jsonFail(res, '未指定要删除的诊断音频');
            if (names.length > DIAG_DISPLAY_MAX) return jsonFail(res, `一次最多删除 ${DIAG_DISPLAY_MAX} 条`);
            if (names.some((n) => !diagNameRe.test(n))) return jsonFail(res, '诊断文件名不合法');
            const wanted = new Set(names);
            const rows = readDiagnostics();
            const kept = rows.filter((r) => !wanted.has(r.name));
            const removed = rows.length - kept.length;
            let deleted = 0;
            for (const name of wanted) {
                const file = path.join(diagDir, name);
                try { fs.unlinkSync(file); deleted++; }
                catch (error) { if (error.code !== 'ENOENT') throw error; }
            }
            writeJson(diagIndex, kept);
            log(`[kws] 诊断删除 ${removed} 条，实际删除 wav ${deleted} 个`);
            return jsonOk(res, { removed, deleted }, `已删除 ${removed} 条诊断音频`);
        } catch (error) { return jsonFail(res, `删除诊断失败：${error.message}`); }
    });
    // 清空全部诊断音频：删索引 + 目录下所有合法 wav（含已过期残留）。
    app.post('/api/admin/kws/diagnostics/clear', requireAdmin, (req, res) => {
        try {
            const rows = readDiagnostics();
            let deleted = 0;
            for (const name of fs.readdirSync(diagDir)) {
                if (!diagNameRe.test(name)) continue;
                try { fs.unlinkSync(path.join(diagDir, name)); deleted++; }
                catch (error) { if (error.code !== 'ENOENT') throw error; }
            }
            writeJson(diagIndex, []);
            log(`[kws] 诊断已清空 ${rows.length} 条索引 / ${deleted} 个 wav`);
            return jsonOk(res, { removed: rows.length, deleted }, `已清空 ${rows.length} 条诊断音频`);
        } catch (error) { return jsonFail(res, `清空诊断失败：${error.message}`); }
    });

    // 导出 EI 格式 zip：仅已复核、未过期、音频尚存的行。
    // 文件名 <review>.<设备_事件_时间>.wav —— Edge Impulse 多文件上传靠文件名点号前缀识别标签，不依赖目录/CSV。
    app.get('/api/admin/kws/diagnostics/export', requireAdmin, (req, res) => {
        try {
            const rows = cleanDiagnostics().filter((r) => DIAG_REVIEWS.includes(r.review));
            const entries = [];
            const used = new Set();
            for (const row of rows) {
                const file = path.join(diagDir, row.name);
                if (!fs.existsSync(file)) continue;
                const base = diagExportName(row).replace(/\.wav$/, '');
                let name = base + '.wav';
                for (let i = 2; used.has(name); i += 1) name = `${base}_${i}.wav`;
                used.add(name);
                entries.push({ name, data: fs.readFileSync(file) });
            }
            if (!entries.length) return jsonFail(res, '暂无已复核的诊断音频可导出（复核后 7 天内有效）');
            const zip = buildZip(entries);
            const stamp = new Date().toISOString().slice(0, 10);
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', `attachment; filename="potatokid-kws-diag-${stamp}.zip"`);
            res.setHeader('Content-Length', String(zip.length));
            return res.end(zip);
        } catch (error) { return jsonFail(res, `导出诊断失败：${error.message}`); }
    });
    app.get('/api/admin/kws/diagnostics/:name', requireAdmin, (req, res) => {
        const name = String(req.params.name || '');
        const row = readDiagnostics().find((r) => r.name === name);
        if (!diagNameRe.test(name) || !row || row.ts < Date.now() - 7 * 86400000) {
            return jsonFail(res, '诊断音频不存在或已过期', definds.code.FAILED, 404);
        }
        res.setHeader('Cache-Control', 'no-store');
        return res.type('audio/wav').sendFile(path.join(diagDir, name));
    });
    if (typeof safeDeviceId === 'function' && typeof espMachineOrFail === 'function') {
        app.post('/api/device/kws/diagnostic',
            (req, res, next) => {
                const id = safeDeviceId(req.query.deviceId);
                const machine = espMachineOrFail(req, res, id);
                if (!machine) return;
                if (!machine.espCfg || machine.espCfg.kwsDiagnostic !== true) {
                    return jsonFail(res, '此设备未开启命中录音诊断', definds.code.FAILED, 403);
                }
                req.kwsDiagDevice = id;
                next();
            },
            express.raw({ type: 'audio/wav', limit: 32044 }),
            (req, res) => {
                try {
                    const buf = req.body;
                    if (!isPcm16k16bitMono(wavInfo(buf)) || buf.length !== 32044
                        || buf.toString('ascii', 12, 16) !== 'fmt ' || buf.readUInt32LE(16) !== 16
                        || buf.readUInt16LE(20) !== 1 || buf.readUInt32LE(4) !== 32036
                        || buf.toString('ascii', 36, 40) !== 'data' || buf.readUInt32LE(40) !== 32000) {
                        return jsonFail(res, '必须为一秒 16kHz/16bit/单声道 PCM WAV', definds.code.FAILED, 400);
                    }
                    const label = String(req.query.label || '');
                    const eventId = String(req.query.eventId || '');
                    const conf = Number(req.query.conf);
                    const peak = Number(req.query.peak);
                    const gain = Number(req.query.gain);
                    if (!KWS_WORD_ID_RE.test(label) || !/^[a-f0-9]{8}-\d{1,10}$/.test(eventId)
                        || !Number.isFinite(conf) || conf < 0 || conf > 1
                        || !Number.isFinite(peak) || peak < 0 || peak > 32768
                        || !Number.isFinite(gain) || gain < 1 || gain > 64) {
                        return jsonFail(res, '诊断元数据无效', definds.code.FAILED, 400);
                    }
                    const deviceId = req.kwsDiagDevice;
                    const rows = readDiagnostics();
                    if (rows.some((r) => r.deviceId === deviceId && r.eventId === eventId)) return jsonOk(res, { duplicate: true });
                    const now = Date.now();
                    const recent = rows.filter((r) => r.deviceId === deviceId && r.ts > now - 86400000);
                    if (recent.length >= 1000 || recent.some((r) => r.ts > now - 10000)) {
                        return jsonFail(res, '诊断采样已限流', definds.code.FAILED, 429);
                    }
                    fs.mkdirSync(diagDir, { recursive: true });
                    const name = require('crypto').randomBytes(16).toString('hex') + '.wav';
                    fs.writeFileSync(path.join(diagDir, name), buf);
                    const row = { name, deviceId, eventId, label, conf, peak, gain,
                        playing: req.query.playing === '1', ts: now,
                        firmware: String(req.query.firmware || '').slice(0, 32) };
                    try { writeJson(diagIndex, pruneDiagnostics([row, ...rows])); }
                    catch (error) { fs.unlinkSync(path.join(diagDir, name)); throw error; }
                    return jsonOk(res, row);
                } catch (error) { return jsonFail(res, `保存诊断失败：${error.message}`); }
            });
    }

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
    return { statsFrom, buildZip, KWS_LABELS, datasetDir, readWords, readStats, analyzeKwsHits, addSampleBuffer };
}

module.exports = { attachKwsDataset, KWS_LABELS, buildZip, analyzeKwsHits };
