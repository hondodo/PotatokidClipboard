'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ID = /^[a-f0-9]{24}$/;
const uid = () => crypto.randomBytes(12).toString('hex');
// 与 esp_audio_transcode.js 的 OUTPUT_BITRATE='96k' 对应：96kbps = 12000 字节/秒 = 12 字节/毫秒
const MP3_BYTES_PER_MS = 12;

// MP3 断点续播的帧对齐。只判 0xFF + 0xE0 掩码会把帧内数据里的 FF FF 当成同步字
// （现场：pos=184616ms 命中 ffffff5c，设备侧 minimp3 从非帧边界起解，0 帧输出 → 续播无声），
// 所以这里严格校验 Layer III 帧头，并用帧长验证下一帧也是同步字。
const MP3_BITRATES = {
    1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], // MPEG1 Layer3
    2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]       // MPEG2/2.5 Layer3
};
const MP3_SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** 返回 buf[i] 处 MP3 帧的字节长度；不是合法 Layer III 帧头返回 0。 */
function mp3FrameLen(buf, i, end) {
    if (i + 4 > end || buf[i] !== 0xFF) return 0;
    const b1 = buf[i + 1], b2 = buf[i + 2];
    if ((b1 & 0xE0) !== 0xE0) return 0;
    const version = (b1 >> 3) & 3;            // 0=MPEG2.5 1=保留 2=MPEG2 3=MPEG1
    if (version === 1) return 0;
    if (((b1 >> 1) & 3) !== 1) return 0;      // 只接受 Layer III
    const bitrateIdx = b2 >> 4, rateIdx = (b2 >> 2) & 3;
    if (bitrateIdx === 0 || bitrateIdx === 15 || rateIdx === 3) return 0;
    if ((buf[i + 3] & 3) === 2) return 0;     // emphasis 保留值
    const mpeg1 = version === 3;
    const kbps = MP3_BITRATES[mpeg1 ? 1 : 2][bitrateIdx];
    const rate = MP3_SAMPLE_RATES[version][rateIdx];
    const len = Math.floor((mpeg1 ? 144000 : 72000) * kbps / rate) + ((b2 >> 1) & 1);
    return len > 4 ? len : 0;
}

/** 从 start 起向后找第一个「真实的」MP3 帧边界（校验帧头 + 下一帧同步）。 */
function alignToMp3Frame(filePath, start, size) {
    const PROBE = 65536;
    const fd = fs.openSync(filePath, 'r');
    try {
        const probe = Buffer.alloc(PROBE + 4);
        const n = fs.readSync(fd, probe, 0, probe.length, start);
        let loose = -1;
        for (let i = 0; i + 4 <= n; i++) {
            const len = mp3FrameLen(probe, i, n);
            if (!len) continue;
            if (loose < 0) loose = i;
            const next = i + len;
            if (next + 4 > n) { if (start + next >= size) return start + i; continue; }
            if (mp3FrameLen(probe, next, n)) return start + i;
        }
        return loose > 0 ? start + loose : start;
    } finally { fs.closeSync(fd); }
}

// music 载荷的白名单字段（必须与 normalize 的校验一致）。
const MUSIC_KEYS = ['op', 'source', 'id', 'order', 'repeat', 'limit', 'excludeTracks', 'excludePlaylists'];
// 定时语义字段混进 music，说明用户要的是「定时/限时播放」，绝不能静默丢弃后变成立即播放。
const MUSIC_SCHEDULE_KEYS = ['afterMin', 'durationMin', 'schedule', 'at', 'time', 'date', 'days', 'anchorDate', 'intervalWeeks', 'delayMin', 'stopAfterMin'];
// 显式指向设备的字段：只允许当前提问主机（由服务端注入）；指向别台设备必须让模型重写，不能悄悄改成本机。
const MUSIC_DEVICE_KEYS = ['deviceId', 'machineId', 'targetDeviceId'];
const MUSIC_TARGET_KEYS = ['target', 'device', 'speaker', 'room', 'host'];
// 整条指令信封被塞进 music 字段时用于解包（{"intent":"music","say":...,"music":{...}}）。
const MUSIC_ENVELOPE_KEYS = ['intent', 'say', 'music', 'listenNext', 'endConversation'];

function musicFieldError(fields) {
    // 报错带上具体字段名：后台诊断与模型重写都靠它定位多写了哪个键。
    const error = new Error('音乐指令不允许目标设备或额外参数：' + fields.join('、'));
    error.invalidFields = fields.map(k => '$.' + k);
    return error;
}

// 只做「分类」，不改变 normalize 的严格校验（normalize 仍然拒绝一切白名单外字段）：
// - 返回 { ok, command, dropped, conflicts, reason }；
// - command：只含白名单键的载荷；
// - dropped：无害多余键（say/name/url/当前主机 deviceId/零值占位等），执行前丢弃并记日志；
// - conflicts：带定时语义或指向其他设备的字段，必须让模型重写（改走 playback_schedule 或澄清），绝不静默忽略。
function sanitizeMusicCommand(input, opts = {}) {
    const deviceId = opts.deviceId ? String(opts.deviceId) : '';
    const dropped = [], conflicts = [];
    let source = input;
    if (input && typeof input === 'object' && !Array.isArray(input) && input.music && typeof input.music === 'object' && !Array.isArray(input.music)
        && Object.keys(input).every(k => MUSIC_ENVELOPE_KEYS.includes(k))) {
        dropped.push(...Object.keys(input));
        source = input.music;
    }
    if (!source || typeof source !== 'object' || Array.isArray(source)) return { ok: false, command: source, dropped, conflicts, reason: 'invalid' };
    const command = {};
    for (const [key, value] of Object.entries(source)) {
        if (MUSIC_KEYS.includes(key)) {
            // 显式 null/空串占位（limit:null 等）不能进 normalize（会因类型校验被拒），按「没填」丢弃。
            if (key !== 'op' && (value === undefined || value === null || value === '')) dropped.push(key);
            else command[key] = value;
            continue;
        }
        if (value === undefined || value === null || value === '') { dropped.push(key); continue; }
        if (MUSIC_SCHEDULE_KEYS.includes(key)) {
            // 0 是「没有限时」的占位值，丢弃不改变语义；非 0 表示确实要定时。
            if ((key === 'durationMin' || key === 'afterMin' || key === 'delayMin' || key === 'stopAfterMin') && value === 0) dropped.push(key);
            else conflicts.push(key);
            continue;
        }
        if (MUSIC_DEVICE_KEYS.includes(key)) {
            if (key === 'deviceId' && deviceId && String(value) === deviceId) dropped.push(key);
            else conflicts.push(key);
            continue;
        }
        // 指向其他设备的嵌套对象（如 "target":{"deviceId":"esp2"}）不能当无害键丢掉。
        if (MUSIC_TARGET_KEYS.includes(key) && value && typeof value === 'object') conflicts.push(key);
        else dropped.push(key);
    }
    if (command.op !== undefined && command.op !== 'play') {
        // next/previous/stop/pause/resume 只接受 op；即便多写的是白名单字段（id/repeat 等）也不能悄悄改语义，
        // 交给模型重写；仍不改则走 normalize 的「控制指令只允许 op 字段」拒绝。
        const extra = Object.keys(command).filter(k => k !== 'op');
        if (extra.length) { for (const k of extra) delete command[k]; conflicts.push(...extra); }
    }
    return { ok: conflicts.length === 0, command, dropped, conflicts };
}

