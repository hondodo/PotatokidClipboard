// 「提醒与闹钟」服务：独立于「智能」自动化，专门管理定时提醒/闹钟。
//
// 数据落 datas/admin/reminders.json，与 scenes.json 同级：
// - reminders：提醒/闹钟条目，用 kind 区分（reminder | alarm）
// - rings：铃声库（alarm / reminder 两组），每条是上传的固件可播音频
//
// 为什么不塞进自动化：闹钟需要「下次响铃/重复日/贪睡/铃声/按任意键停」这些专属
// 字段和普通自动化混在一起没法展示，也没法做语音增删改查。
//
// 触发与播放沿用现有基础设施，不另起炉灶：
// - 每分钟扫一次到期条目（setInterval 由 admin.js 驱动，和 scenes.tick 同一节奏）
// - 触发时把「TTS 文案 → 音频」+「铃声」+「停顿」按规则拼成一段 WAV，入现有
//   speech 队列（datas/esp_speech），设备照旧 5 秒轮询取走播放，固件零改动即可播。
// - 闹钟「按任意键停止」需要固件加闹钟态（见固件阶段），服务端在这一步只负责生成
//   带闹钟标记的 job；固件未升级前退化为整段播完自停，不会出错。
//
// TTS 合成与音频拼接由 admin.js 注入（ttsText / buildSequence），本模块不直接
// 依赖 Azure SDK 或 ffmpeg，保证可单测、可移植。

'use strict';

const path = require('path');

const MAX_NAME_LEN = 40;
const MAX_TEXT_LEN = 200;
const MAX_REMINDERS = 100;
const MAX_RINGS_PER_KIND = 30;
const RING_KINDS = new Set(['alarm', 'reminder']);
const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6]; // 0=周日
const MAX_REPEAT = 20;        // 提醒「响 N 次」上限
const MIN_GAP_SEC = 0;
const MAX_GAP_SEC = 60;
const MAX_ALARM_SEC = 15 * 60; // 闹钟最长 15 分钟（需求约 5 分钟）
const DEFAULT_ALARM_SEC = 5 * 60;
const DEFAULT_REMIND_REPEAT = 3;
const DEFAULT_GAP_SEC = 3;
const SOFT_DELETE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