async function identifyMusic(buffer, filename) {
    const warnings = [];
    let common = {};
    try {
        const { parseBuffer } = await import('music-metadata');
        const result = await parseBuffer(buffer, { path: filename, size: buffer.length }, { skipCovers: true, duration: false });
        common = result.common || {};
        for (const warning of (result.quality?.warnings || []).slice(0, 10)) {
            warnings.push('标签结构提示（不代表文字有误）：' + String(warning.message || '解析器未提供详情').slice(0, 300));
        }
    } catch (_) { warnings.push('未能读取音频标签，已使用文件名'); }
    const clean = value => String(value || '').replace(/\u0000/g, '').trim().slice(0, 80);
    const stem = clean(path.basename(filename || '未命名').replace(/\.[^.]+$/, ''));
    const parts = stem.split(/\s+-\s+/);
    const fallback = { name: parts.length === 2 ? parts[1] : stem, artist: parts.length === 2 ? parts[0] : '', album: '' };
    const fields = { name: common.title, artist: common.artist || common.artists?.join(' / '), album: common.album };
    const sources = {}, value = {};
    for (const key of ['name', 'artist', 'album']) {
        const text = clean(fields[key]);
        const suspicious = /[\uFFFD\u0001-\u0008\u000B\u000C\u000E-\u001F]/.test(text);
        if (suspicious) warnings.push(`${key === 'name' ? '歌曲名' : key === 'artist' ? '歌手' : '专辑'}标签可能乱码，请手动核对`);
        value[key] = text && !suspicious ? text : fallback[key];
        sources[key] = text && !suspicious ? 'tag' : fallback[key] ? 'filename' : 'empty';
    }
    return { ...value, metadataSources: sources, metadataWarnings: warnings };
}