function clampInt(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** 北京时间 HH:MM（服务端可能跑在 UTC，统一按 +08 计算，与固件的 voiceWhen 一致）。 */
function clockKey(date) {
    const d = date || new Date();
    const bj = new Date(d.getTime() + 8 * 3600 * 1000);
    return `${pad2(bj.getUTCHours())}:${pad2(bj.getUTCMinutes())}`;
}

/** 北京时间的星期（0=周日）。 */
function weekdayOf(date) {
    const d = date || new Date();
    return new Date(d.getTime() + 8 * 3600 * 1000).getUTCDay();
}

function dateKeyOf(date) {
    const d = date || new Date();
    const bj = new Date(d.getTime() + 8 * 3600 * 1000);
    return `${bj.getUTCFullYear()}-${pad2(bj.getUTCMonth() + 1)}-${pad2(bj.getUTCDate())}`;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
function validAt(v) { return typeof v === 'string' && HHMM_RE.test(v); }
function validDays(v) {
    return Array.isArray(v) && v.length > 0 && v.every((d) => WEEKDAYS.includes(Number(d)));
}

/** 生成 id：r_ 提醒 / a_ 闹钟 + 12 位十六进制。 */
function makeId(kind) {
    const bytes = new Uint8Array(6);
    if (globalThis.crypto && globalThis.crypto.getRandomValues) globalThis.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return (kind === 'alarm' ? 'a_' : 'r_') + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 归一化一条提醒/闹钟。unknown 字段一律丢弃，避免前端塞脏数据进配置。
 * existing 存在时保留运行态字段（lastFiredAt / lastResult / nextAt）。
 */
function normalizeReminder(src, existing) {
    const input = src && typeof src === 'object' ? src : {};
    const kind = input.kind === 'alarm' ? 'alarm' : 'reminder';
    let days = validDays(input.days) ? input.days.map(Number) : [0, 1, 2, 3, 4, 5, 6];
    days = [...new Set(days)].sort((a, b) => a - b);
    let at = validAt(input.at) ? input.at : '07:00';
    let onceDate = '';
    if (typeof input.onceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.onceDate)) onceDate = input.onceDate;
    // onceDate 与「每天重复」互斥：有单次日期就按单次处理。
    const repeatMode = onceDate ? 'once' : ((input.repeatMode === 'once') ? 'once' : 'daily');
    if (repeatMode === 'once' && !onceDate) {
        // 未指定日期的一次性闹钟：若今天该时刻已过（如晚上说「明早七点」），自动落到
        // 明天；否则会建成「今天已过期」条目，computeNextAt 为空、永远不触发。
        const now = new Date();
        onceDate = clockKey(now) >= at
            ? dateKeyOf(new Date(now.getTime() + 24 * 60 * 60 * 1000))
            : dateKeyOf(now);
    }

    const out = {
        id: existing ? existing.id : makeId(kind),
        kind,
        name: String(input.name || '').trim().replace(/[|\r\n]/g, ' ').slice(0, MAX_NAME_LEN) || (kind === 'alarm' ? '闹钟' : '提醒'),
        at,
        days,
        onceDate,
        repeatMode,
        text: String(input.text || '').trim().replace(/[\r\n]/g, ' ').slice(0, MAX_TEXT_LEN),
        ringId: String(input.ringId || '').trim().slice(0, 64),
        gapSec: clampInt(input.gapSec, MIN_GAP_SEC, MAX_GAP_SEC, DEFAULT_GAP_SEC),
        // 提醒：响 N 次；闹钟：持续多少秒
        repeat: kind === 'reminder' ? clampInt(input.repeat, 1, MAX_REPEAT, DEFAULT_REMIND_REPEAT) : 0,
        durationSec: kind === 'alarm' ? clampInt(input.durationSec, 30, MAX_ALARM_SEC, DEFAULT_ALARM_SEC) : 0,
        deviceId: String(input.deviceId || '').trim().slice(0, 64),
        enabled: input.enabled !== false,
        createdAt: existing ? existing.createdAt || 0 : Date.now(),
        updatedAt: Date.now(),
        lastFiredAt: existing ? existing.lastFiredAt || 0 : 0,
        lastResult: existing ? existing.lastResult || '' : '',
        lastSkipAt: existing ? existing.lastSkipAt || 0 : 0,
        nextAt: existing ? existing.nextAt || '' : '',
    };
    // 闹钟必须有铃声或 TTS 至少一个，否则响不起来；这里不强制，触发时降级为 TTS/默认提示。
    return out;
}

/** 计算下一次触发的北京时间 HH:MM（用于界面展示，真正判定在 shouldFire）。 */
function computeNextAt(item, now = new Date()) {
    if (!item.enabled) return '';
    if (item.repeatMode === 'once') {
        if (!item.onceDate) return '';
        const today = dateKeyOf(now);
        if (item.onceDate < today) return '';
        return item.onceDate === today ? item.at : `${item.onceDate} ${item.at}`;
    }
    return item.at;
}

/**
 * 是否应在本次 tick 触发。
 * 依赖「上次触发的分钟 key」去重（内存 + 持久化 lastFiredAt），避免一分钟内重复响。
 * skipDateKey 用于「跳过本次」：只压掉当天这一次，之后照常。
 */
function shouldFire(item, now, firedKey) {
    if (!item || !item.enabled) return false;
    const dateKey = dateKeyOf(now);
    const key = `${dateKey} ${clockKey(now)}`;
    if (firedKey === key) return false;
    if (item.lastSkipAt) {
        const skipDay = dateKeyOf(new Date(item.lastSkipAt));
        if (skipDay === dateKey && clockKey(new Date(item.lastSkipAt)) === clockKey(now)) return false;
    }
    if (item.repeatMode === 'once') {
        if (item.onceDate !== dateKey) return false;
    } else {
        if (!validDays(item.days) || !item.days.includes(weekdayOf(now))) return false;
    }
    return clockKey(now) === item.at;
}

/**
 * 触发后生成的播放序列描述：给 admin.js 注入的 buildSequence 用。
 * stopMode 全局统一，由 store 注入；固件据此决定闹钟态的按键行为。
 */
function playSpec(item, stopMode = 'any_key') {
    const stop = ['any_key', 'assigned_key', 'auto'].includes(stopMode) ? stopMode : 'any_key';
    if (item.kind === 'alarm') {
        return {
            kind: 'alarm',
            text: item.text,
            ringId: item.ringId,
            gapSec: item.gapSec,
            durationSec: item.durationSec,
            // 闹钟标记：固件升级后用它在屏幕显示闹钟态、支持按键停止。
            flag: 'alarm',
            stopMode: stop,
        };
    }
    return {
        kind: 'reminder',
        text: item.text,
        ringId: item.ringId,
        gapSec: item.gapSec,
        repeat: item.repeat,
        flag: 'reminder',
        stopMode: stop,
    };
}

function decorate(item, now = new Date()) {
    return { ...item, nextAt: computeNextAt(item, now) };
}

/**
 * 铃声选择规则（用户 2026-12-15 确认）：
 * - 未指定 ringId（语音创建/旧前端）：有对应铃声组就用第一首，没有才仅 TTS；
 * - 明确传空字符串：后台明确选了「不用铃声，仅 TTS」→ 保持空；
 * - 传了不存在的 id：回落对应组第一首（不静默丢铃声）；
 * - update 未传 ringId：保留原值（fallback）。
 */
function pickRingId(d, kind, input, fallback = '') {
    const rings = Array.isArray(d.rings && d.rings[kind]) ? d.rings[kind] : [];
    const has = input && Object.prototype.hasOwnProperty.call(input, 'ringId')
        && input.ringId !== undefined && input.ringId !== null;
    if (has) {
        const id = String(input.ringId).trim();
        if (!id) return '';
        if (rings.some((r) => r.id === id)) return id;
        return rings.length ? rings[0].id : '';
    }
    if (fallback && rings.some((r) => r.id === fallback)) return fallback;
    return rings.length ? rings[0].id : '';
}

/** 两条未删除条目是否「完全一样」（同一设备、名称、时间、文案、重复配置）。 */
function sameReminder(a, b) {
    if (!a || !b) return false;
    if (a.kind !== b.kind || a.at !== b.at || a.name !== b.name || a.text !== b.text) return false;
    if ((a.deviceId || '') !== (b.deviceId || '')) return false;
    if (a.repeatMode !== b.repeatMode) return false;
    if (a.repeatMode === 'once') return (a.onceDate || '') === (b.onceDate || '');
    return (a.days || []).join(',') === (b.days || []).join(',');
}

function createRemindersStore({ adminDir, readJson, writeJson, log = () => {} }) {
    const file = path.join(adminDir, 'reminders.json');
    const empty = () => ({
        reminders: [],
        rings: { alarm: [], reminder: [] },
        // 停止方式全局统一（用户 2026-12-15 确认）：
        // any_key=任意键停止 / assigned_key=仅指定键停止（需在按键动作绑 alarm_stop）/ auto=播完自停
        settings: { stopMode: 'any_key' },
    });
    let cache = null;

    function load() {
        const raw = readJson(file, null);
        if (!raw || typeof raw !== 'object') return empty();
        const reminders = Array.isArray(raw.reminders) ? raw.reminders : [];
        const ringsRaw = raw.rings && typeof raw.rings === 'object' ? raw.rings : {};
        const settingsRaw = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
        const stopMode = ['any_key', 'assigned_key', 'auto'].includes(settingsRaw.stopMode)
            ? settingsRaw.stopMode : 'any_key';
        return {
            reminders,
            rings: {
                alarm: Array.isArray(ringsRaw.alarm) ? ringsRaw.alarm : [],
                reminder: Array.isArray(ringsRaw.reminder) ? ringsRaw.reminder : [],
            },
            settings: { stopMode },
        };
    }
    function save(data) {
        cache = data;
        writeJson(file, data);
    }
    function data() {
        if (!cache) cache = load();
        return cache;
    }
    function prune() {
        const d = data();
        const cutoff = Date.now() - SOFT_DELETE_KEEP_MS;
        d.reminders = d.reminders.filter((r) => !r.deletedAt || r.deletedAt > cutoff);
        save(d);
    }

    function list() {
        prune();
        const now = new Date();
        return data().reminders
            .filter((r) => !r.deletedAt)
            .map((r) => decorate(r, now))
            .sort((a, b) => (a.at || '').localeCompare(b.at || '') || a.name.localeCompare(b.name));
    }

    function find(id) {
        return data().reminders.find((r) => r.id === id && !r.deletedAt) || null;
    }

    function create(src) {
        const d = data();
        if (d.reminders.filter((r) => !r.deletedAt).length >= MAX_REMINDERS) throw new Error('提醒/闹钟数量已达上限');
        const input = src && typeof src === 'object' ? src : {};
        const kind = input.kind === 'alarm' ? 'alarm' : 'reminder';
        const item = normalizeReminder({ ...input, kind, ringId: pickRingId(d, kind, input) }, null);
        // 去重：模型追问后用户答复「确认/是的」时可能重复 create 一次；同设备同名同时间
        // 同内容同重复配置的未删除条目已存在时直接返回已有，不再新增第二条。
        const hit = d.reminders.find((r) => !r.deletedAt && sameReminder(r, item));
        if (hit) {
            log(`已有相同${item.kind === 'alarm' ? '闹钟' : '提醒'}「${hit.name}」${hit.at}，不重复创建`);
            return { ...decorate(hit), deduped: true };
        }
        // id 防碰撞
        while (d.reminders.some((r) => r.id === item.id)) item.id = makeId(item.kind);
        d.reminders.push(item);
        save(d);
        log(`新建${item.kind === 'alarm' ? '闹钟' : '提醒'}「${item.name}」${item.at}${item.ringId ? ' ring=' + item.ringId : ''}`);
        return decorate(item);
    }

    function update(id, src) {
        const d = data();
        const idx = d.reminders.findIndex((r) => r.id === id && !r.deletedAt);
        if (idx < 0) throw new Error('提醒/闹钟不存在');
        const existing = d.reminders[idx];
        const input = src && typeof src === 'object' ? src : {};
        // 合并原条目：语音 update 常只带时间/文案，未传字段（铃声/重复周期/设备等）必须保留。
        const withRing = { ...existing, ...input, kind: existing.kind,
            ringId: pickRingId(d, existing.kind, input, existing.ringId) };
        const merged = normalizeReminder(withRing, existing);
        d.reminders[idx] = merged;
        save(d);
        log(`更新提醒「${merged.name}」`);
        return decorate(merged);
    }

    function remove(id) {
        const d = data();
        const item = d.reminders.find((r) => r.id === id && !r.deletedAt);
        if (!item) throw new Error('提醒/闹钟不存在');
        item.deletedAt = Date.now();
        save(d);
        log(`删除提醒「${item.name}」`);
        return { id };
    }

    function setEnabled(id, enabled) {
        const d = data();
        const item = d.reminders.find((r) => r.id === id && !r.deletedAt);
        if (!item) throw new Error('提醒/闹钟不存在');
        item.enabled = enabled === true || enabled === 'true';
        item.updatedAt = Date.now();
        if (item.enabled) item.nextAt = computeNextAt(item);
        save(d);
        return { id, enabled: item.enabled };
    }

    /** 跳过本次：记当日当时分钟的 key，shouldFire 会压掉这一次。 */
    function skipOnce(id) {
        const d = data();
        const item = d.reminders.find((r) => r.id === id && !r.deletedAt);
        if (!item) throw new Error('提醒/闹钟不存在');
        item.lastSkipAt = Date.now();
        item.nextAt = computeNextAt(item);
        save(d);
        return { id, skippedAt: item.lastSkipAt };
    }

    // ---- 铃声库 ----
    function ringList(kind) {
        const d = data();
        return (RING_KINDS.has(kind) ? d.rings[kind] : []);
    }
    function addRing(kind, ring) {
        if (!RING_KINDS.has(kind)) throw new Error('铃声分组无效');
        const d = data();
        if (d.rings[kind].length >= MAX_RINGS_PER_KIND) throw new Error('铃声数量已达上限');
        const item = {
            id: String(ring.id || '').trim().slice(0, 64),
            name: String(ring.name || '铃声').trim().replace(/[|\r\n]/g, ' ').slice(0, MAX_NAME_LEN),
            url: String(ring.url || '').trim(),
            size: clampInt(ring.size, 0, 100 * 1024 * 1024, 0),
            durationMs: clampInt(ring.durationMs, 0, 15 * 60 * 1000, 0),
            createdAt: Date.now(),
        };
        if (!item.id || !item.url) throw new Error('铃声 id/url 缺失');
        d.rings[kind].push(item);
        save(d);
        return item;
    }
    function removeRing(kind, id) {
        if (!RING_KINDS.has(kind)) throw new Error('铃声分组无效');
        const d = data();
        const idx = d.rings[kind].findIndex((r) => r.id === id);
        if (idx < 0) throw new Error('铃声不存在');
        const [gone] = d.rings[kind].splice(idx, 1);
        // 引用该铃声的提醒/闹钟解除绑定，避免指向空 id
        for (const r of d.reminders) if (r.ringId === id) r.ringId = '';
        save(d);
        return { id: gone.id };
    }

    function writeResult(id, result) {
        const d = data();
        const item = d.reminders.find((r) => r.id === id);
        if (!item) return;
        const ok = !(result && result.ok === false);
        const trial = !!(result && result.trial);
        item.lastFiredAt = Date.now();
        item.lastResult = ok ? 'ok' : 'failed';
        // 一次性提醒/闹钟真正到点响过之后自动停用，避免开关仍亮着让人以为还会再响。
        // 试播（trial）不算完成，不能把还没到点的一次性提醒提前停用。
        if (ok && !trial && item.repeatMode === 'once') item.enabled = false;
        item.nextAt = computeNextAt(item);
        save(d);
    }

    function getSettings() {
        return { ...data().settings };
    }
    function setSettings(patch) {
        const d = data();
        const src = patch && typeof patch === 'object' ? patch : {};
        if (Object.prototype.hasOwnProperty.call(src, 'stopMode')) {
            if (!['any_key', 'assigned_key', 'auto'].includes(src.stopMode)) throw new Error('停止方式无效');
            d.settings.stopMode = src.stopMode;
        }
        save(d);
        return { ...d.settings };
    }

    return {
        file, load, save, list, find, create, update, remove, setEnabled, skipOnce,
        ringList, addRing, removeRing, writeResult, getSettings, setSettings,
        // 供 admin.js 调度器调用：返回本分钟应触发的条目
        due(now = new Date()) {
            prune();
            const d = data();
            return d.reminders.filter((r) => !r.deletedAt && shouldFire(r, now, ''));
        },
        shouldFire,
        playSpec: (item) => playSpec(item, data().settings.stopMode),
        // 直接给语音侧用：按设备列出该设备可管理的提醒/闹钟
        listForDevice(deviceId) {
            return this.list().filter((r) => !deviceId || !r.deviceId || r.deviceId === deviceId);
        },
    };
}

module.exports = {
    createRemindersStore,
    normalizeReminder,
    shouldFire,
    computeNextAt,
    playSpec,
    clockKey,
    weekdayOf,
    dateKeyOf,
    validAt,
    validDays,
    HHMM_RE,
    WEEKDAYS,
    RING_KINDS,
};