// Independent of transport: all playback targets are supplied by the trusted caller,
// never by the model or an action's payload. Grants apply to live playlist membership.
function createMusicService({ read, write, machineOf, fileExists = () => true, stationOf = null, stations = null, readSessions = () => null, writeSessions = () => {}, onManualStop = () => {}, onCommandReady = () => {} }) {
    const stored = readSessions();
    if (stored != null && (stored.version !== 1 || !Array.isArray(stored.sessions) || stored.sessions.some(row =>
        !Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !row[1] ||
        !Array.isArray(row[1].queue) || !row[1].cmd || typeof row[1].job !== 'string') ||
        (stored.scheduleReceipts !== undefined && (!Array.isArray(stored.scheduleReceipts) ||
            stored.scheduleReceipts.some(row => !Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !row[1]))))) {
        throw new Error('音乐会话存储损坏');
    }
    const sessions = new Map(stored ? stored.sessions : []);
    const scheduleReceipts = new Map(stored?.scheduleReceipts || []);
    // Persist before returning a command to a poller; roll back memory on storage failure.
    function durable(fn) {
        return (...args) => {
            const before = JSON.stringify([...sessions]);
            const beforeReceipts = JSON.stringify([...scheduleReceipts]);
            try {
                const result = fn(...args);
                const after = JSON.stringify([...sessions]);
                if (after !== before || beforeReceipts !== JSON.stringify([...scheduleReceipts])) {
                    writeSessions({ version: 1, sessions: JSON.parse(after), scheduleReceipts: [...scheduleReceipts] });
                }
                return result;
            } catch (error) {
                sessions.clear();
                for (const [id, session] of JSON.parse(before)) sessions.set(id, session);
                scheduleReceipts.clear();
                for (const [id, receipt] of JSON.parse(beforeReceipts)) scheduleReceipts.set(id, receipt);
                throw error;
            }
        };
    }
    const db = () => read() || { tracks: [], playlists: [], grants: {} };
    function host(id) {
        const m = machineOf(id);
        if (!m || !/^esp/i.test(id) || (m.role || (m.espCfg || {}).role) === 'slave') throw new Error('仅支持本机 ESP 主机播放');
    }
    function catalog(deviceId) {
        host(deviceId);
        const d = db(), g = d.grants[deviceId] || { tracks: [], playlists: [] };
        const playlists = d.playlists.filter(p => g.playlists.includes(p.id));
        const allowed = new Set([...g.tracks, ...playlists.flatMap(p => p.tracks)]);
        return { tracks: d.tracks.filter(t => allowed.has(t.id) && fileExists(t.id)).map(({ id, name, artist, aliases }) => ({ id, name, artist, aliases })),
            playlists: playlists.map(({ id, name }) => ({ id, name })) };
    }
    // 按需目录检索：只在本机已授权且文件存在的曲目里筛，绝不扩大授权边界。
    // query: { keywords?: string[], playlist?: string|id }，也接受字符串/数组简写。
    // 上限由后台配置传入，5~100 钳制；返回曲目按「精确 > 名称/别名包含 > 歌手包含」排序。
    function lookup(deviceId, query, limit = 20) {
        const c = catalog(deviceId);
        const max = Math.min(100, Math.max(5, Math.floor(Number(limit) || 20)));
        const q = (query && typeof query === 'object' && !Array.isArray(query)) ? query : { keywords: query };
        const raw = Array.isArray(q.keywords) ? q.keywords : (q.keywords ? [q.keywords] : []);
        const keywords = raw.map(k => String(k || '').trim().toLowerCase()).filter(Boolean).slice(0, 8);
        const playlistName = String(q.playlist || '').trim().toLowerCase();
        const playlist = playlistName ? c.playlists.find(p => p.name.toLowerCase() === playlistName || p.id === q.playlist) : null;
        let scoped = c.tracks;
        if (playlist) {
            const members = new Set((db().playlists.find(p => p.id === playlist.id)?.tracks) || []);
            scoped = c.tracks.filter(t => members.has(t.id));
        }
        const score = (t) => {
            const name = String(t.name || '').toLowerCase();
            const artist = String(t.artist || '').toLowerCase();
            const aliases = String(t.aliases || '').toLowerCase();
            let best = 0;
            for (const k of keywords) {
                if (name === k || aliases === k) best = Math.max(best, 4);
                else if (name.includes(k) || aliases.includes(k)) best = Math.max(best, 3);
                else if (artist.includes(k)) best = Math.max(best, 2);
                else if (k.includes(name) && name.length >= 2) best = Math.max(best, 1);
            }
            return best;
        };
        if (!keywords.length) {
            return { tracks: [], playlists: c.playlists, limit: max, total: scoped.length, truncated: false,
                playlist: playlist ? { id: playlist.id, name: playlist.name } : null };
        }
        const ranked = scoped.map(t => ({ t, s: score(t) })).filter(x => x.s > 0)
            .sort((a, b) => b.s - a.s || String(a.t.name).localeCompare(String(b.t.name), 'zh-CN'));
        return { tracks: ranked.slice(0, max).map(x => x.t), playlists: c.playlists,
            limit: max, total: ranked.length, truncated: ranked.length > max,
            playlist: playlist ? { id: playlist.id, name: playlist.name } : null };
    }
    function normalize(input) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('音乐指令无效');
        const invalidFields = Object.keys(input).filter(k => !MUSIC_KEYS.includes(k));
        if (invalidFields.length) throw musicFieldError(invalidFields);
        const op = input.op;
        // toggle＝按键「开始/暂停」（电台为开始/停止）：首次按下要能直接开播，
        // 所以和 play 共用目标字段校验；后续按下由 execute 按当前会话翻译成暂停/继续/停止。
        if (!['play', 'toggle', 'next', 'previous', 'stop', 'pause', 'resume'].includes(op)) throw new Error('不支持的音乐操作');
        if (op !== 'play' && op !== 'toggle') {
            const extra = Object.keys(input).filter(k => k !== 'op');
            if (extra.length) {
                const error = new Error('控制指令只允许 op 字段，多写了：' + extra.join('、'));
                error.invalidFields = extra.map(k => '$.' + k);
                throw error;
            }
            return { op };
        }
        if (op === 'toggle' && !input.source) throw new Error('「开始/暂停」需要绑定歌曲、列表或电台');
        const { source, id = '', order = 'sequential', repeat = 'none' } = input;
        // radio=电台：id 是电台 ID（同样 24hex），URL 由服务端电台目录提供，不接受设备/模型传入 URL。
        if (!['track', 'playlist', 'all', 'radio'].includes(source) || (source !== 'all' && !ID.test(id))) throw new Error('请选择歌曲、列表或电台');
        if (!['sequential', 'shuffle'].includes(order) || !['none', 'one', 'all'].includes(repeat)) throw new Error('播放模式无效');
        if (source === 'track' && (order !== 'sequential' || repeat === 'all')) throw new Error('单曲不支持列表模式');
        if (source === 'all' && id) throw new Error('全部授权歌曲不能指定其他目标');
        if (source === 'radio' && (order !== 'sequential' || repeat !== 'none' || input.limit !== undefined ||
            (input.excludeTracks || []).length || (input.excludePlaylists || []).length)) throw new Error('电台播放不支持列表模式或排除条件');
        if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 1000)) throw new Error('播放数量必须是1至1000的整数');
        if (source === 'track' && input.limit !== undefined && input.limit !== 1) throw new Error('指定单曲只能播放一首');
        if (input.limit !== undefined && repeat !== 'none') throw new Error('限定首数时不能同时循环播放');
        const exclusions = {};
        for (const key of ['excludeTracks', 'excludePlaylists']) {
            if (input[key] === undefined) continue;
            if (!Array.isArray(input[key]) || input[key].length > 1000 || input[key].some(v => typeof v !== 'string' || !ID.test(v))) throw new Error('排除条件必须是有效歌曲或歌单ID数组');
            exclusions[key] = [...new Set(input[key])];
        }
        return { op, source, id, order, repeat, ...(input.limit === undefined ? {} : { limit: input.limit }), ...exclusions };
    }
    function excludedTracks(cmd, d) {
        return new Set([...(cmd.excludeTracks || []), ...d.playlists.filter(p => (cmd.excludePlaylists || []).includes(p.id)).flatMap(p => p.tracks)]);
    }
    function plan(deviceId, input, origin = 'voice') {
        host(deviceId);
        const cmd = normalize(input), d = db();
        if (cmd.op !== 'play') {
            const s = sessions.get(deviceId);
            if (!s || s.stopped) {
                const error = new Error('本机没有音乐队列');
                error.code = 'NO_MUSIC_QUEUE';
                throw error;
            }
            if (origin === 'voice') {
                const c = catalog(deviceId);
                if (!c.tracks.length) throw new Error('本机未授权音乐播放');
                if (cmd.op !== 'stop') {
                    // A button-created queue must not become a back door for voice playback.
                    if (s.cmd.source === 'playlist' && !c.playlists.some(p => p.id === s.cmd.id)) throw new Error('当前列表未授权语音控制');
                    if (s.cmd.source === 'track' && !c.tracks.some(t => t.id === s.cmd.id)) throw new Error('当前歌曲未授权语音控制');
                }
            }
            return { cmd, tracks: [], name: '' };
        }
        const allowed = origin === 'voice' ? catalog(deviceId) : d;
        if ((cmd.excludeTracks || []).some(id => !allowed.tracks.some(t => t.id === id)) ||
            (cmd.excludePlaylists || []).some(id => !allowed.playlists.some(p => p.id === id))) throw new Error('排除目标不存在或未授权');
        let tracks, name;
        if (cmd.source === 'radio') {
            if (!stationOf) throw new Error('电台功能未启用');
            const st = stationOf(cmd.id);
            if (!st || st.enabled === false) throw new Error('电台不存在或已停用');
            if (st.sourceType === 'linked' && st.linkState?.status !== 'ok') throw new Error(st.linkState?.message || '电台关联无法确认');
            // 语音必须命中电台的主机授权；后台/按键绑定（非 voice）不受限。
            if (origin === 'voice' && Array.isArray(st.grants) && st.grants.length > 0 && !st.grants.includes(deviceId)) throw new Error('本机未授权该电台');
            tracks = [cmd.id]; name = st.name;   // 电台按单曲队列走，复用全部暂停/恢复/打断状态机
        } else if (cmd.source === 'track') {
            const track = allowed.tracks.find(t => t.id === cmd.id);
            if (!track) throw new Error('歌曲不存在或未授权');
            tracks = [track.id]; name = track.name;
        } else if (cmd.source === 'playlist') {
            const playlist = allowed.playlists.find(p => p.id === cmd.id);
            if (!playlist) throw new Error('列表不存在或未授权');
            tracks = d.playlists.find(p => p.id === cmd.id).tracks.slice(); name = playlist.name;
        } else {
            if (origin !== 'voice') throw new Error('按钮必须明确绑定歌曲或列表');
            tracks = allowed.tracks.map(t => t.id); name = '已授权音乐';
        }
        if (cmd.source === 'radio') {
            // 电台曲目不在曲库、无本地文件，跳过曲库/文件校验；授权在 stationOf 层按设备判定。
            tracks = [...new Set(tracks)];
        } else {
            tracks = tracks.filter(id => d.tracks.some(t => t.id === id) && fileExists(id));
        }
        if (!tracks.length) throw new Error('没有可播放的歌曲');
        const excluded = excludedTracks(cmd, d);
        tracks = [...new Set(tracks)].filter(id => !excluded.has(id));
        return { cmd, tracks, name };
    }
    function eligible(deviceId, s, id) {
        if (s.cmd.source === 'radio') {
            // 电台：目录仍在且启用（且 voice 来源仍授权）才继续；视频频道/删除的台会自然停。
            if (!stationOf) return false;
            const st = stationOf(id);
            if (!st || st.enabled === false || !st.url) return false;
            if (st.sourceType === 'linked' && st.linkState?.status !== 'ok') return false;
            if (s.origin === 'voice' && Array.isArray(st.grants) && st.grants.length > 0 && !st.grants.includes(deviceId)) return false;
            return true;
        }
        const d = db();
        if (!d.tracks.some(t => t.id === id) || !fileExists(id) || excludedTracks(s.cmd, d).has(id)) return false;
        // If an excluded playlist disappears, fail closed rather than forget its membership.
        if ((s.cmd.excludePlaylists || []).some(id => !d.playlists.some(p => p.id === id))) return false;
        if (s.cmd.source === 'playlist' && !d.playlists.some(p => p.id === s.cmd.id && p.tracks.includes(id))) return false;
        if (s.origin === 'voice') {
            const c = catalog(deviceId);
            if (s.cmd.source === 'playlist' && !c.playlists.some(p => p.id === s.cmd.id)) return false;
            return c.tracks.some(t => t.id === id);
        }
        return true;
    }
    // 「按键绑定的目标」是否就是此刻正在放的那个：是才做暂停/停止，否则按换歌/换台处理。
    function sameTarget(s, cmd) {
        if (s.cmd.source !== cmd.source) return false;
        if (cmd.source === 'all') return true;
        if (cmd.source === 'radio') return s.queue[s.index] === cmd.id;
        return s.cmd.id === cmd.id;
    }
    // 「上一个 / 下一个电台」：按电台目录顺序切台（到头循环），不在单台队列里空转。
    // 返回 { station } 表示切到该台；{ same: true } 表示只有这一个可用台；null 表示不归电台切换管。
    function radioStep(deviceId, op, origin) {
        if (!stations) return null;
        const s = sessions.get(deviceId);
        // 最近一次放的是音乐：哪怕已经停止，也归音乐的上一首/下一首管，
        // 不能因为「停止＝空闲」就跳到电台（现场：音乐停止后按下一首直接开了电台）。
        if (s && s.cmd.source !== 'radio') return null;
        let list = stations().filter(st => st && st.enabled !== false && st.url &&
            !(st.sourceType === 'linked' && st.linkState && st.linkState.status !== 'ok'));
        if (origin === 'voice') {
            list = list.filter(st => !Array.isArray(st.grants) || !st.grants.length || st.grants.includes(deviceId));
        }
        if (!list.length) return null;
        if (!s || s.stopped) {
            // 按键在空闲时也要有反应：下一个从列表第一个开始，上一个从最后一个开始。
            // 语音没上下文时不擅自开台，仍由 plan 报「本机没有音乐队列」。
            if (origin === 'voice') return null;
            return { station: op === 'next' ? list[0] : list[list.length - 1] };
        }
        const cur = s.queue[s.index];
        const idx = list.findIndex(st => st.id === cur);
        if (idx < 0) return { station: op === 'next' ? list[0] : list[list.length - 1] };
        const next = list[(idx + (op === 'next' ? 1 : list.length - 1)) % list.length];
        if (next.id === cur) return { same: true };
        return { station: next };
    }
    function select(deviceId, s, step) {
        for (let n = 0; n < s.queue.length; n++) {
            s.index += step;
            if (s.index < 0 || s.index >= s.queue.length) {
                if (s.cmd.repeat !== 'all') { s.stopped = true; break; }
                s.index = (s.index + s.queue.length) % s.queue.length;
            }
            if (eligible(deviceId, s, s.queue[s.index])) { s.job = uid(); return; }
            if (step === 0) step = 1;
        }
        s.stopped = true; s.job = uid();
    }
    function preview(deviceId, input, origin = 'voice') {
        const p = plan(deviceId, input, origin), queue = p.tracks.slice();
        if (p.cmd.order === 'shuffle') for (let i = queue.length - 1; i > 0; i--) {
            const j = crypto.randomInt(i + 1); [queue[i], queue[j]] = [queue[j], queue[i]];
        }
        const selected = queue.slice(0, p.cmd.limit ?? queue.length);
        const d = db();
        return { ...p, tracks: selected, candidateTracks: p.tracks, candidateCount: p.tracks.length, playCount: selected.length,
            songs: selected.map(id => {
                if (p.cmd.source === 'radio') { const st = stationOf && stationOf(id); return { id, name: st ? st.name : '', artist: '' }; }
                const t = d.tracks.find(t => t.id === id); return { id, name: t.name, artist: t.artist || '' };
            }) };
    }
    function execute(deviceId, input, origin = 'voice', prepared = null) {
        // 按键「开始/暂停」与「上一个/下一个电台」必须先看当前会话，才能把一条指令
        // 翻译成真正要执行的 play/pause/resume/stop；这一步不改变语音指令的严格校验。
        const pre = normalize(input);
        if (pre.op === 'toggle') {
            const s = sessions.get(deviceId);
            // 电台是「开始/停止」：只要当前在放电台，这个键就是停止，不看它绑的是哪个台。
            // 否则用「下一个/上一个电台」换台后，再按开始/停止会跳回绑定台而不是停下。
            if (s && !s.stopped && (sameTarget(s, pre) || (pre.source === 'radio' && s.cmd.source === 'radio'))) {
                if (s.cmd.source === 'radio') return execute(deviceId, { op: 'stop' }, origin);
                return execute(deviceId, { op: s.paused && s.pausedBy === 'user' ? 'resume' : 'pause' }, origin);
            }
            // 没在放 / 放的是别的目标：直接开播本键绑定的目标（换台、换歌都算「开始」）。
            return execute(deviceId, { op: 'play', source: pre.source, id: pre.id, order: pre.order, repeat: pre.repeat,
                ...(pre.limit === undefined ? {} : { limit: pre.limit }),
                ...(pre.excludeTracks ? { excludeTracks: pre.excludeTracks } : {}),
                ...(pre.excludePlaylists ? { excludePlaylists: pre.excludePlaylists } : {}) }, origin, prepared);
        }
        if (pre.op === 'next' || pre.op === 'previous') {
            const cur = sessions.get(deviceId);
            // 音乐已停止（常见于列表第一首按了上一首）：上一首/下一首都先把同一队列重新放起来，
            // 不能因为会话已停止就被当成空闲去开电台。语音仍保持原有的报错，避免误开音乐。
            if (cur && cur.stopped && cur.cmd.source !== 'radio' && origin !== 'voice') {
                const { op: _ignored, ...target } = cur.cmd;
                return execute(deviceId, { op: 'play', ...target }, origin);
            }
            const step = radioStep(deviceId, pre.op, origin);
            if (step && step.same) {
                return { ok: true, name: '', op: pre.op, count: 0, stopped: false, message: '只有一个可用电台',
                    excludeTracks: [], excludePlaylists: [] };
            }
            if (step && step.station) {
                const result = execute(deviceId, { op: 'play', source: 'radio', id: step.station.id }, origin);
                if (!result.stopped) result.message = '正在切换电台：' + result.name;
                return result;
            }
        }
        const p = plan(deviceId, input, origin);
        if (prepared && (JSON.stringify(prepared.cmd) !== JSON.stringify(p.cmd) || JSON.stringify(prepared.candidateTracks) !== JSON.stringify(p.tracks))) throw new Error('授权或候选歌曲已变化，请重新解析');
        let s = sessions.get(deviceId);
        let resumedFromPause = false;
        if (p.cmd.op === 'play') {
            const selected = prepared || preview(deviceId, input, origin);
            const queue = selected.tracks.slice();
            if (new Set(queue).size !== queue.length || queue.some(id => !p.tracks.includes(id)) || queue.length !== Math.min(p.cmd.limit ?? p.tracks.length, p.tracks.length)) throw new Error('预览队列无效，请重新解析');
            s = { cmd: p.cmd, queue, origin, index: 0, job: uid(), stopped: false, name: p.name, paused: false, pausedBy: '', posMs: 0, pausePending: false, resumePending: false };
            sessions.set(deviceId, s); select(deviceId, s, 0);
        } else if (p.cmd.op === 'stop') {
            s.stopped = true; s.paused = false; s.pausedBy = ''; s.pausePending = false; s.resumePending = false; s.posMs = 0; s.job = uid();
        } else if (p.cmd.op === 'pause') {
            // 暂停：保留队列与当前曲目。设备可能正在播（需要它上报断点位置），也可能已被打断暂停
            //（此时设备可能已自动续播，仍需下发 pause 让它停下并回报断点）；已停稳的重复暂停幂等。
            if (s.paused && s.pausedBy === 'user' && !s.pausePending) { /* 已停稳，幂等 */ }
            else { s.paused = true; s.pausedBy = 'user'; s.pausePending = true; }
        } else if (p.cmd.op === 'resume') {
            if (s.paused) {
                const stillPlaying = s.pausePending;   // 设备尚未真正停下：从当前曲开头重播
                s.paused = false; s.pausedBy = ''; s.pausePending = false;
                if (stillPlaying) s.posMs = 0;
                s.resumePending = true;
                s.job = uid();
                resumedFromPause = true;
            }
        } else {
            const previousTrack = s.queue[s.index];
            // Voice control must keep enforcing live grants, even for a button-created queue.
            if (origin === 'voice') s.origin = 'voice';
            s.paused = false; s.pausedBy = ''; s.pausePending = false; s.resumePending = false; s.posMs = 0;
            select(deviceId, s, p.cmd.op === 'next' ? 1 : -1);
            // Explicit next is not natural completion: at the end, choose a different
            // song from the original live source. Never expand natural playback limits.
            if (p.cmd.op === 'next' && s.stopped) {
                let candidates = [];
                try { candidates = plan(deviceId, s.cmd, s.origin).tracks.filter(id => id !== previousTrack); }
                catch (_) { /* Deleted/revoked/empty source stays stopped. */ }
                if (candidates.length) {
                    const id = candidates[s.cmd.order === 'shuffle' ? crypto.randomInt(candidates.length) : 0];
                    s.queue = [id]; s.index = 0; s.stopped = false;
                    select(deviceId, s, 0);
                }
            }
        }
        delete s.schedulePending;
        const message = s.stopped
            ? (p.cmd.op === 'stop' ? '音乐已停止' : p.cmd.op === 'play' ? '排除后没有可播放的歌曲' : p.cmd.op === 'previous' ? '没有上一首可播放的歌曲' : '没有其他可播放的歌曲')
            : p.cmd.op === 'pause' ? '音乐已暂停'
            : p.cmd.op === 'resume' ? (resumedFromPause ? '继续播放：' + s.name : '音乐正在播放')
            : p.cmd.op === 'play' ? (p.cmd.limit && s.queue.length < p.cmd.limit ? '符合条件的歌曲只有' + s.queue.length + '首，已提交播放' : '已提交播放：' + s.name) : '正在切换歌曲';
        return { ok: true, name: s.name, op: p.cmd.op, count: s.queue.length, stopped: s.stopped, message,
            excludeTracks: s.cmd.excludeTracks || [], excludePlaylists: s.cmd.excludePlaylists || [] };
    }
    function current(deviceId) {
        host(deviceId);
        const s = sessions.get(deviceId);
        if (!s) return null;
        if (!s.stopped && !eligible(deviceId, s, s.queue[s.index])) {
            s.paused = false; s.pausedBy = ''; s.pausePending = false; s.posMs = 0;
            select(deviceId, s, 1);
        }
        return { job: s.job, stopped: s.stopped, trackId: s.stopped ? '' : s.queue[s.index], name: s.name, source: s.cmd.source,
            paused: !!s.paused, pausedBy: s.pausedBy || '', pausePending: !!s.pausePending, resumePending: !!s.resumePending, posMs: s.posMs || 0 };
    }
    // 只读快照：本机此刻在播什么（屏幕显示 / 语音问答用），不推进队列、不改状态。
    // 与 current() 的区别：current() 是给固件轮询的逻辑状态（可能顺手跳过失效曲目），
    // 这里只描述「用户现在听到的是什么」，不确定就返回 null。
    function nowPlaying(deviceId) {
        const s = sessions.get(deviceId);
        if (!s || s.stopped) return null;
        const radio = s.cmd.source === 'radio';
        const trackId = s.queue[s.index] || '';
        const track = radio ? null : db().tracks.find(t => t.id === trackId);
        const station = radio && stationOf ? stationOf(trackId) : null;
        return {
            kind: radio ? 'radio' : 'music',
            source: s.cmd.source,
            trackId,
            title: String(radio ? ((station && station.name) || s.name || '') : ((track && track.name) || s.name || '')),
            // 歌单名单独给：卡片上「歌单·当前曲目」要能一起说清楚。
            listName: s.cmd.source === 'playlist' ? String(s.name || '') : '',
            // 只有用户主动暂停才算「已暂停」；被语音打断（pausedBy=interrupt）会自动续播，
            // 对外仍按播放中描述，避免问「在放什么」时答成「已经停了」。
            paused: !!s.paused && s.pausedBy === 'user',
            interruptPaused: !!s.paused && s.pausedBy === 'interrupt',
        };
    }
    function done(deviceId, job, ok) {
        const s = sessions.get(deviceId);
        if (!s || s.job !== job || s.stopped) return false;
        // Playback failures stop the queue: never create an endless retry loop.
        if (!ok) { s.stopped = true; s.paused = false; s.pausedBy = ''; s.pausePending = false; s.resumePending = false; s.posMs = 0; s.job = uid(); return true; }
        s.paused = false; s.pausedBy = ''; s.pausePending = false; s.resumePending = false; s.posMs = 0;
        select(deviceId, s, s.cmd.repeat === 'one' ? 0 : 1); return true;
    }
    // 设备上报：音乐被打断/被暂停时停下的位置（毫秒）。轮换 job 让下一次 pending 能以新指令下发 resume/pause。
    function paused(deviceId, job, posMs) {
        const s = sessions.get(deviceId);
        if (!s || s.stopped || s.job !== job) return false;
        const pos = Math.max(0, Math.round(Number(posMs) || 0));
        if (s.paused && s.pausedBy === 'user') {
            // 用户显式暂停：设备已停下，记录断点，等待“继续播放”
            if (!s.pausePending) return false;
            s.pausePending = false; s.resumePending = false; s.posMs = pos; s.job = uid();
        } else {
            // 被打断：保留自动续播；pending 会以新 job 下发 resume + posMs
            s.paused = true; s.pausedBy = 'interrupt'; s.pausePending = false; s.resumePending = false; s.posMs = pos; s.job = uid();
        }
        return true;
    }
    // 设备上报：已按 resume 指令开始续播（服务端据此退出 pausedBy=interrupt 状态）
    function resumed(deviceId, job) {
        const s = sessions.get(deviceId);
        if (!s || s.stopped || s.job !== job) return false;
        s.paused = false; s.pausedBy = ''; s.pausePending = false; s.resumePending = false; s.posMs = 0;
        return true;
    }
    function saveGrants(deviceId, input) {
        host(deviceId);
        const d = db(), value = { tracks: [], playlists: [] };
        for (const key of ['tracks', 'playlists']) {
            if (!Array.isArray(input[key])) throw new Error('授权格式无效');
            value[key] = [...new Set(input[key])];
            if (value[key].some(id => !d[key].some(v => v.id === id))) throw new Error('授权目标已删除，请刷新');
        }
        d.grants[deviceId] = value; write(d); return value;
    }
    function scheduleExecute(deviceId, input, origin, runId, parentRunId = null) {
        host(deviceId);
        if (typeof runId !== 'string' || !runId || runId.length > 160) throw new Error('调度执行ID无效');
        const receiptKey = deviceId + ':' + runId;
        if (scheduleReceipts.has(receiptKey)) return { ...scheduleReceipts.get(receiptKey), duplicate: true };
        const previous = sessions.get(deviceId);
        if (previous?.scheduleRunId === runId) return { job: previous.job, duplicate: true };
        const remember = result => {
            scheduleReceipts.set(receiptKey, result);
            return result;
        };
        const cmd = normalize(input);
        if (!['play', 'stop'].includes(cmd.op)) throw new Error('调度只支持播放或停止');
        // Duration stops follow a session, not its rotating per-track job.
        if (cmd.op === 'stop' && (!previous || previous.stopped || (parentRunId && previous.scheduleRunId !== parentRunId))) {
            return remember({ skipped: true, reason: '原播放会话已结束或被替换' });
        }
        execute(deviceId, cmd, origin);
        const session = sessions.get(deviceId);
        session.scheduleRunId = runId;
        session.schedulePending = true;
        return remember({ job: session.job });
    }
    function scheduleState(deviceId) {
        const s = sessions.get(deviceId);
        return s?.schedulePending ? { runId: s.scheduleRunId, job: s.job } : null;
    }
    function scheduleConfirm(deviceId, job) {
        const s = sessions.get(deviceId);
        if (!s || s.job !== job) return false;
        s.schedulePending = false; return true;
    }
    return { catalog, lookup, normalize, plan, preview, scheduleState, scheduleConfirm: durable(scheduleConfirm), execute: (...args) => {
        const result = durable(execute)(...args);
        if (args[1]?.op === 'stop') onManualStop(args[0]);
        try { onCommandReady(args[0], args[1], result); } catch (_) {}
        return result;
    }, current: durable(current), nowPlaying,
        done: durable(done), paused: durable(paused), resumed: durable(resumed),
        scheduleExecute: durable(scheduleExecute), saveGrants };
}

// multer/busboy 按 latin1 读取 multipart 的 filename；浏览器和 Node 客户端按 UTF-8 发送中文/日文文件名
// 时会变成「ä¸­æ–‡」这类乱码，导致按文件名匹配歌词全部落空。按 latin1->utf8 还原，仅在还原结果
// 无替换符/控制字符时采用，避免破坏本来就是合法 latin1 的文件名。
function fixUploadFilename(name) {
    const s = String(name || '');
    if (!/[\u0080-\u00ff]/.test(s)) return s;
    try {
        const restored = Buffer.from(s, 'latin1').toString('utf8');
        if (restored !== s && !restored.includes('\uFFFD') && !/[\u0000-\u001f]/.test(restored)) return restored;
    } catch (_) {}
    return s;
}

function attachMusic(app, opts) {
    const { adminDir, requireAdmin, readJson, writeJson, machineOf, jsonOk, jsonFail, stationOf = null, stations = null } = opts;
    const root = path.join(adminDir, 'music'); fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'library.json');
    const read = () => readJson(file, { tracks: [], playlists: [], grants: {} });
    const write = d => writeJson(file, d);
    const pool = require('./music_lyrics').createLyricPool({ root, readTracks: () => read().tracks });
    const sessionsFile = path.join(root, 'sessions.json');
    const service = createMusicService({ read, write, machineOf, stationOf, stations,
        onManualStop: opts.onManualStop,
        onCommandReady: opts.onCommandReady,
        readSessions: () => fs.existsSync(sessionsFile) ? JSON.parse(fs.readFileSync(sessionsFile, 'utf8')) : null,
        writeSessions: value => {
            const temporary = sessionsFile + '.tmp';
            fs.writeFileSync(temporary, JSON.stringify(value));
            fs.renameSync(temporary, sessionsFile);
        },
        fileExists: id => fs.existsSync(path.join(root, id + '.mp3')) });
    const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { jsonFail(res, e.message); } };
    // 设备 pending 与后台歌词屏预览共用同一套 head|/sub| 构造与 500B 预算判断，保证预览即真机将收到的文本。
    const PENDING_MAX_BYTES = 500;
    function buildMusicLyricTail(body, s, query, track = null) {
        const page = (opts.musicLyricPage || ((tid, pos) => pool.page(tid, pos)))(s.trackId, query.mpos);
        if (!page || !page.text) return { body, added: [], subText: '', page: null };
        let out = body, headLine = '', subLine = '', subText = '';
        if (query.head === '1') {
            // 音乐歌词首行用按设备生效的独立模板（admin.js 装配），与电台标题模板分开。
            const headText = opts.musicTitleHead
                ? opts.musicTitleHead(query.deviceId, track || { name: s.name })
                : String(s.name || '');
            headLine = 'head|' + String(headText || '').replace(/[|\r\n]/g, ' ');
            if (Buffer.byteLength(out) + 1 + Buffer.byteLength(headLine) <= PENDING_MAX_BYTES) out += '\n' + headLine;
            else headLine = '';
        }
        subText = String(page.text).replace(/\|/g, ' ').replace(/\r?\n/g, '~');
        subLine = 'sub|' + s.job + '|' + (Number(page.seq) || 0) + '|' + subText;
        if (Buffer.byteLength(out) + 1 + Buffer.byteLength(subLine) <= PENDING_MAX_BYTES) out += '\n' + subLine;
        else subLine = '';
        return { body: out, added: [headLine, subLine].filter(Boolean), subText: subLine ? subText : '', page };
    }
    const upload = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 1 } }).single('file');
    let uploading = false;
    app.get('/api/admin/music', requireAdmin, (req, res) => {
        const d = read();
        const bound = new Set((pool.summary().items || []).filter(it => it.trackId).map(it => it.trackId));
        jsonOk(res, {
            tracks: d.tracks.map(t => ({ ...t, hasLyric: bound.has(t.id) })),
            playlists: d.playlists,
        });
    });
    app.post('/api/admin/music/upload', requireAdmin, (req, res) => {
        if (uploading) return jsonFail(res, '已有音频正在处理，请稍后再试');
        uploading = true;
        upload(req, res, async error => {
            try {
                if (error) throw error;
                if (!req.file) throw new Error('请选择音频文件');
                const sourceHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
                const duplicate = read().tracks.find(t => t.sourceHash === sourceHash);
                if (duplicate) return jsonOk(res, { ...duplicate, duplicate: true });
                const filename = fixUploadFilename(String(req.body.filename || req.file.originalname));
                const detected = await identifyMusic(req.file.buffer, filename);
                const name = String(req.body.name || detected.name).trim().slice(0, 80);
                if (!name) throw new Error('请填写歌曲名称');
                const converted = await require('./esp_audio_transcode').prepareEspAudio(req.file.buffer, { name: req.file.originalname, maxDurationSec: 600 });
                const id = uid(); fs.writeFileSync(path.join(root, id + '.mp3'), converted.buf);
                const d = read();
                const track = { ...detected, id, name, sourceHash, artist: String(req.body.artist || detected.artist).trim().slice(0, 80), album: String(req.body.album || detected.album).trim().slice(0, 80), aliases: String(req.body.aliases || '').trim().slice(0, 200), durationMs: converted.durationMs, size: converted.buf.length };
                d.tracks.push(track); write(d);
                // 新歌入库后自动从歌词池匹配（用户会先全量传歌词、再慢慢挑歌）
                try { pool.autoMatch(); } catch (_) {}
                jsonOk(res, track);
            } catch (e) { jsonFail(res, e.message); } finally { uploading = false; }
        });
    });
    app.post('/api/admin/music/playlist', requireAdmin, wrap((req, res) => {
        const d = read(), b = req.body || {}, id = b.id || uid();
        if (!ID.test(id) || (b.id && !d.playlists.some(p => p.id === id))) throw new Error('列表不存在');
        const name = String(b.name || '').trim().slice(0, 80);
        if (!name || !Array.isArray(b.tracks) || b.tracks.length > 1000) throw new Error('列表名称或歌曲清单无效');
        const tracks = [...new Set(b.tracks)];
        if (tracks.some(t => !d.tracks.some(v => v.id === t))) throw new Error('列表包含已删除歌曲');
        const p = { id, name, tracks }; d.playlists = d.playlists.filter(v => v.id !== id); d.playlists.push(p); write(d); jsonOk(res, p);
    }));
    app.post('/api/admin/music/track/:id', requireAdmin, wrap((req, res) => {
        const d = read(), t = d.tracks.find(v => v.id === req.params.id);
        if (!t) throw new Error('歌曲不存在');
        const name = String(req.body.name || '').trim().slice(0, 80); if (!name) throw new Error('歌曲名不能为空');
        Object.assign(t, { name, artist: String(req.body.artist || '').trim().slice(0, 80), album: String(req.body.album ?? t.album ?? '').trim().slice(0, 80), aliases: String(req.body.aliases || '').trim().slice(0, 200), metadataSources: { name: 'manual', artist: 'manual', album: 'manual' }, metadataWarnings: [] });
        write(d);
        try { pool.autoMatch(); } catch (_) {}
        jsonOk(res, t);
    }));
    app.delete('/api/admin/music/:kind/:id', requireAdmin, wrap((req, res) => {
        const { kind, id } = req.params;
        if (!['tracks', 'playlists'].includes(kind) || !ID.test(id)) throw new Error('删除目标无效');
        const d = read(); d[kind] = d[kind].filter(v => v.id !== id);
        if (kind === 'tracks') {
            d.playlists.forEach(p => p.tracks = p.tracks.filter(t => t !== id));
            pool.unbindTrack(id); // 歌词文件留在池里，仅解除与已删歌曲的绑定
        }
        Object.values(d.grants).forEach(g => g[kind] = g[kind].filter(v => v !== id));
        write(d); // Keep audio file for recovery; inaccessible once removed from the catalog.
        jsonOk(res, null);
    }));

    // 歌词池：全量导入 LRC、自动匹配、手动绑定/解绑、预览与删除。
    const lrcUpload = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: 512 * 1024, files: 300 } }).array('files', 300);
    app.get('/api/admin/music/lyrics', requireAdmin, (req, res) => {
        const s = pool.summary();
        // 列表带出曲库名称，便于未匹配歌词在后台直接选择目标歌曲
        jsonOk(res, { ...s, tracks: (read().tracks || []).map(t => ({ id: t.id, name: t.name, artist: t.artist, hasLyric: s.items.some(it => it.trackId === t.id) })) });
    });
    app.post('/api/admin/music/lyrics/upload', requireAdmin, (req, res) => {
        lrcUpload(req, res, error => {
            try {
                if (error) throw error;
                if (!req.files || !req.files.length) throw new Error('请选择 LRC 文件');
                jsonOk(res, pool.importFiles(req.files.map(f => ({ filename: fixUploadFilename(f.originalname), buffer: f.buffer }))));
            } catch (e) { jsonFail(res, e.message); }
        });
    });
    app.post('/api/admin/music/lyrics/bind', requireAdmin, wrap((req, res) => {
        jsonOk(res, pool.bind(String(req.body.id || ''), req.body.trackId || null));
    }));
    app.post('/api/admin/music/lyrics/auto-match', requireAdmin, wrap((req, res) => {
        jsonOk(res, { matched: pool.autoMatch(), ...pool.summary() });
    }));
    // 后台歌词屏预览：与设备 pending 同源的 head|/sub| 文本与字节预算，只读、不消费设备状态。
    app.get('/api/admin/music/lyrics/preview', requireAdmin, wrap((req, res) => {
        const trackId = String(req.query.trackId || '');
        const t = read().tracks.find(v => v.id === trackId);
        if (!t) return jsonFail(res, '歌曲不存在');
        const posMs = Math.max(0, Number(req.query.posMs) || 0);
        const cleanName = String(t.name || '').replace(/[|\r\n]/g, ' ');
        const base = 'mupreview|play|/api/device/esp/music/file?deviceId=preview&job=mupreview|' + cleanName;
        let result = { body: base, added: [], subText: '', page: null };
        try { result = buildMusicLyricTail(base, { trackId, name: t.name, job: 'mupreview' }, { deviceId: req.query.deviceId, head: '1', sub: '1', mpos: posMs }, t); } catch (_) {}
        jsonOk(res, {
            trackId, name: t.name, posMs, durationMs: t.durationMs || 0,
            deviceId: String(req.query.deviceId || ''),
            hasLyric: !!(result.page && result.subText),
            head: result.added.find(l => l.startsWith('head|')) || '',
            sub: result.added.find(l => l.startsWith('sub|')) || '',
            lines: result.subText ? result.subText.split('~') : [],
            seq: result.page ? (Number(result.page.seq) || 0) : 0,
            bytes: Buffer.byteLength(result.body), budget: PENDING_MAX_BYTES,
        });
    }));
    app.get('/api/admin/music/lyrics/:id/text', requireAdmin, wrap((req, res) => {
        const out = pool.text(String(req.params.id || ''));
        if (!out) return jsonFail(res, '歌词不存在');
        jsonOk(res, out);
    }));
    app.delete('/api/admin/music/lyrics/:id', requireAdmin, wrap((req, res) => {
        jsonOk(res, { removed: pool.remove(String(req.params.id || '')) });
    }));
    app.get('/api/admin/music/grants/:deviceId', requireAdmin, wrap((req, res) => {
        service.catalog(req.params.deviceId);
        jsonOk(res, read().grants[req.params.deviceId] || { tracks: [], playlists: [] });
    }));
    // 后台「当前播放」：只读快照，用于确认这台主机此刻是否在播、播的是什么。
    app.get('/api/admin/music/now/:deviceId', requireAdmin, wrap((req, res) => jsonOk(res, service.nowPlaying(req.params.deviceId))));
    app.post('/api/admin/music/grants/:deviceId', requireAdmin, wrap((req, res) => jsonOk(res, service.saveGrants(req.params.deviceId, req.body || {}))));
    app.get('/api/admin/music/audio/:id', requireAdmin, (req, res) => {
        if (!ID.test(req.params.id) || !read().tracks.some(t => t.id === req.params.id)) return res.status(404).end();
        res.sendFile(path.join(root, req.params.id + '.mp3'));
    });
    app.get('/api/device/esp/music/pending', wrap((req, res) => {
        const id = String(req.query.deviceId || ''), s = service.current(id);
        res.setHeader('Cache-Control', 'no-store');
        // oled-talk 远程提问唤醒：手机上传音频后挂的标记，设备空闲轮询时搭车带回。
        // 格式 wake|<sid>，固件识别后置思考态并用该 sid 走 500ms 快速轮询取应答。
        // 优先级最高——唤醒是用户主动提问，不能被音乐/inbox 命令挡住。
        try {
            const wake = require('./talk_wake').takeWake(id);
            if (wake) return res.type('text/plain').send('wake|' + wake.sid);
        } catch (e) { /* wake 模块异常不影响音乐闭环 */ }
        const inbox = opts.inboxVoice && req.query.inbox === '1' ? opts.inboxVoice.pending(id) : null;
        if (inbox) {
            const body = inbox.stopped ? inbox.job + '|inbox_stop' : inbox.job + '|inbox_play|'
                + '/api/device/esp/inbox/file?deviceId=' + encodeURIComponent(id) + '&id=' + encodeURIComponent(inbox.id)
                + '|留言 ' + (inbox.index + 1) + '/' + inbox.count;
            return res.type('text/plain').send(body);
        }
        const clean = v => String(v).replace(/[|\r\n]/g, ' ');
        const isRadio = !!(s && s.source === 'radio');
        // 电台：URL 指向本机电台代理流（相对路径，固件自动拼 serverBase）；音乐：曲库文件断点流。
        const fileUrl = s ? (isRadio
            ? '/api/device/esp/radio/stream?station=' + encodeURIComponent(s.trackId) + '&deviceId=' + encodeURIComponent(id) + '&job=' + s.job
            : '/api/device/esp/music/file?deviceId=' + encodeURIComponent(id) + '&job=' + s.job) : '';
        let body = '';
        if (s) {
            if (s.stopped) body = s.job + '|stop';
            else if (s.paused && s.pausedBy === 'user') {
                // 用户暂停：待设备停下并上报断点（job|pause）；停稳后不再下发，等“继续播放”
                if (s.pausePending) body = s.job + '|pause|' + clean(s.name);
            } else if ((s.paused && s.pausedBy === 'interrupt') || s.resumePending) {
                // 被打断暂停（自动续播）或用户“继续播放”：设备忙时忽略、空闲后从断点续播（第 5 段是 posMs）
                // 电台 resume 恒用 posMs=0——直播没有"回看字节偏移"语义，续播=此刻直播边缘。
                const pos = isRadio ? 0 : Math.max(0, Math.round(s.posMs || 0));
                body = s.job + '|resume|' + fileUrl + (pos > 0 ? '&posMs=' + pos : '') + '|' + clean(s.name) + '|' + pos;
            } else {
                body = s.job + '|play|' + fileUrl + '|' + clean(s.name);
            }
        }
        const scheduled = service.scheduleState(id);
        if (scheduled) {
            const run = opts.scheduleRun && opts.scheduleRun(id, scheduled.runId);
            if (req.query.schedule !== '1' || !run || !['dispatching', 'sent'].includes(run.status) || Date.now() > run.expiresAt) body = '';
            else body = body.replace('|play|', '|schedule_play|').replace('|stop', '|schedule_stop');
        }
        // 电台字幕页标题行：整行模板由后台按设备配置，服务端按服务时区渲染。
        // 第二行格式 head|<渲染后的标题>；只有新固件带 head=1 才追加，旧固件无感。
        // 放在字幕行之前，500 字节预算里标题优先、字幕自动让位。
        if (body && isRadio && req.query.head === '1' && !s.paused && !s.resumePending && opts.radioTitleHead) {
            try {
                const head = String(opts.radioTitleHead(id, s.name) || '').replace(/[|\r\n]/g, ' ');
                const line = 'head|' + head;
                if (Buffer.byteLength(body) + 1 + Buffer.byteLength(line) <= 500) body += '\n' + line;
            } catch (_) { /* 标题渲染失败不能影响音乐/电台命令本身 */ }
        }
        // 电台字幕搭车：只有新固件带 sub=1 才追加，旧固件拿到的仍是原样四段命令。
        // 格式 sub|<job>|<seq>|<text>（head 行之后），text 里的换行用 ~ 表示。
        if (body && isRadio && req.query.sub === '1' && !s.paused && !s.resumePending
            && opts.radioSubtitleEnabled && opts.radioSubtitleEnabled() && opts.radioSubtitle) {
            try {
                // bufms：设备上报的「已缓冲未播放」毫秒数，字幕按它闭环对齐（旧固件没有该参数）。
                const page = opts.radioSubtitle(s.trackId, req.query.bufms);
                if (page && page.text) {
                    const text = String(page.text).replace(/\|/g, ' ').replace(/\r?\n/g, '~');
                    const line = 'sub|' + s.job + '|' + (Number(page.seq) || 0) + '|' + text;
                    if (Buffer.byteLength(body) + 1 + Buffer.byteLength(line) <= 500) body += '\n' + line;
                }
            } catch (_) { /* 字幕失败不能影响音乐/电台命令本身 */ }
        }
        // 音乐歌词：复用电台字幕的 sub| 搭车协议。设备上报 mpos（真实播放位置），
        // 服务端按曲目的 LRC 查当前句 + 上下文；无歌词则保持原样四段命令。
        if (body && !isRadio && req.query.sub === '1' && !s.paused && !s.resumePending) {
            try {
                const track = read().tracks.find(t => t.id === s.trackId);
                body = buildMusicLyricTail(body, s, req.query, track).body;
            } catch (_) { /* 歌词失败不能影响音乐命令本身 */ }
        }
        res.type('text/plain').send(body);
    }));
    app.post('/api/device/esp/music/schedule-ack', wrap((req, res) => {
        const id = String(req.body.deviceId || ''), job = String(req.body.job || '');
        service.current(id);
        const state = service.scheduleState(id);
        if (!state || state.job !== job) return jsonOk(res, { accepted: false });
        const accepted = opts.scheduleAck && opts.scheduleAck(id, state.runId);
        if (accepted) service.scheduleConfirm(id, job);
        jsonOk(res, { accepted: !!accepted });
    }));
    app.get('/api/device/esp/music/file', wrap((req, res) => {
        const s = service.current(String(req.query.deviceId || ''));
        if (!s || s.stopped || s.job !== req.query.job) return res.status(404).end();
        const filePath = path.join(root, s.trackId + '.mp3');
        const posMs = Number(req.query.posMs) || 0;
        res.setHeader('Cache-Control', 'no-store');
        if (!(posMs > 0)) return res.sendFile(filePath);
        // 曲库统一转码为 96kbps CBR 单声道（esp_audio_transcode OUTPUT_BITRATE='96k'）：
        // 字节位置 ≈ 12 字节/毫秒，再向后对齐到最近的合法 MP3 帧边界。
        const size = fs.statSync(filePath).size;
        let start = Math.min(size, Math.floor(posMs * MP3_BYTES_PER_MS));
        if (start > 0 && start < size) start = alignToMp3Frame(filePath, start, size);
        if (start >= size) return res.status(404).end();
        res.status(206);
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Content-Length', String(size - start));
        res.setHeader('Accept-Ranges', 'bytes');
        const stream = fs.createReadStream(filePath, { start });
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy());
        stream.pipe(res);
    }));
    // 来电铃声（设备级）：后台音乐库曲目 → 设备来电页响铃时下载播放。
    app.get('/api/device/esp/ringtone/file', (req, res) => {
        const id = String(req.query.deviceId || '');
        const m = id ? machineOf(id) : null;
        const trackId = m && /^[A-Za-z0-9_-]{1,40}$/.test(String(m.espRingtone || '')) ? m.espRingtone : '';
        if (!trackId) return res.status(404).end();
        const filePath = path.join(root, trackId + '.mp3');
        if (!fs.existsSync(filePath)) return res.status(404).end();
        res.setHeader('Cache-Control', 'no-store');
        return res.sendFile(filePath);
    });
    app.post('/api/device/esp/inbox/voice-done', wrap((req, res) => {
        const id = String(req.body.deviceId || '');
        if (!machineOf(id) || !opts.inboxVoice) throw new Error('主机或留言功能不可用');
        const job = String(req.body.id || '').replace(/^iv/, '');
        const result = opts.inboxVoice.done(id, job, req.body.ok === true);
        jsonOk(res, result);
    }));
    app.post('/api/device/esp/inbox/voice-interrupt', wrap((req, res) => {
        const id = String(req.body.deviceId || '');
        if (!machineOf(id) || !opts.inboxVoice) throw new Error('主机或留言功能不可用');
        jsonOk(res, { accepted: opts.inboxVoice.interrupt(id, String(req.body.id || '').replace(/^iv/, '')) });
    }));
    app.post('/api/device/esp/music/done', wrap((req, res) => {
        service.current(String(req.body.deviceId || ''));
        jsonOk(res, { accepted: service.done(req.body.deviceId, String(req.body.job || req.body.id || '').replace(/^mu/, ''), req.body.ok === true) });
    }));
    // 设备被打断/被暂停时上报停下的位置（posMs），用于之后从断点续播
    app.post('/api/device/esp/music/paused', wrap((req, res) => {
        jsonOk(res, { accepted: service.paused(String(req.body.deviceId || ''), String(req.body.job || req.body.id || '').replace(/^mu/, ''), req.body.posMs) });
    }));
    // 设备已按 resume 指令开始续播，清掉“被打断暂停”状态
    app.post('/api/device/esp/music/resumed', wrap((req, res) => {
        jsonOk(res, { accepted: service.resumed(String(req.body.deviceId || ''), String(req.body.job || req.body.id || '').replace(/^mu/, '')) });
    }));
    service.lyricPage = (trackId, posMs) => pool.page(trackId, posMs);
    return service;
}

const normalizeMusicCommand = input => createMusicService({ read: () => null, write: () => {}, machineOf: () => null }).normalize(input);
module.exports = { createMusicService, attachMusic, normalizeMusicCommand, identifyMusic, MUSIC_KEYS, sanitizeMusicCommand, musicFieldError, fixUploadFilename };
