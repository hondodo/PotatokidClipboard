// Admin 管理接口 + 设备配置/布局同步接口。
//
// 数据全部落在 ../datas/admin 下（与现有 register/users 同级）：
// - users 仍复用 ../datas/register/users/<name> 与 <name>_info.txt，
//   这里只在 info JSON 上扩展 role（admin | parent | user 三级）/ homes / displayName / enabled；
// - machines.json：每台中控屏的注册信息、所属用户、家庭覆盖与最近心跳；
// - layouts.json：按用户（未绑定用户时按设备）保存的首页卡片顺序；
// - secret.key：Admin 会话签名密钥（首次启动自动生成）。
//
// 家庭字段约定（users.homes / machines.homes）：
// - null / 缺失：未配置，回落到下一层（机器 → 用户 → .env）；
// - []：不限制（全部家庭）；
// - ["棠德304"]：只显示这些家庭。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');
const multer = require('multer');
const express = require('express');
const definds = require('./definds');
const { attachPrograms } = require('./programs');
const { ACCOUNT_PATTERN, roleForNewAccount } = require('./accounts');
const claims = require('./claims');
const parentalShare = require('./parental_share');
const { FamilyStore } = require('./parental_family');
const haCatalog = require('./ha_catalog');
const deviceTypes = require('./deviceTypes');
const haDeviceVisibility = require('./haDeviceVisibility');
const { attachScenes } = require('./scenes');
const { createRemindersStore } = require('./reminders');
const { buildSequence: buildReminderSequence } = require('./reminders_audio');
const { createEspSys, lunarText } = require('./esp_sys');
const espRadioTitle = require('./esp_radio_title');
const espMusicTitle = require('./esp_music_title');
const { attachKwsDataset } = require('./kws_dataset');
const { attachAiReply } = require('./ai_reply');
const { attachEspCall } = require('./esp_call');
const { attachEspTalk } = require('./esp_talk');
const { prepareEspAudio, isEspPlayable, isMp3 } = require('./esp_audio_transcode');
const { attachWecomPush } = require('./wecom_push');

/** 按文件魔数给下载响应设置正确 Content-Type（MP3 与存量 WAV 混用）。 */
function setAudioContentType(res, file) {
    try {
        const fd = require('fs').openSync(file, 'r');
        const head = Buffer.alloc(4);
        require('fs').readSync(fd, head, 0, 4, 0);
        require('fs').closeSync(fd);
        res.type(isMp3(head) ? 'audio/mpeg' : 'audio/wav');
    } catch (_) {
        res.type(/\.mp3$/i.test(file) ? 'audio/mpeg' : 'audio/wav');
    }
}

// D-02 家庭级主档案模型：测试阶段全局强制启用，不再兼容旧 machine.parental 读路径。


const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'honghao').trim();
const SESSION_COOKIE = 'pk_admin';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// 家长自定义登录名的一次性凭证：短时有效，且带独立前缀，不能当 pk_admin 会话用。
const CLAIM_TICKET_TTL_MS = 10 * 60 * 1000;
const CLAIM_TOKEN_PREFIX = 'clm.';
const MACHINE_ONLINE_MS = 90 * 1000;
const MAX_HOMES = 50;
const MAX_HOME_NAME = 64;
const MAX_LAYOUT_ITEMS = 1000;
const MAX_LAYOUT_HOMES = 100;
// 儿童模式（方案 §2.2）：档案数量与各名单字段的上限。
const MAX_PARENTAL_CHILDREN = 12;
const MAX_PARENTAL_LIST = 200;
// 答题解锁题库：单档案题量、单题选项数、题干/选项文案长度、图片体积上限。
const MAX_QUIZ_PER_CHILD = 200;
const MAX_QUIZ_OPTIONS = 10;
const MAX_QUIZ_TEXT = 300;
// 上传走 JSON base64（express jsonLimit 5MB），原图上限取 3MB 留出编码余量。
const MAX_QUIZ_IMAGE_BYTES = 3 * 1024 * 1024;
// 题库图片只接受本服务自己生成的 URL（禁止外链，避免电视端加载任意地址）。
const QUIZ_IMAGE_URL_RE = /^\/api\/parental\/quiz-image\/[a-z0-9]+\.(?:png|jpg|jpeg|webp|gif)$/;
const QUIZ_IMAGE_FILE_RE = /^[a-z0-9]+\.(?:png|jpg|jpeg|webp|gif)$/;
// 一台设备可绑定的家长账号上限。
const MAX_PARENT_ACCOUNTS = 20;
// 头像字段校验：preset:xxx 或 http(s)://...；空字符串 = 客户端回落。
const AVATAR_PRESET_RE = /^preset:[A-Za-z0-9_-]{1,32}$/;
const AVATAR_URL_RE = /^https?:\/\//;
const MAX_AVATAR_URL_LEN = 512;
// 设备备注 / 家长私有别名的长度上限；占位名视为「未设置」，避免历史脏数据被当成真名。
const MAX_MACHINE_NAME = 40;
const MAX_ALIAS_LENGTH = 40;
const UNNAMED_DEVICE = '未命名设备';
// ESP 屏幕页面：一页 = 一台被控设备（屏幕内容 + 一组按键）。
// 页面数量上限只是防御性约束；按键槽位 1..8 是逻辑编号，物理 GPIO 在
// 设备本地设置页分配（NVS），后台只引用槽位号，换接线不用改配置。
const MAX_ESP_PAGES = 12;
const MAX_ESP_BUTTONS = 8;
// 一页最多 8 个物理槽位 + 64 个设备级 433 遥控键（槽位唯一性在归一化时保证）。
// 遥控键不算物理按键，不该挤占 8 个槽位，否则学多了会被静默丢弃。
const MAX_ESP_BUTTONS_PER_PAGE = MAX_ESP_BUTTONS + 64;
const ESP_ENTITY_RE = /^[a-z][a-z0-9_]*\.[a-z0-9_]+$/i;
// 「值替换 / 按实体替换」的键：HA 实体 `domain.object_id`，或遥控语义字段
// `remote.<设备>.<字段>`（对应模板里的三段式标签，如 remote.android_xxx.sleep）。
const ESP_VALUE_TARGET_RE = /^(?:[a-z][a-z0-9_]*\.[a-z0-9_]+|remote\.[a-z0-9_]+\.[a-z]+)$/i;
// S5：带参动作与系统动作一并纳入白名单，配合字典里 set_temperature(+0.5) 这类带值写法。
// 解析时按「动作名(参数)」拆开，动作名必须落在白名单里才放行。
// 白名单直接派生自 ha_catalog 的统一动作表（含 fan_percentage / light_brightness 别名），
// 新增动作只改一处，ESP 按键、语音封装、智能手动控制同步生效。
const ESP_ACTION_KINDS = new Set([
    ...haCatalog.ACTION_KINDS,
    ...Object.keys(haCatalog.ACTION_ALIASES),
]);
// 系统动作由固件本地执行：翻页/回首页，以及本机软件音量。服务端只回 `sys|<action>`。
const ESP_SYS_ACTIONS = new Set(['next_page', 'prev_page', 'home_page', 'vol_up', 'vol_down', 'mute']);
// 录音键的细分模式：record=录完试听+按发送确认；quick=录完立即发送；
// send/delete=对当前录音发送/丢弃；replay=重听当前未发送录音（oled-7.58）；
// inbox/inbox_prev/inbox_next/inbox_play=新留言列表（打开即播 / 上一条 / 下一条 / 重播）；
// list/list_prev/list_next/list_play=本机录音列表（同上）。两组动作各自绑定自己的列表，
// 不必先按「打开列表」键。prev/next/play 是旧版通用动作，保留解析兼容已有配置，后台不再展示。
const ESP_REC_MODES = new Map([
    ['record', 'record'],
    ['quick', 'record_quick'],
    ['send', 'rec_send'],
    ['delete', 'rec_delete'],
    // oled-7.58：重听还在内存里、尚未上传的那条录音（试听/倒计时中可反复按）。
    ['replay', 'rec_replay'],
    ['inbox', 'rec_inbox'],
    ['inbox_prev', 'rec_inbox_prev'],
    ['inbox_next', 'rec_inbox_next'],
    ['inbox_play', 'rec_inbox_play'],
    ['list', 'rec_list'],
    ['list_prev', 'rec_list_prev'],
    ['list_next', 'rec_list_next'],
    ['list_play', 'rec_list_play'],
    ['prev', 'rec_prev'],
    ['next', 'rec_next'],
    ['play', 'rec_play'],
    // 智能应答：提问/提交切换 + 中断 + 重播（动作码下发到固件 handleRecAction）。
    ['ai_talk', 'rec_ai_talk'],
    // oled-7.97 实验：提问后本地检测静音，说完自动提交（不用再按一次）。
    ['ai_talk_silence', 'rec_ai_talk_silence'],
    ['ai_abort', 'rec_ai_abort'],
    ['ai_replay', 'rec_ai_replay'],
]);
// 屏显短名：与后台 ESP_REC_MODE_LABELS 对齐，用户没填名称时用它（受屏幕宽度限制，取短名）。
const ESP_REC_NAME = {
    record: '录音',
    quick: '立即发送',
    send: '发送',
    delete: '丢弃录音',
    replay: '重听未发送',
    inbox: '新留言',
    inbox_prev: '留言上条',
    inbox_next: '留言下条',
    inbox_play: '重播留言',
    list: '本机录音',
    list_prev: '录音上条',
    list_next: '录音下条',
    list_play: '重播录音',
    prev: '上一条',
    next: '下一条',
    play: '重播',
    ai_talk: '智能提问',
    ai_talk_silence: '静音提问',
    ai_abort: '中断应答',
    ai_replay: '重播应答',
};
// 语音通话按键动作：来电页 / 拨号页与普通页「拨号」键共用。
// 下发固件统一带 talk_ 前缀（talk_answer / talk_dial / talk_0 …），固件本地拦截执行。
const ESP_TALK_ACTIONS = new Set([
    'answer', 'hangup', 'dial', 'backspace', 'confirm',
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);
const ESP_TALK_NAME = {
    answer: '接听', hangup: '挂断', dial: '拨号', backspace: '删除', confirm: '确定拨号',
    0: '数字0', 1: '数字1', 2: '数字2', 3: '数字3', 4: '数字4',
    5: '数字5', 6: '数字6', 7: '数字7', 8: '数字8', 9: '数字9',
};
function espTalkActionText(action) {
    const act = String(action || '');
    return ESP_TALK_ACTIONS.has(act) ? 'talk_' + act : '';
}

// 433 遥控（接收板串口模式）：每个按键一个 24bit 编码（20 位地址 + 4 位按键码），
// 后台按「编码 → 动作」维护映射；最近编码只留在内存里，供「学习」时取码。
const ESP_RF_CODE_RE = /^[0-9A-F]{6}$/;
const MAX_ESP_RF_KEYS = 64;
const ESP_RF_RECENT_MS = 10 * 60 * 1000;
const espRfRecent = new Map();

function normalizeRfCode(value) {
    const text = String(value || '').trim().toUpperCase().replace(/^0X/, '');
    return ESP_RF_CODE_RE.test(text) ? text : '';
}

function rememberRfCode(deviceId, code) {
    const now = nowMs();
    const list = (espRfRecent.get(deviceId) || [])
        .filter((item) => now - item.at <= ESP_RF_RECENT_MS && item.code !== code);
    list.unshift({ code, at: now });
    espRfRecent.set(deviceId, list.slice(0, 8));
}

// 遥控键 id：页面按键的 slot 直接引用它（改名不改 id，重建编码也不影响绑定）。
const ESP_RF_KEY_ID_RE = /^rf[0-9A-Za-z_-]{0,12}$/;

// 一个物理遥控键可能上报多个编码（常见于按下/松开两帧，或地址位抖动），
// 所以每个遥控键存 codes 数组，任意一个编码命中都算按了这个键。
const MAX_ESP_RF_CODES = 8;

/**
 * 校验并裁剪「设备级遥控键」表：`[{id, name, codes: ['462C41', ...]}]`。
 *
 * 433 键和物理槽位一样属于设备本身：这里只维护编码与显示名，具体做什么
 * 由每个页面把某个槽位（数字或遥控键 id）绑到动作上。旧版「编码 → 全局动作」
 * 的字段（kind/action/entityId…）一律丢弃；旧版单编码 `code` 会迁移进 codes。
 * 编码跨键唯一，避免一次按下同时命中两个遥控键。
 */
function normalizeEspRfKeys(input) {
    if (!Array.isArray(input)) return [];
    const out = [];
    const seenCodes = new Set();
    const seenIds = new Set();
    const nextId = () => {
        for (let i = 1; i <= MAX_ESP_RF_KEYS + 1; i += 1) {
            if (!seenIds.has(`rf${i}`)) return `rf${i}`;
        }
        return '';
    };
    for (const item of input) {
        if (out.length >= MAX_ESP_RF_KEYS) break;
        const rawCodes = Array.isArray(item && item.codes) ? item.codes : [item && item.code];
        const codes = [];
        for (const raw of rawCodes) {
            if (codes.length >= MAX_ESP_RF_CODES) break;
            const code = normalizeRfCode(raw);
            if (!code || seenCodes.has(code) || codes.includes(code)) continue;
            codes.push(code);
        }
        if (!codes.length) continue;
        let id = String((item && item.id) || '').trim();
        if (!ESP_RF_KEY_ID_RE.test(id) || seenIds.has(id)) id = nextId();
        if (!id) break;
        const name = String((item && item.name) || '').trim()
            .replace(/[|\r\n]/g, ' ').slice(0, 20) || `遥控 ${codes[0]}`;
        out.push({ id, name, codes });
        codes.forEach((code) => seenCodes.add(code));
        seenIds.add(id);
    }
    return out;
}
// 遥控设备（中控 / 电视）：一页绑定一台设备，按键从该设备的能力表里挑命令。
// 命令名与 TV 端 MessageCommandExecutor 对齐；参数按 args 描述由后台生成输入，
// 服务端只认这里登记过的命令，避免把任意字符串投给对端。
// kind 为空 = 中控与电视都支持；home / tv 表示只对对应设备类型出现。
const REMOTE_COMMANDS = [
    {
        cmd: 'nav', label: '切换页面', args: [{
            key: 'page', label: '页面', type: 'enum', options: [
                { value: 'home', label: '主页' },
                { value: 'live', label: '直播' },
                { value: 'weather', label: '天气' },
                { value: 'settings', label: '设置' },
                { value: 'screensaver', label: '屏保' },
            ],
        }],
    },
    { cmd: 'volume_up', label: '音量 +' },
    { cmd: 'volume_down', label: '音量 -' },
    { cmd: 'mute', label: '静音' },
    { cmd: 'channel_next', label: '频道 +' },
    { cmd: 'channel_prev', label: '频道 -' },
    { cmd: 'switch_source', label: '切换播放源' },
    {
        cmd: 'channel_digit', label: '数字选台', args: [
            { key: 'digit', label: '数字', type: 'number', min: 0, max: 9 },
        ],
    },
    { cmd: 'channel_digit_resolve', label: '立即跳台' },
    {
        cmd: 'channel', label: '指定频道', args: [
            { key: 'name', label: '频道名', type: 'text' },
        ],
    },
    {
        cmd: 'sleep_timer', label: '定时关闭', args: [
            { key: 'minutes', label: '分钟', type: 'number', min: 0, max: 720 },
        ],
    },
    { cmd: 'live_float', label: '直播悬浮', kind: 'home' },
    // 录制开关：开始取被控端当前播放源，停止并保存。两端共享包都支持。
    { cmd: 'recording_start', label: '开始录制' },
    { cmd: 'recording_stop', label: '停止录制' },
    // 录制切换：不带动作，由被控端按自身录制状态自动开始/停止（状态最准，
    // 不受控制端上报滞后的影响）。等价于远端按一下本机录制按钮。
    { cmd: 'recording_toggle', label: '录制切换' },
    // 儿童模式开关（仅电视）：按下即幂等设为开/关，走服务端 device-local，
    // 不投 cmd 帧、不受短码解锁逻辑影响（见 esp/press 的专门分支）。
    { cmd: 'parental_on', label: '儿童模式·开启', kind: 'tv' },
    { cmd: 'parental_off', label: '儿童模式·关闭', kind: 'tv' },
];
const REMOTE_CMD_MAP = new Map(REMOTE_COMMANDS.map((item) => [item.cmd, item]));
// 页面绑定的目标设备主键（machines.json 的 key）。
const REMOTE_TARGET_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
// 客户端包名 → 设备类型。中控（home）不参与儿童模式与家长绑定，只有电视
// （tv）可作为家长管控对象；家长端（parent）只是控制端，也不是管控对象，
// 但同样上报心跳、走实时通道、可遥控电视。
const HOME_APP_IDS = new Set([
    'potatokid.tools.homecontroller',
    'potatokid.tools.homecontroller.phone',
    'pscreen_home',
]);
const PARENT_APP_IDS = new Set(['potatokid.tools.homecontroller.parent']);
const TV_APP_IDS = new Set([
    'screen.potatokid.tools',
    'screen.potatokid.tools.phone',
    'screen.potatokid.tools.board',
    'screen.potatokid.potatokid_screen',
    'potatokid_screen',
]);

/** 设备类型：home（中控）/ tv（电视）/ parent（家长端）/ ''（尚未上报包名）。 */
function machineKind(machine) {
    const app = machine && typeof machine.commApp === 'string' ? machine.commApp : '';
    if (HOME_APP_IDS.has(app)) return 'home';
    if (PARENT_APP_IDS.has(app)) return 'parent';
    if (TV_APP_IDS.has(app)) return 'tv';
    return '';
}

function isHomeMachine(machine) {
    return machineKind(machine) === 'home';
}

function isTvMachine(machine) {
    return machineKind(machine) === 'tv';
}

/**
 * ESP 小屏设备：固件上报 platform=esp32*，或配置过 OLED 型号 / ESP 页面。
 * 判定口径与 admin 设备列表的筛选保持一致（见 web/admin_js/11-esp.js）。
 */
function isEspMachine(machine) {
    const platform = String((machine && machine.platform) || '').toLowerCase();
    const model = String((machine && machine.model) || '').toLowerCase();
    return platform.includes('esp') || model.includes('oled')
        || (Array.isArray(machine.espPages) && machine.espPages.length > 0);
}


// 禁看时段条目格式 `HH:MM-HH:MM`（与 Flutter 端 QuietHour.tryParse 对齐，从严校验）。
const PARENTAL_QUIET_HOURS_RE = /^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/;

function nowMs() {
    return Date.now();
}

function jsonOk(res, data, msg = '成功') {
    return res.json({
        [definds.txt.CODE]: definds.code.SUCCESS,
        [definds.txt.MSG]: msg,
        [definds.txt.DATA]: data,
    });
}

function jsonFail(res, msg, code = definds.code.FAILED, status = 200, data) {
    const body = {
        [definds.txt.CODE]: code,
        [definds.txt.MSG]: msg,
    };
    // D-01：冲突响应需要把服务端当前实体一并回带，供客户端展示/覆盖。
    if (data !== undefined) body[definds.txt.DATA] = data;
    return res.status(status).json(body);
}

function readJson(file, fallback) {
    try {
        if (!fs.existsSync(file)) return fallback;
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        console.error(`[admin] 读取 ${file} 失败:`, error.message);
        return fallback;
    }
}

/** 原子写：先写临时文件再 rename，避免进程中断留下半个 JSON。 */
function writeJson(file, value) {
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
        fs.renameSync(tmp, file);
    } catch (error) {
        console.error(`[admin] 写入 ${file} 失败:`, error.message);
    }
}

function normalizeIp(ip) {
    const value = String(ip || '').trim();
    if (value.startsWith('::ffff:')) return value.slice(7);
    if (value === '::1') return '127.0.0.1';
    return value;
}

/**
 * 密码归一化：现有客户端提交的是 32 位 MD5，Admin 页提交明文。
 * 两种都接受，统一存成 MD5，保证与 /api/login 的旧数据兼容。
 */
function hashPassword(input) {
    const value = String(input || '');
    if (/^[a-f0-9]{32}$/i.test(value)) return value.toLowerCase();
    return crypto.createHash('md5').update(value).digest('hex');
}

function safeUsername(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    // 上限与 accounts.js 的 ACCOUNT_PATTERN 对齐：设备派生账号
    // `<flavor>.<kind>.<设备号16hex>` 会超过旧的 20 位上限。
    if (!name || name.length < 2 || name.length > 64) return '';
    if (!/^[A-Za-z0-9_\u4e00-\u9fa5.-]+$/.test(name)) return '';
    if (name === '.' || name === '..') return '';
    return name;
}

function safeDeviceId(value) {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id || id.length > 128) return '';
    return /^[A-Za-z0-9_.:-]+$/.test(id) ? id : '';
}

/** 家庭数组：null = 未配置；[] = 全部；否则去重后的白名单。 */
function normalizeHomes(value) {
    if (value === null || value === undefined) return null;
    if (!Array.isArray(value)) throw new Error('homes 必须是数组或 null');
    const homes = [];
    for (const item of value) {
        if (typeof item !== 'string') continue;
        const name = item.trim();
        if (!name || name.length > MAX_HOME_NAME) continue;
        if (!homes.includes(name)) homes.push(name);
        if (homes.length >= MAX_HOMES) break;
    }
    return homes;
}

function normalizeStringList(value, max = MAX_LAYOUT_ITEMS) {
    if (!Array.isArray(value)) return [];
    const list = [];
    for (const item of value) {
        if (typeof item !== 'string') continue;
        const key = item.trim();
        if (!key || key.length > 200) continue;
        if (!list.includes(key)) list.push(key);
        if (list.length >= max) break;
    }
    return list;
}

/**
 * 设备备注归一：空值 / 「未命名设备」占位符都视为「未设置」。
 *
 * 历史版本把 PUT 空值写成字面量 `未命名设备` 并置 `nameSet=true`，导致
 * 客户端把占位符当成用户设置的真名。这里在读取时统一纠正，存量脏数据
 * 无需迁移即可正确回落。
 */
function normalizeMachineName(value) {
    const rawName = typeof value === 'string' ? value.trim().slice(0, MAX_MACHINE_NAME) : '';
    const nameSet = rawName !== '' && rawName !== UNNAMED_DEVICE;
    return { name: rawName || UNNAMED_DEVICE, nameSet };
}

/**
 * 家长私有别名索引：`{账号: 别名}`（方案 B）。
 *
 * - 只接受合法账号作为 key，非法 key 丢弃（防止脏数据写坏 machines.json）；
 * - 别名 trim 后长度 ≤ [MAX_ALIAS_LENGTH]，空值直接删除该项；
 * - 别名只属于某个家长账号，不参与设备全局备注 `name`，对别的家长不可见。
 */
function normalizeMachineAliases(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const result = {};
    for (const [rawAccount, rawAlias] of Object.entries(value)) {
        const account = String(rawAccount || '').trim();
        if (!ACCOUNT_PATTERN.test(account)) continue;
        if (typeof rawAlias !== 'string') continue;
        const alias = rawAlias.trim().slice(0, MAX_ALIAS_LENGTH);
        if (!alias) continue;
        result[account] = alias;
    }
    return result;
}

/** 显示绑定：哪个实体做主状态 / 副状态1 / 副状态2（格式非法一律置空）。 */
function normalizeEspBindings(value) {
    const src = value && typeof value === 'object' ? value : {};
    const bindings = {};
    for (const slot of ['main', 's1', 's2']) {
        const entityId = String(src[slot] || '').trim().slice(0, 128);
        bindings[slot] = ESP_ENTITY_RE.test(entityId) ? entityId : '';
    }
    return bindings;
}

/**
 * 屏幕字库只覆盖 GB2312 + ASCII：把常见的排版符号折成等价 ASCII。
 * 例如从手机输入法打出的「温度 −」用的是 U+2212（数学减号），不在字库里会显示成空白。
 */
function normalizeEspOnscreenText(value) {
    return String(value || '')
        .replace(/[\u2212\u2010-\u2015\uff0d]/g, '-')
        .replace(/\uff0b/g, '+');
}

/**
 * 槽位显示名：`{ "1": "蓝色按钮", "2": "红色按钮" }`。
 *
 * 槽位号是设备上的物理按键编号，后台和屏幕提示默认只显示数字；
 * 这里允许给每个槽位起一个名字，屏幕底部提示就变成「蓝色按钮:空调开关」。
 * 只认 1..8，空名称视为未设置（继续显示数字）。
 */
function normalizeEspSlotNames(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out = {};
    for (const [rawSlot, rawName] of Object.entries(value)) {
        const slot = Number(rawSlot);
        if (!Number.isInteger(slot) || slot < 1 || slot > MAX_ESP_BUTTONS) continue;
        const name = normalizeEspOnscreenText(String(rawName == null ? '' : rawName).trim().slice(0, 16));
        if (name) out[String(slot)] = name;
    }
    return out;
}

/**
 * 熄屏配置（设备级）：人体感应亮屏后，人离开多少秒熄屏。
 * 0 = 常亮；上限 30 分钟，避免误填超大值导致屏幕永不熄。
 */
function normalizeEspScreen(value) {
    const raw = value && typeof value === 'object' ? value : {};
    const seconds = Number(raw.onSeconds);
    const onSeconds = Number.isFinite(seconds) && seconds > 0
        ? Math.min(Math.round(seconds), 1800)
        : 0;
    return { onSeconds };
}

/**
 * 每页状态栏配置（v0.5 由设备级下沉到页面级）：显示/隐藏 + 元素勾选。
 * 缺省时给「按现状」的安全默认：页码 + 时间 + WiFi 图标开，IP/RSSI 关。
 * 128×64 单行放不下全部元素，勾选过多由 admin 预览提示、不自动删。
 */
function normalizeEspStatusBar(value) {
    const raw = value && typeof value === 'object' ? value : {};
    const on = (key, fallback) => (typeof raw[key] === 'boolean' ? raw[key] : fallback);
    return {
        enabled: on('enabled', true),
        showPage: on('showPage', true),
        showTime: on('showTime', true),
        showWifiIcon: on('showWifiIcon', true),
        showRssi: on('showRssi', false),
        showIp: on('showIp', false),
        showBatt: on('showBatt', false),
        showVolt: on('showVolt', false),
    };
}

/**
 * 人体感应状态（设备上报 pir: 0/1）。
 * lastEnterAt / lastLeaveAt 只在状态跳变时刷新，避免每次心跳都把时间改成「刚刚」。
 * 未接感应或老固件从来不上报时返回 null，后台显示「未接」。
 */
function normalizeEspPresence(value) {
    if (!value || typeof value !== 'object') return null;
    return {
        present: value.present === true,
        lastEnterAt: Number(value.lastEnterAt) || 0,
        lastLeaveAt: Number(value.lastLeaveAt) || 0,
        updatedAt: Number(value.updatedAt) || 0,
    };
}

/** 设备类型 key 只做格式校验，不认识的自定义 key 交给字典层回落。 */
function normalizeEspTypeKey(value) {
    const raw = String(value || '').trim();
    return /^[a-z][a-z0-9_]{0,39}$/i.test(raw) ? raw : '';
}

/** 自定义模板：单行文案，`|` 是文本协议分隔符，必须挡掉；换行直接去掉、不插空格（要空格用户自己打）。 */
function normalizeEspTemplate(value) {
    return String(value || '')
        .replace(/\|/g, ' ')
        .replace(/[\r\n]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        // 模板里是完整 entity_id（含封装 token），单条可达数十字符；屏幕拿到的是
        // 渲染后的短文本，所以这里留出多实体同屏配置的余量，不再卡在 160。
        .slice(0, 1000);
}

/** 值替换表：允许多行，`on=开启` / `off=关闭`；只挡掉协议分隔符 `|`。 */
function normalizeEspValueMap(value) {
    return String(value || '')
        .replace(/\r/g, '')
        .replace(/\|/g, ' ')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 50)
        .join('\n')
        .slice(0, 800);
}

/**
 * 按实体的值替换表：一行一个实体，`entity_id: on=有人, off=无人`。
 *
 * 只用于服务端渲染（不下发设备），所以不需要挡 `|`；
 * 实体名固定在前，冒号后的内容复用全局值替换的解析规则。
 */
function normalizeEspEntityValueMap(value) {
    return String(value || '')
        .replace(/\r/g, '')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => {
            const idx = line.search(/[:：]/);
            if (idx <= 0) return false;
            return ESP_VALUE_TARGET_RE.test(line.slice(0, idx).trim());
        })
        .slice(0, 50)
        .join('\n')
        .slice(0, 2000);
}

/**
 * 单个「动作」字段归一：kind/action/param/entityId/sceneId/remoteTarget/recMode。
 *
 * 按键的单击动作与三个手势（单击/双击/长按）共用同一套白名单。
 * `fallbackAction` 留给历史配置（没写 action 默认 toggle）；手势里不传，
 * 缺少动作即视为无效（勾了开关但没选动作＝未开通）。
 */
function normalizeEspActionPart(raw, fallbackAction) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.kind === 'music') {
        try {
            const spec = JSON.parse(String(raw.param || '{}'));
            const normalized = require('./music').normalizeMusicCommand(spec);
            if (normalized.source === 'all') return null;
            return { kind: 'music', action: 'music', param: JSON.stringify(normalized), entityId: '', sceneId: '', recMode: '', remoteTarget: '' };
        } catch (_) { return null; }
    }
    const rawActionText = String(raw.action || fallbackAction || '').trim();
    if (!rawActionText) return null;
    // 动作别名：原型里「回首页」写成 home，统一归一到 home_page。
    const rawAction = rawActionText === 'home' ? 'home_page' : rawActionText;
    // 手动控制（场景）：按下按键直接执行「智能」页里配好的那组动作，不用在
    // 自动化的按键触发里把动作再抄一遍。sceneId 只做格式校验——场景可能已被
    // 删除，这里丢掉整条按键会让用户的配置静默消失，改由按下时明确报错。
    const isScene = raw.kind === 'scene';
    // 录音键：长按在设备本地采集；recMode 决定录完是否试听、以及别的键位功能。
    // recMode 存 UI 的原始模式名（record/quick/...）；action 才用设备协议名
    // （record_quick/rec_send/...）。两者不能混存，否则后台回显会掉回第一项。
    const isRec = raw.kind === 'rec';
    // 现场配对码键：按下由服务端生成 8 位数字码随 press 回包下发到 OLED。
    const isTalkCode = raw.kind === 'talkcode';
    // 语音通话键：接听/挂断/拨号/删除/确定拨号 + 数字 0~9，不带实体。
    const isTalk = raw.kind === 'talk';
    const talkAction = isTalk ? String(raw.action || '').trim() : '';
    if (isTalk && !ESP_TALK_ACTIONS.has(talkAction)) return null;
    const recModeRaw = isRec ? String(raw.recMode || 'record').trim() : '';
    const recMode = isRec
        ? (ESP_REC_MODES.has(recModeRaw) ? recModeRaw
            : (Array.from(ESP_REC_MODES.entries()).find(([, act]) => act === recModeRaw) || [])[0] || 'record')
        : '';
    const sceneId = isScene ? String(raw.sceneId || '').trim() : '';
    if (isScene && !/^[A-Za-z0-9_-]{1,40}$/.test(sceneId)) return null;
    const isSys = !isScene && !isRec && ESP_SYS_ACTIONS.has(rawAction);
    // 遥控动作：命令必须登记在 REMOTE_COMMANDS 里，实体字段留空。
    const isRemote = raw.kind === 'remote';
    const remoteSpec = isRemote ? REMOTE_CMD_MAP.get(rawAction) : null;
    if (isRemote && !remoteSpec) return null;
    const entityId = isRemote || isScene || isRec || isTalkCode || isTalk ? '' : String(raw.entityId || '').trim().slice(0, 128);
    if (!isSys && !isRemote && !isScene && !isRec && !isTalkCode && !isTalk && !ESP_ENTITY_RE.test(entityId)) return null;
    // 动作可能是带参写法 `set_temperature(+0.5)` / `select_option(制冷)`；
    // 拆成 {action, param}，只按动作名做白名单校验，参数原样留给 callHaService。
    const m = rawAction.match(/^([a-z_]+)(?:\(([^)]*)\))?$/i);
    const action = isRec ? (ESP_REC_MODES.get(recMode) || 'record')
        : isRemote ? remoteSpec.cmd
            : isSys ? rawAction
                : isScene ? 'run'
                    : isTalkCode ? 'talkcode'
                        : isTalk ? talkAction
                            : (m && ESP_ACTION_KINDS.has(m[1]) ? m[1] : 'toggle');
    const param = isRec ? ''
        : isRemote ? normalizeRemoteParam(remoteSpec, raw.param)
            : (isSys || isScene || isTalkCode || isTalk) ? ''
                // 优先用动作串里的 `(+0.5)`；没有括号时回落到独立 param 字段，
                // 兼容「动作选 set_temperature、参数单独填」的配置。
                : ((m && m[2] != null ? m[2].slice(0, 40) : '')
                    || String(raw.param || '').trim().slice(0, 40));
    return {
        kind: isRec ? 'rec' : (isRemote ? 'remote' : (isSys ? 'sys' : (isScene ? 'scene'
            : (isTalkCode ? 'talkcode' : (isTalk ? 'talk' : 'ha'))))),
        // 只有手动控制按键带该字段；切到别的类型时自然清空，不留脏引用。
        sceneId,
        // 录音键细分模式（非录音键为空）。
        recMode,
        // 遥控按键各自的目标设备；非遥控按键不留该字段。
        remoteTarget: isRemote && REMOTE_TARGET_RE.test(String(raw.remoteTarget || '').trim())
            ? String(raw.remoteTarget).trim() : '',
        action,
        // 文本协议用 | 分隔，参数里的 | 会串段，统一换成空格。
        param: String(param || '').replace(/[|\r\n]/g, ' ').trim(),
        entityId: isSys || isRemote || isScene || isRec || isTalkCode || isTalk ? '' : entityId,
    };
}

const ESP_EMPTY_ACTION = Object.freeze({
    kind: 'ha', sceneId: '', recMode: '', remoteTarget: '', action: 'toggle', param: '', entityId: '',
});

/**
 * 三手势归一：单击固定开放，双击 / 长按各自独立开关 + 独立动作。
 *
 * 「单击」是按键固有能力，不允许关闭：只要配置里带 gestures，就强制
 * single.on=true。「双击 / 长按」未勾选（on=false）即不执行——哪怕动作字段
 * 里还留着上次配置的内容。旧配置完全没有 gestures 字段时，三项一律关闭，
 * 固件回落到「按下即单击」的旧路径（零延迟）。
 *
 * oled-7.57：录音改为点按 toggle，长按不再被固件占用，录音键的 long 也按
 * 普通手势归一，不再强制 on=false。老配置里被清掉的 long 可在后台重新勾选。
 */
function normalizeEspGestures(raw, legacySpec) {
    const rawG = raw && raw.gestures && typeof raw.gestures === 'object' ? raw.gestures : null;
    const pick = (key, fallback) => {
        const item = rawG && rawG[key];
        const spec = item && typeof item === 'object' ? normalizeEspActionPart(item) : null;
        return { on: Boolean(item && item.on === true && spec), ...(spec || fallback) };
    };
    const gestures = {
        single: rawG && rawG.single && typeof rawG.single === 'object'
            ? pick('single', legacySpec) : { on: false, ...legacySpec },
        double: rawG && rawG.double && typeof rawG.double === 'object'
            ? pick('double', ESP_EMPTY_ACTION) : { on: false, ...ESP_EMPTY_ACTION },
        long: rawG && rawG.long && typeof rawG.long === 'object'
            ? pick('long', ESP_EMPTY_ACTION) : { on: false, ...ESP_EMPTY_ACTION },
    };
    // 单击能力固定开启；旧配置（无 gestures）保持三项全关，走旧固件路径。
    if (rawG) gestures.single.on = true;
    return gestures;
}

/**
 * 单个按键归一（白名单）。
 *
 * `kind=sys` 是翻页/回首页这类系统动作，不需要实体；`kind=ha` 必须带合法
 * entity_id，且动作名落在白名单里。非法项直接丢弃，避免把设备变成任意
 * 服务调用器。`slot=0` 表示只在网页里点，不绑物理按键。
 *
 * 顶层动作字段 = 单击动作（旧固件/旧配置兼容）；三手势另存 gestures。
 */
function normalizeEspButton(raw, index, usedSlots, rfIds) {
    if (!raw || typeof raw !== 'object') return null;
    const legacySpec = normalizeEspActionPart(raw, 'toggle');
    if (!legacySpec) return null;
    const gestures = normalizeEspGestures(raw, legacySpec);
    // 顶层镜像单击手势（即使单击开关没开，也保留动作给旧固件用）。
    const top = gestures.single;
    let id = String(raw.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) id = `b${index + 1}`;
    const name = normalizeEspOnscreenText(String(raw.name || raw.label || '').trim().replace(/[|\r\n]/g, ' ').slice(0, 40)) || top.entityId || (top.kind === 'scene' ? '手动控制' : (top.kind === 'rec' ? ESP_REC_NAME[top.recMode] || '录音' : (top.kind === 'talk' ? ESP_TALK_NAME[top.action] || '语音通话' : top.action)));
    // 名称就是屏幕上显示的文字，不再另存「短标签」：底部提示行本来就会按
    // 自己的节拍滚动，放不下时自动走马灯，不需要提前缩成两个字。
    // 旧数据里的 label 可能是被截断的短名，这里统一以完整 name 为准。
    const label = name;
    // 槽位可以是物理按键 1..8，也可以是设备级 433 遥控键 id（如 rf1）。
    // 遥控键必须已在该设备的 espRfKeys 里登记；已删除的键退化为「仅网页」。
    const rawSlot = raw.slot == null ? raw.button : raw.slot;
    let slot = 0;
    if (typeof rawSlot === 'string') {
        const rfId = rawSlot.trim();
        if (rfIds && rfIds.has(rfId)) slot = rfId;
    } else {
        const n = Number(rawSlot);
        if (Number.isInteger(n) && n >= 1 && n <= MAX_ESP_BUTTONS) slot = n;
    }
    // 同一页一个槽位只能绑一个动作：重复的自动降级为「仅网页」，避免按键歧义。
    if (slot !== 0 && usedSlots && usedSlots.has(slot)) slot = 0;
    if (slot !== 0 && usedSlots) usedSlots.add(slot);
    return {
        id,
        name,
        label,
        entityId: top.entityId,
        kind: top.kind,
        sceneId: top.sceneId,
        recMode: top.recMode,
        remoteTarget: top.remoteTarget,
        action: top.action,
        param: top.param,
        slot,
        enabled: raw.enabled !== false,
        gestures,
    };
}

/**
 * 遥控命令参数归一：只有带 args 的命令才保留参数。
 *
 * - enum：必须落在 options 里，非法值回落到第一项；
 * - number：取整并夹在 [min,max] 内，非法值取 min（通常 0）；
 * - text：原样保留（去首尾空白、截 40 字），交给客户端按频道名匹配。
 * 其余命令一律返回空串，避免把脏参数投给对端。
 */
function normalizeRemoteParam(spec, value) {
    const arg = spec && spec.args && spec.args[0];
    if (!arg) return '';
    const raw = String(value == null ? '' : value).trim().slice(0, 40);
    if (arg.type === 'number') {
        const num = Number(raw);
        const min = Number.isFinite(arg.min) ? arg.min : 0;
        const max = Number.isFinite(arg.max) ? arg.max : 999;
        const safe = Number.isFinite(num) ? Math.min(max, Math.max(min, Math.round(num))) : min;
        return String(safe);
    }
    if (arg.type === 'text') return raw;
    const values = (arg.options || []).map((item) => item.value);
    if (values.includes(raw)) return raw;
    return values[0] || '';
}

/** 目标设备的实体 id：`remote.<设备主键>`（点号换成下划线，符合模板占位符格式）。 */
function remoteEntityId(deviceId) {
    return `remote.${String(deviceId || '').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase()}`;
}

/** 按设备类型过滤能力表：kind 为空的命令两类设备都支持。 */
function remoteCapabilities(kind) {
    return REMOTE_COMMANDS
        .filter((item) => !item.kind || item.kind === kind)
        .map((item) => ({
            cmd: item.cmd,
            label: item.label,
            args: item.args || [],
        }));
}

/** 遥控命令信封：与 home/TV 端 EnvelopeBuilder 的 cmd 帧一致。 */
function remoteCommandArgs(action) {
    const spec = REMOTE_CMD_MAP.get(action.action);
    const arg = spec && spec.args && spec.args[0];
    if (!arg || action.param === '' || action.param == null) return {};
    return { [arg.key]: arg.type === 'number' ? Number(action.param) : action.param };
}

// 模板里 `{remote.<设备id>.<字段>}` 可用的语义字段（白名单，防注入）。
// 字段名必须全小写字母：REMOTE_TPL_TOKEN_RE 只认 [a-z]+。
const REMOTE_STATE_FIELDS = ['page', 'channel', 'volume', 'sleep', 'sleepLeft', 'recchannel', 'rectime'];
// 匹配三段式遥控标签：`remote.android_xxx.channel`。设备 id 只含小写/数字/下划线。
const REMOTE_TPL_TOKEN_RE = /\{remote\.([a-z0-9_]+)\.([a-z]+)\}/g;

/**
 * 遥控设备实时状态拆成语义字段（ESP 模板标签用）。
 *
 * 上报帧的 scene 里：title=当前页、channelName=当前频道、volume=音量、
 * sleepTimer={active,remaining,label}=定时关闭、recording={active,channel,elapsed,label}=录制。
 * 客户端旧版本没有 sleepTimer/recording，缺失时对应字段回落空串，不报错。
 */
function remoteStateFields(state) {
    const blank = {
        page: '', channel: '', volume: '', sleep: '', sleepLeft: '',
        recchannel: '', rectime: '', text: '',
    };
    if (!state || typeof state !== 'object') return blank;
    const scene = state.scene && typeof state.scene === 'object' ? state.scene : null;
    if (!scene) return blank;
    const page = scene.title != null ? String(scene.title) : '';
    const channel = scene.channelName != null ? String(scene.channelName) : '';
    const rawVolume = scene.volume != null ? scene.volume
        : (state.volume != null ? state.volume : null);
    const volume = rawVolume != null && Number.isFinite(Number(rawVolume))
        ? String(Number(rawVolume)) : '';
    const sleepTimer = scene.sleepTimer && typeof scene.sleepTimer === 'object'
        ? scene.sleepTimer : null;
    const sleepActive = Boolean(sleepTimer && sleepTimer.active);
    const sleep = sleepActive ? '开启' : '关闭';
    const sleepLeft = sleepActive
        ? (sleepTimer.label != null ? String(sleepTimer.label) : '')
        : '';
    // 录制：仅在录制中暴露频道与时长，停录后回落空串（避免旧值误导）。
    const recording = scene.recording && typeof scene.recording === 'object'
        ? scene.recording : null;
    const recordingActive = Boolean(recording && recording.active);
    const recchannel = recordingActive && recording.channel != null
        ? String(recording.channel) : '';
    const rectime = recordingActive && recording.label != null
        ? String(recording.label) : '';
    const parts = [];
    if (channel) parts.push(channel);
    else if (page) parts.push(page);
    if (volume) parts.push(`音量${volume}`);
    if (recordingActive) parts.push(`录制${recchannel} ${rectime}`.trim());
    return {
        page, channel, volume, sleep, sleepLeft, recchannel, rectime,
        text: parts.join(' '),
    };
}

/** 实时状态摘要：模板 `{remote.xxx}` 显示「珠江台 音量20」。 */
function remoteStateText(state) {
    return remoteStateFields(state).text;
}

/** 单页归一：页面名 + 图标 + 显示类型/绑定 + 按键表 + 翻页/空闲策略。 */
function normalizeEspPage(raw, index, rfIds) {
    if (!raw || typeof raw !== 'object') return null;
    let id = String(raw.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) id = `p${index + 1}`;
    const name = String(raw.name || '').trim().replace(/[|\r\n]/g, ' ').slice(0, 20) || `页面 ${index + 1}`;
    const icon = String(raw.icon || '').trim().slice(0, 2);
    const buttons = [];
    const usedSlots = new Set();
    const seenIds = new Set();
    const rawButtons = Array.isArray(raw.buttons) ? raw.buttons : [];
    for (const item of rawButtons) {
        if (buttons.length >= MAX_ESP_BUTTONS_PER_PAGE) break;
        const button = normalizeEspButton(item, buttons.length, usedSlots, rfIds);
        if (!button) continue;
        while (seenIds.has(button.id)) button.id = `${button.id}x`;
        seenIds.add(button.id);
        buttons.push(button);
    }
    const idleRaw = Number(raw.idle);
    const idle = Number.isFinite(idleRaw) && idleRaw > 0 ? Math.min(Math.round(idleRaw), 3600) : 0;
    // 特殊页：来电页 incoming / 拨号页 dial。普通状态下不可进入，只由通话状态自动跳转。
    const specialRaw = String(raw.special || '').trim();
    const special = specialRaw === 'incoming' || specialRaw === 'dial' ? specialRaw : '';
    return {
        id,
        name,
        icon,
        special,
        deviceType: normalizeEspTypeKey(raw.deviceType),
        bindings: normalizeEspBindings(raw.bindings),
        // 自定义显示模板与值替换：留空则完全走设备类型字典。
        // 4 个模板位：主/副恒定可用；行3/行4 由页面名/按键提示的显示开关「让位」而来，
        // 老配置没有这两个字段时留空，屏幕行为与升级前一致。
        tplMain: normalizeEspTemplate(raw.tplMain),
        tplSub: normalizeEspTemplate(raw.tplSub),
        tplLine3: normalizeEspTemplate(raw.tplLine3),
        tplLine4: normalizeEspTemplate(raw.tplLine4),
        showTitle: raw.showTitle !== false,
        showKeys: raw.showKeys !== false,
        valueMap: normalizeEspValueMap(raw.valueMap),
        entityValueMap: normalizeEspEntityValueMap(raw.entityValueMap),
        // 绑定的遥控设备（中控/电视主键）；空串 = 这页仍是普通 HA 页面。
        remoteTarget: REMOTE_TARGET_RE.test(String(raw.remoteTarget || '').trim())
            ? String(raw.remoteTarget).trim()
            : '',
        buttons,
        loop: raw.loop !== false,
        idle,
        // 每页状态栏：老页面缺省时给安全默认（页码+时间+WiFi图标），行为近似现状。
        statusBar: normalizeEspStatusBar(raw.statusBar),
        // 图片：服务端下发的 1-bit 点阵（base64），不烧固件。单图 ≤2KB。
        image: normalizeEspImage(raw.image),
    };
}

/** 页面图片：{data(base64), invert}；data 超长/非法则丢弃，不阻塞页面保存。 */
function normalizeEspImage(value) {
    const raw = value && typeof value === 'object' ? value : {};
    const data = typeof raw.data === 'string' && raw.data.length <= 4096 ? raw.data : '';
    // enabled 由「显示图片」勾选控制；空数据时强制关掉，避免留下空壳开关。
    return { data, invert: raw.invert === true, enabled: raw.enabled === true && !!data };
}

/**
 * 旧数据迁移：平铺 espActions（带 page/button）+ 设备级 espDisplay →
 * 页面数组。只读路径调用，用户无感；下一次保存时落成新结构。
 */
function migrateEspActionsToPages(actions, display, deviceName) {
    const groups = new Map();
    for (const item of actions) {
        if (!item || typeof item !== 'object') continue;
        const page = Number(item.page) || 1;
        if (!groups.has(page)) groups.set(page, []);
        groups.get(page).push(item);
    }
    const disp = display && typeof display === 'object' ? display : {};
    const pages = [];
    for (const [pageNo, items] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
        pages.push({
            id: `p${pageNo}`,
            // 第 1 页沿用设备名做标题，保持旧版屏幕的观感；后续页面用通用名。
            name: pageNo === 1 && deviceName ? deviceName : `页面 ${pageNo}`,
            icon: '',
            // 旧的设备级分类/绑定只对第 1 页有意义，其余页保持未分类。
            deviceType: pageNo === 1 ? normalizeEspTypeKey(disp.deviceType) : '',
            bindings: pageNo === 1 ? normalizeEspBindings(disp.bindings) : { main: '', s1: '', s2: '' },
            tplMain: '',
            tplSub: '',
            tplLine3: '',
            tplLine4: '',
            showTitle: true,
            showKeys: true,
            valueMap: '',
            entityValueMap: '',
            remoteTarget: '',
            buttons: items.map((item) => ({
                id: item.id,
                name: item.name,
                label: item.name || item.label || '',
                kind: item.sys ? 'sys' : 'ha',
                action: item.action,
                param: item.param,
                entityId: item.entityId,
                slot: item.button || 0,
                enabled: item.enabled === true,
            })),
            loop: true,
            idle: 0,
            statusBar: normalizeEspStatusBar(null),
            image: { data: '', invert: false },
        });
    }
    return pages;
}

/**
 * 设备本地配置（远程下发）：按键映射、角色、休眠、自动更新等原本只能在设备
 * 自己的设置页改，设备深睡后根本连不上。这里在服务端存一份「期望值」，
 * 带版本号 ver；设备心跳发现版本变了就拉取并写入 NVS。
 */
function normalizeEspCfg(value) {
    const src = value && typeof value === 'object' ? value : {};
    const clamp = (n, min, max, fallback) => {
        const v = Number(n);
        if (!Number.isFinite(v)) return fallback;
        return Math.min(max, Math.max(min, Math.round(v)));
    };
    const pins = Array.isArray(src.pins)
        ? src.pins.slice(0, MAX_ESP_BUTTONS).map((p) => {
            const n = Number(p);
            return Number.isInteger(n) && n >= 0 && n <= 48 ? n : -1;
        })
        : [];
    return {
        role: src.role === 'slave' ? 'slave' : 'master',
        masterMac: typeof src.masterMac === 'string' ? src.masterMac.trim().toUpperCase().slice(0, 32) : '',
        autoUpdate: src.autoUpdate !== false,
        // oled-7.87：播放/等待应答期间暂停常驻语音识别（默认开）。
        // 唤醒词模型会把喇叭回声听成命中，触发词表动作打断播放。
        kwsQuietOnPlay: src.kwsQuietOnPlay !== false,
        kwsDiagnostic: src.kwsDiagnostic === true,
        // 音乐播放时是否长期保持音乐屏（默认关：仅状态变化时短暂提示后回主屏）
        musicKeepScreen: src.musicKeepScreen === true,
        idleSleep: clamp(src.idleSleep, 0, 3600, 0),
        otaCheckSec: clamp(src.otaCheckSec, 300, 21600, 21600),
        pirPin: Number.isInteger(Number(src.pirPin)) ? Number(src.pirPin) : -1,
        netSlot: clamp(src.netSlot, 0, MAX_ESP_BUTTONS, 0),
        batPin: Number.isInteger(Number(src.batPin)) ? Number(src.batPin) : -1,
        batDiv: clamp(src.batDiv, 1, 10, 2),
        pins,
        // 版本号用「秒级时间戳」：设备端是 uint32，毫秒会溢出。
        ver: (() => {
            const raw = Number(src.ver) || 0;
            return raw > 4000000000 ? Math.floor(raw / 1000) : raw;
        })(),
    };
}

/** 设备上报的槽位→GPIO 映射：`[{slot:1,pin:4}]`，只做展示与诊断，不反向下发。 */
function normalizeEspButtons(value) {
    if (!Array.isArray(value)) return [];
    const list = [];
    const seen = new Set();
    for (const raw of value) {
        if (!raw || typeof raw !== 'object') continue;
        const slot = Number(raw.slot);
        const pin = Number(raw.pin);
        if (!Number.isInteger(slot) || slot < 1 || slot > MAX_ESP_BUTTONS) continue;
        if (!Number.isInteger(pin) || pin < 0 || pin > 48) continue;
        if (seen.has(slot)) continue;
        seen.add(slot);
        list.push({ slot, pin });
        if (list.length >= MAX_ESP_BUTTONS) break;
    }
    return list.sort((a, b) => a.slot - b.slot);
}

/** 页面数组归一 + 旧数据自动迁移（传了 espPages 就忽略旧字段）。 */
function normalizeEspPages(value, legacyActions, legacyDisplay, deviceName, rfIds) {
    let rawPages = Array.isArray(value) ? value : [];
    if (!rawPages.length && Array.isArray(legacyActions) && legacyActions.length) {
        rawPages = migrateEspActionsToPages(legacyActions, legacyDisplay, deviceName);
    }
    const pages = [];
    const specials = [];
    const seenIds = new Set();
    const seenSpecial = new Set();
    for (const raw of rawPages) {
        const wantSpecial = raw && typeof raw === 'object'
            && (raw.special === 'incoming' || raw.special === 'dial') ? raw.special : '';
        if (wantSpecial) {
            if (seenSpecial.has(wantSpecial)) continue;
            const page = normalizeEspPage(raw, pages.length + specials.length, rfIds);
            if (!page) continue;
            while (seenIds.has(page.id)) page.id = `${page.id}x`;
            seenIds.add(page.id);
            seenSpecial.add(wantSpecial);
            specials.push(page);
            continue;
        }
        if (pages.length >= MAX_ESP_PAGES) continue;
        const page = normalizeEspPage(raw, pages.length, rfIds);
        if (!page) continue;
        while (seenIds.has(page.id)) page.id = `${page.id}x`;
        seenIds.add(page.id);
        pages.push(page);
    }
    // 普通页在前（下标 0..n-1 与固件页码一致），特殊页固定追加在末尾。
    return pages.concat(specials);
}

/**
 * 儿童模式配置校验（方案 §2.2 配置结构，PUT parental body 分支用）。
 *
 * 取舍（整体拒绝 vs 逐字段归一）：
 * - **整体拒绝（throw → jsonFail）**：结构/类型/枚举/数值非法——`mode` 缺失或
 *   枚举外、`profileMode`/`unlockMode` 枚举外、`children`/名单字段非数组、
 *   档案 id/name 缺失、限额为负或非数值、`quietHours` 条目格式非法。理由：
 *   静默归一会让家长误以为规则已生效（白名单被清空 = 没生效，格式错的
 *   禁看时段被丢 = 没禁）。
 * - **安全归一**：字符串裁剪到长度上限、名单去重/截断、`age` 取整、
 *   缺失的可选字段补默认值（与 Flutter 端 `ParentalConfig.fromJson` 默认一致）。
 *
 * 返回 null 表示清除 parental（body 给 `parental: null` 或字段缺失时读路径）。
 */
function normalizeParental(value) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('parental 必须是对象或 null');
    }
    // mode 是全局总开关：必填且只能 off|on（缺失或拼错整体拒绝，避免静默不生效）。
    if (value.mode !== 'off' && value.mode !== 'on') {
        throw new Error('parental.mode 必须是 off 或 on');
    }
    // 解锁方式：缺失默认 remote（与客户端 fromJson 一致）；给出但非法 → 拒绝。
    let unlockMode = 'remote';
    if (value.unlockMode !== undefined && value.unlockMode !== null) {
        if (value.unlockMode !== 'remote' && value.unlockMode !== 'pin' && value.unlockMode !== 'arith' && value.unlockMode !== 'quiz') {
            throw new Error('parental.unlockMode 必须是 remote、pin、arith 或 quiz');
        }
        unlockMode = value.unlockMode;
    }
    if (value.pin !== undefined && value.pin !== null && typeof value.pin !== 'string') {
        throw new Error('parental.pin 必须是字符串');
    }
    if (value.ownerAccount !== undefined && value.ownerAccount !== null && typeof value.ownerAccount !== 'string') {
        throw new Error('parental.ownerAccount 必须是字符串');
    }
    // activeChildIds：电视端持久化自己的选择，后台一般不下发；给则必须是字符串数组。
    const activeChildIds = normalizeParentalIdList(value.activeChildIds, 'parental.activeChildIds');

    if (value.children !== undefined && value.children !== null && !Array.isArray(value.children)) {
        throw new Error('parental.children 必须是数组');
    }
    const rawChildren = Array.isArray(value.children) ? value.children : [];
    if (rawChildren.length > MAX_PARENTAL_CHILDREN) {
        throw new Error(`parental.children 最多 ${MAX_PARENTAL_CHILDREN} 个档案`);
    }
    const children = [];
    const seenIds = new Set();
    rawChildren.forEach((child, index) => {
        const at = `parental.children[${index}]`;
        if (!child || typeof child !== 'object' || Array.isArray(child)) {
            throw new Error(`${at} 必须是对象`);
        }
        if (typeof child.id !== 'string' || !child.id.trim() || child.id.trim().length > 64) {
            throw new Error(`${at}.id 必须是非空字符串（≤64 字符）`);
        }
        const id = child.id.trim();
        if (seenIds.has(id)) throw new Error(`${at}.id 重复：${id}`);
        seenIds.add(id);
        if (typeof child.name !== 'string' || !child.name.trim()) {
            throw new Error(`${at}.name 必须是非空字符串`);
        }
        // 档位：缺失默认 mild（与客户端 fromJson 一致）；给出但非法 → 拒绝。
        let profileMode = 'mild';
        if (child.profileMode !== undefined && child.profileMode !== null) {
            if (child.profileMode !== 'mild' && child.profileMode !== 'strict') {
                throw new Error(`${at}.profileMode 必须是 mild 或 strict`);
            }
            profileMode = child.profileMode;
        }
        // age：缺失/null = 未知；给出则必须是 0~150 的数值。
        let age;
        if (child.age !== undefined && child.age !== null) {
            if (typeof child.age !== 'number' || !Number.isFinite(child.age) || child.age < 0 || child.age > 150) {
                throw new Error(`${at}.age 必须是 0~150 的数值`);
            }
            age = Math.trunc(child.age);
        }
        // 限额：缺失默认 0（不启用）；给出则必须是非负数值（负数/非数值拒绝）。
        const sessionLimitMin = normalizeParentalLimit(child.sessionLimitMin, `${at}.sessionLimitMin`);
        const dailyLimitMin = normalizeParentalLimit(child.dailyLimitMin, `${at}.dailyLimitMin`);
        if (child.locked !== undefined && child.locked !== null && typeof child.locked !== 'boolean') {
            throw new Error(`${at}.locked 必须是布尔值`);
        }
        // avatar：可选字段；缺省 → 客户端回落（preset 或派生）；给出则必须是
        // preset:xxx 或 http(s):// 开头的 URL（长度 ≤ 512）；禁止外链白名单以外。
        let avatar;
        if (child.avatar !== undefined && child.avatar !== null && child.avatar !== '') {
            if (typeof child.avatar !== 'string') {
                throw new Error(`${at}.avatar 必须是字符串`);
            }
            const trimmed = child.avatar.trim();
            if (trimmed.length > MAX_AVATAR_URL_LEN) {
                throw new Error(`${at}.avatar 长度不能超过 ${MAX_AVATAR_URL_LEN} 字符`);
            }
            if (AVATAR_PRESET_RE.test(trimmed) || AVATAR_URL_RE.test(trimmed)) {
                avatar = trimmed;
            } else {
                throw new Error(`${at}.avatar 必须是 preset:xxx 或以 http(s):// 开头的 URL`);
            }
        }
        children.push({
            id,
            name: child.name.trim().slice(0, 40),
            ...(age !== undefined ? { age } : {}),
            profileMode,
            locked: child.locked === true,
            ...(avatar !== undefined ? { avatar } : {}),
            hideGroups: normalizeParentalNameList(child.hideGroups, `${at}.hideGroups`),
            hideChannels: normalizeParentalNameList(child.hideChannels, `${at}.hideChannels`),
            allowGroups: normalizeParentalNameList(child.allowGroups, `${at}.allowGroups`),
            allowChannels: normalizeParentalNameList(child.allowChannels, `${at}.allowChannels`),
            sessionLimitMin,
            dailyLimitMin,
            quietHours: normalizeParentalQuietHours(child.quietHours, `${at}.quietHours`),
            // 档案引用共享：本档案可被引用的家长号白名单（owner opt-in）。
            // 默认 []＝不对任何其他家长分享；只在共享页显式指定后才有值。
            sharedTo: parentalShare.normalizeSharedTo(child.sharedTo, `${at}.sharedTo`),
        });
    });

    // 档案引用共享：本台「引用进来」的档案坐标（只存指针不存副本）。
    const shared = parentalShare.normalizeSharedRefs(value.shared);

    return {
        mode: value.mode,
        activeChildIds,
        children,
        shared,
        unlockMode,
        pin: typeof value.pin === 'string' ? value.pin.trim().slice(0, 32) : '',
        ownerAccount: typeof value.ownerAccount === 'string' ? value.ownerAccount.trim().slice(0, 64) : '',
    };
}

/** 限额字段：缺失/null → 0（不启用）；给出则必须是非负数值。 */
function normalizeParentalLimit(value, field) {
    if (value === undefined || value === null) return 0;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error(`${field} 必须是非负数值`);
    }
    return Math.trunc(value);
}

/** 名单字段（hide/allow 四件套）：缺失 → []；非数组或元素非字符串 → 拒绝（静默丢条目会让规则看似生效实则失效）。 */
function normalizeParentalNameList(value, field) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error(`${field} 必须是数组`);
    for (const item of value) {
        if (typeof item !== 'string') throw new Error(`${field} 的元素必须是字符串`);
    }
    return normalizeStringList(value, MAX_PARENTAL_LIST);
}

/** id 列表（activeChildIds）：缺失 → []；结构非法 → 拒绝；字符串条目去重截断。 */
function normalizeParentalIdList(value, field) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error(`${field} 必须是数组`);
    for (const item of value) {
        if (typeof item !== 'string') throw new Error(`${field} 的元素必须是字符串`);
    }
    const list = [];
    for (const item of value) {
        const id = item.trim();
        if (!id || id.length > 64) continue;
        if (!list.includes(id)) list.push(id);
        if (list.length >= MAX_PARENTAL_CHILDREN) break;
    }
    return list;
}

/** 禁看时段：缺失 → []；非数组/条目格式非法 → 拒绝（拼错的时段静默失效会让家长误以为已禁）。 */
function normalizeParentalQuietHours(value, field) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error(`${field} 必须是数组`);
    const list = [];
    for (const item of value) {
        if (typeof item !== 'string') throw new Error(`${field} 的元素必须是字符串`);
        const text = item.trim();
        if (!PARENTAL_QUIET_HOURS_RE.test(text)) {
            throw new Error(`${field} 条目格式必须是 HH:MM-HH:MM：${item}`);
        }
        // 起止相同 = 全天不生效的空条目（Flutter 端 tryParse 同样判无效），视为拼错。
        if (text.slice(0, 5) === text.slice(6, 11)) {
            throw new Error(`${field} 起止时间不能相同：${item}`);
        }
        if (!list.includes(text)) list.push(text);
        if (list.length >= MAX_PARENTAL_LIST) break;
    }
    return list;
}

/**
 * 答题解锁题库校验（单档案整库替换语义，PUT /api/admin/parental/quiz 用）。
 *
 * 结构/类型/范围非法一律 throw（整体拒绝），避免家长以为题目已生效；
 * 文案裁剪、选项去重属于安全归一。题量上限 [MAX_QUIZ_PER_CHILD]。
 */
function normalizeQuizQuestions(value) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error('questions 必须是数组');
    if (value.length > MAX_QUIZ_PER_CHILD) {
        throw new Error(`单档案题库最多 ${MAX_QUIZ_PER_CHILD} 题`);
    }
    const seenIds = new Set();
    const list = value.map((raw, index) => {
        const at = `questions[${index}]`;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error(`${at} 必须是对象`);
        }
        if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.trim().length > 64) {
            throw new Error(`${at}.id 必须是非空字符串（≤64 字符）`);
        }
        const id = raw.id.trim();
        if (seenIds.has(id)) throw new Error(`${at}.id 重复：${id}`);
        seenIds.add(id);
        const type = raw.type === 'fill' ? 'fill' : (raw.type === 'choice' ? 'choice' : null);
        if (!type) throw new Error(`${at}.type 必须是 choice 或 fill`);
        const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, MAX_QUIZ_TEXT) : '';
        const promptImage = typeof raw.promptImage === 'string' ? raw.promptImage.trim() : '';
        if (promptImage && !QUIZ_IMAGE_URL_RE.test(promptImage)) {
            throw new Error(`${at}.promptImage 必须是题库图片地址`);
        }
        if (!prompt && !promptImage) throw new Error(`${at} 题干文案与题干图片不能同时为空`);
        if (type === 'choice') {
            if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > MAX_QUIZ_OPTIONS) {
                throw new Error(`${at}.options 必须是 2~${MAX_QUIZ_OPTIONS} 个选项`);
            }
            const options = raw.options.map((option, optionIndex) => {
                const oat = `${at}.options[${optionIndex}]`;
                const source = typeof option === 'string' ? { text: option } : option;
                if (!source || typeof source !== 'object' || Array.isArray(source)) {
                    throw new Error(`${oat} 必须是对象或字符串`);
                }
                const text = typeof source.text === 'string' ? source.text.trim().slice(0, MAX_QUIZ_TEXT) : '';
                const image = typeof source.image === 'string' ? source.image.trim() : '';
                if (image && !QUIZ_IMAGE_URL_RE.test(image)) {
                    throw new Error(`${oat}.image 必须是题库图片地址`);
                }
                if (!text && !image) throw new Error(`${oat} 文案与图片不能同时为空`);
                return { text, image };
            });
            const multiple = raw.multiple === true;
            const rawAnswers = Array.isArray(raw.answers) ? raw.answers : [];
            const answers = [];
            for (const item of rawAnswers) {
                if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item >= options.length) {
                    throw new Error(`${at}.answers 必须是选项下标的整数数组`);
                }
                if (!answers.includes(item)) answers.push(item);
            }
            if (answers.length === 0) throw new Error(`${at}.answers 至少包含一个正确选项`);
            if (!multiple && answers.length !== 1) throw new Error(`${at} 单选题只能有一个正确选项`);
            if (multiple && answers.length > options.length) throw new Error(`${at}.answers 超出选项范围`);
            return { id, type, prompt, promptImage, multiple, options, answers };
        }
        const rawAccept = Array.isArray(raw.accept) ? raw.accept : [];
        const accept = [];
        for (const item of rawAccept) {
            if (typeof item !== 'string') throw new Error(`${at}.accept 的元素必须是字符串`);
            const text = item.trim().slice(0, MAX_QUIZ_TEXT);
            if (!text) continue;
            if (!accept.includes(text)) accept.push(text);
            if (accept.length >= MAX_QUIZ_OPTIONS) break;
        }
        if (accept.length === 0) throw new Error(`${at}.accept 至少包含一个可接受答案`);
        return { id, type, prompt, promptImage, multiple: false, options: [], answers: [], accept };
    });
    return list;
}

function normalizeByHome(value) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    let count = 0;
    for (const [rawHome, rawList] of Object.entries(value)) {
        if (count >= MAX_LAYOUT_HOMES) break;
        const home = String(rawHome || '').trim();
        if (!home || home.length > MAX_HOME_NAME) continue;
        result[home] = normalizeStringList(rawList);
        count++;
    }
    return result;
}

function normalizeLayout(value) {
    const raw = value && typeof value === 'object' ? value : {};
    const updatedAt = Number.isFinite(Number(raw.updatedAt))
        ? Math.max(0, Math.trunc(Number(raw.updatedAt)))
        : 0;
    return {
        all: normalizeStringList(raw.all),
        byHome: normalizeByHome(raw.byHome),
        updatedAt,
        savedAt: Number.isFinite(Number(raw.savedAt))
            ? Math.max(0, Math.trunc(Number(raw.savedAt)))
            : 0,
    };
}

/**
 * oled-9.69 提问 VADNet 状态：设备心跳里带的 vad 字段。
 * ok=1 表示模型分区正常加载（m 为模型名，如 vadnet1_medium）；
 * ok=0 表示不可用（e 为原因：no-model/no-vadnet/no-handle/create/nomem）；
 * e='n/a' 表示该芯片没有 esp-sr（C6 从机），后台不报警。
 */
function normalizeVad(value) {
    if (!value || typeof value !== 'object') return null;
    const ok = Number(value.ok) === 1 ? 1 : 0;
    return {
        ok,
        m: typeof value.m === 'string' ? value.m.slice(0, 32) : '',
        e: typeof value.e === 'string' ? value.e.slice(0, 16) : '',
        at: Date.now(),
    };
}

function attachAdmin(app, options = {}) {
    const datasDir = path.resolve(options.datasDir);
    const registerUsersDir = path.resolve(options.registerUsersDir);
    const webAppPath = path.resolve(options.webAppPath || path.join(datasDir, '../build/web'));
    const onlineAccounts = typeof options.onlineAccounts === 'function'
        ? options.onlineAccounts
        : () => [];
    // realtime 未挂载时安全降级为空；parental 记录查询用。
    const eventsForAccounts = typeof options.eventsForAccounts === 'function'
        ? options.eventsForAccounts
        : () => [];
    // 由 server.js 注入：把配置变更推给在线设备（realtime 在 admin 之后挂载）。
    const pushDeviceConfig = typeof options.pushDeviceConfig === 'function'
        ? options.pushDeviceConfig
        : () => {};
    // 遥控命令投递：按设备通信账号推 cmd 帧，返回送达的连接数（未注入时为 0）。
    const pushRemoteCommand = typeof options.pushRemoteCommand === 'function'
        ? options.pushRemoteCommand
        : () => 0;
    // 遥控设备实时状态（场景/音量），模板 `{remote.xxx}` 用；未注入时为空。
    const remoteStateOf = typeof options.remoteState === 'function'
        ? options.remoteState
        : () => null;
    // 上传镜像转发实例（forward.js）；未注入时状态接口降级为不可用。
    const forward = options.forward || null;

    const adminDir = path.join(datasDir, 'admin');
    fs.mkdirSync(adminDir, { recursive: true });

    // ESP 系统变量服务（天气 / 农历 / 城市映射表），独立于 machines 配置。
    const espSys = createEspSys({
        adminDir,
        readJson,
        writeJson,
        log: (msg) => console.log(msg),
    });
    // 城市删除前的引用检查：扫描所有 ESP 页面模板里用到的 sys.weather.<id>。
    espSys.setReferencedIdsScanner(() => {
        const refs = new Set();
        for (const machine of Object.values(readMachines())) {
            for (const page of (machine.espPages || [])) {
                for (const tpl of [page.tplMain, page.tplSub]) {
                    const re = /\{sys\.weather\.([a-zA-Z0-9_]+)\}/g;
                    let m;
                    while ((m = re.exec(String(tpl || ''))) !== null) refs.add(m[1]);
                }
            }
        }
        return refs;
    });

    const machinesFile = path.join(adminDir, 'machines.json');
    // ESP 小屏控制 HA 用的连接信息（地址 + 长期令牌），由 admin 页维护。
    // 也可用环境变量 HA_BASE_URL / HA_TOKEN 提供，两者都没有时按键会明确报错。
    const haFile = path.join(adminDir, 'ha.json');
    // ESP 固件托管：admin 页上传 bin，设备检测到版本不同时自行下载写 OTA 槽。
    const firmwareDir = path.join(datasDir, 'firmware');
    fs.mkdirSync(firmwareDir, { recursive: true });
    const firmwareBin = path.join(firmwareDir, 'firmware.bin');
    const firmwareMeta = path.join(firmwareDir, 'meta.json');
    // 双芯片 OTA：S3 沿用上面的旧文件名（兼容既有发布），C6 单独一条轨。
    const firmwareBinC6 = path.join(firmwareDir, 'firmware-c6.bin');
    const firmwareMetaC6 = path.join(firmwareDir, 'meta-c6.json');
    const layoutsFile = path.join(adminDir, 'layouts.json');
    // 「智能」场景：手动控制 + 自动化（触发 → 动作）。settings 与 scenes 同文件。
    const scenesFile = path.join(adminDir, 'scenes.json');
    const secretFile = path.join(adminDir, 'secret.key');
    // 答题解锁题库：按「设备 → 儿童档案」独立存储，不塞进 machines.json，
    // 避免管理页保存 parental 时把题库冲掉，也避开 ws config 帧 128KiB 上限。
    const quizFile = path.join(adminDir, 'parental_quizzes.json');
    const quizImageDir = path.join(adminDir, 'parental-quiz-images');
    // 儿童档案头像：上传到 app_server（公网直链），本地只存索引 + sha256 去重。
    const avatarFile = path.join(adminDir, 'parental_avatars.json');
    const avatarImageDir = path.join(adminDir, 'parental-avatars');
    const MAX_AVATAR_IMAGE_BYTES = 2 * 1024 * 1024; // 客户端已压到 ≤300KB，留余量
    // 设备类型卡片图标：和头像走同一条镜像转发链路，但只存相对路径，避免 yuntu IP 写死在配置里。
    const cardIconFile = path.join(adminDir, 'card_icons.json');
    const cardIconDir = path.join(adminDir, 'card-icons');
    const MAX_CARD_ICON_BYTES = 2 * 1024 * 1024;
    const CARD_ICON_URL_RE = /^\/api\/files\/[A-Za-z0-9_-]{1,80}\/avatar$/;

    // D-02 家庭级主档案存储：按 childId 全局唯一，分配/本台设置按 deviceId。
    // 家庭级模型读路径参与；首次启用会从旧 machine.parental 迁移。
    const familyStore = new FamilyStore(path.join(adminDir, 'parental_family.json'));

    // 会话签名密钥：首次启动生成，之后保持不变（重启不会踢掉已登录会话）。
    let secret;
    try {
        if (fs.existsSync(secretFile)) {
            secret = fs.readFileSync(secretFile, 'utf8').trim();
        }
        if (!secret) {
            secret = crypto.randomBytes(32).toString('hex');
            fs.writeFileSync(secretFile, secret, { encoding: 'utf8', mode: 0o600 });
        }
    } catch (error) {
        console.error('[admin] 初始化会话密钥失败，使用临时密钥:', error.message);
        secret = crypto.randomBytes(32).toString('hex');
    }

    // ------------------------------------------------------------ 用户存储

    function userInfoPath(name) {
        return path.join(registerUsersDir, `${name}_info.txt`);
    }

    function passwordPath(name) {
        return path.join(registerUsersDir, name);
    }

    function readUserInfo(name) {
        const raw = readJson(userInfoPath(name), null);
        if (raw && typeof raw === 'object') return raw;
        return { id: 0, name, createdAt: new Date().toISOString() };
    }

    function writeUserInfo(name, info) {
        writeJson(userInfoPath(name), info);
    }

    function normalizeUser(info) {
        const name = String(info.name || '').trim();
        const isAdmin = info.role === 'admin' || name === ADMIN_USERNAME;
        // 角色归一（方案 §4.2 三级角色 admin | parent | user）：家长操作
        // 允许 parent + admin、拒绝 user——parent 原样透传、其余归一为 user；
        // 阶段 3 的家长操作入口按同一口径（role ∈ {parent, admin}）判定。
        let homes = null;
        try {
            homes = normalizeHomes(info.homes);
        } catch (_) {
            homes = null;
        }
        const rawDisplayName = typeof info.displayName === 'string'
            ? info.displayName.trim().slice(0, 40)
            : '';
        return {
            id: Number(info.id) || 0,
            name,
            // displayName 为空时回落账号 id（name）；displayNameSet 供后台区分「未设置」。
            displayName: rawDisplayName || name,
            displayNameSet: rawDisplayName !== '',
            role: isAdmin ? 'admin' : (info.role === 'parent' ? 'parent' : 'user'),
            homes,
            enabled: info.enabled !== false,
            createdAt: info.createdAt || '',
            loginTime: info.loginTime || '',
        };
    }

    // 角色排序权重：admin > parent > user（listUsers 排序用）。
    function roleRank(role) {
        return role === 'admin' ? 0 : role === 'parent' ? 1 : 2;
    }

    function listUsers() {
        let files = [];
        try {
            files = fs.readdirSync(registerUsersDir)
                .filter((file) => file.endsWith('_info.txt'));
        } catch (error) {
            console.error('[admin] 读取用户目录失败:', error.message);
            return [];
        }
        const users = [];
        for (const file of files) {
            const name = file.slice(0, -'_info.txt'.length);
            if (!safeUsername(name)) continue;
            users.push(normalizeUser(readUserInfo(name)));
        }
        users.sort((a, b) => {
            if (a.role !== b.role) return roleRank(a.role) - roleRank(b.role);
            return a.name.localeCompare(b.name, 'zh-CN');
        });
        return users;
    }

    // 启动时做一次轻量迁移：补齐 role，确保 honghao 是管理员。
    // 派生账号（<flavor>.<kind>.<设备号>）若历史数据缺 role，按账号规则补齐：
    // 家长端 parent.* 补 parent，其余补 user（不覆盖已显式设置的角色）。
    (function migrateUsers() {
        for (const user of listUsers()) {
            const info = readUserInfo(user.name);
            const nextRole = user.name === ADMIN_USERNAME
                ? 'admin'
                : (info.role || roleForNewAccount(user.name));
            const needsWrite = info.role !== nextRole;
            if (needsWrite) {
                info.role = nextRole;
                writeUserInfo(user.name, info);
            }
        }
    })();

    // ------------------------------------------------------------ 机器存储

    function readMachines() {
        const raw = readJson(machinesFile, {});
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const result = {};
        for (const [id, machine] of Object.entries(raw)) {
            if (!safeDeviceId(id) || !machine || typeof machine !== 'object') continue;
            result[id] = normalizeMachine(id, machine);
        }
        return result;
    }

    /**
     * 设备级家庭/房间归属（placement）：非 HA 设备（TV端 / ESP32-S3 / ESP32-C6）
     * 的米家式归属，与 homes 白名单、currentHome 上报字段完全无关。
     * 结构：{ home: string, room: string }，空串表示未归属。
     */
    function normalizePlacement(value) {
        if (!value || typeof value !== 'object') return { home: '', room: '' };
        const clean = (v) => String(v == null ? '' : v).trim().replace(/[\r\n|]/g, ' ').slice(0, MAX_HOME_NAME);
        return { home: clean(value.home), room: clean(value.room) };
    }

    /**
     * 设备上次死亡现场（oled-7.75）。固件 BootScene 在开机后前 3 次心跳里带上，
     * 说明「上一次停在哪个函数、跑了多久、是不是断电」。只作归因展示，
     * 不参与在线判定——在线仍以 lastSeen 为准。
     * kind: panic（rst=4 崩溃） / powerloss（NVS 快照恢复，断电） / reset（其它复位）
     */
    function normalizePrevDeath(value) {
        if (!value || typeof value !== 'object') return null;
        const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
        const str = (v, n) => (typeof v === 'string' ? v.replace(/[\r\n]/g, ' ').slice(0, n) : '');
        const rst = Math.round(Number(value.rst) || 0);
        const kind = value.kind === 'powerloss' || value.kind === 'panic'
            ? value.kind
            : (rst === 4 ? 'panic' : 'reset');
        return {
            phase: str(value.phase, 24),
            up: num(value.up),
            hang: num(value.hang),
            heapMin: num(value.heapMin),
            rst,
            mode: Math.round(Number(value.mode) || 0),
            fw: str(value.fw, 16),
            seq: num(value.seq),
            kind,
            at: num(value.at),
        };
    }

    /**
     * oled-7.76 内存水位：设备心跳里带的 mem 字段。
     * heap/min 是内部 SRAM（单位字节），ps 是 PSRAM 空闲，stk 是各任务剩余栈。
     * 这几个数字是判断「要不要缩栈 / 该把哪块搬 PSRAM」的唯一依据，必须落库。
     */
    function normalizeMem(value) {
        if (!value || typeof value !== 'object') return null;
        const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : 0);
        const stk = (value.stk && typeof value.stk === 'object') ? value.stk : {};
        return {
            heap: num(value.heap),
            min: num(value.min),
            ps: num(value.ps),
            stk: {
                net: num(stk.net),
                stream: num(stk.stream),
                i2s: num(stk.i2s),
                ota: num(stk.ota),
                loop: num(stk.loop),
            },
            at: num(value.at) || Date.now(),
        };
    }

    function normalizeMachine(id, machine) {
        let homes = null;
        try {
            homes = normalizeHomes(machine.homes);
        } catch (_) {
            homes = null;
        }
        // 儿童模式配置（方案 §2.2）：按白名单重建记录时必须保留 parental，
        // 否则 PUT 后立刻被丢掉。读路径对坏数据 try/catch 容错（丢弃不抛，
        // 单条损坏不能让整份 machines.json 读不出来）。
        let parental = null;
        try {
            parental = normalizeParental(machine.parental);
        } catch (_) {
            parental = null;
        }
        const owner = typeof machine.owner === 'string' ? machine.owner.trim() : '';
        const kind = machineKind(machine);
        // `owner` 表示「设备所属中控账号」，`parents` 只表示家长绑定关系，
        // 两者不再互相推导。中控设备不参与家长绑定：强制清空 parents，避免
        // 历史数据把中控误当成可管控的电视。家长端（parent）不是管控对象，
        // 但也不强行清空 parents（历史数据保留，其它按 tv 过滤的逻辑不会纳入它）。
        let parents = normalizeStringList(machine.parents, MAX_PARENT_ACCOUNTS);
        if (kind === 'home') {
            parents = [];
        }
        const nameInfo = normalizeMachineName(machine.name);
        // 433 遥控键是设备级实体：只存编码与显示名（旧版 espRf 的全局动作字段在
        // normalizeEspRfKeys 里丢弃，动作改由页面按键配置）。
        const rfKeySource = Array.isArray(machine.espRfKeys)
            ? machine.espRfKeys
            : (Array.isArray(machine.espRf) ? machine.espRf : []);
        const espRfKeys = normalizeEspRfKeys(rfKeySource);
        const rfIds = new Set(espRfKeys.map((item) => item.id));
        return {
            id,
            kind,
            // name 为空时用「未命名设备」占位；nameSet 供后台/客户端区分是否真的设置过备注。
            ...nameInfo,
            // 家长私有别名（方案 B）：{账号: 别名}，只对本人生效，不下发给其他家长。
            aliases: normalizeMachineAliases(machine.aliases),
            owner,
            parents,
            homes,
            // 设备级归属（米家式）：TV端 / ESP 的家庭房间来自这里，不来自 homes 白名单。
            placement: normalizePlacement(machine.placement),
            // 儿童模式只对电视生效：home / parent 即便带了历史字段也一律置空。
            parental: kind === 'tv' ? parental : null,
            // ESP 屏幕页面：一页 = 一台被控设备（显示类型/绑定 + 一组按键）。
            // 旧机器的平铺 espActions / espDisplay 在这里自动迁移，不丢历史配置。
            espPages: normalizeEspPages(machine.espPages, machine.espActions, machine.espDisplay,
                nameInfo.nameSet ? nameInfo.name : '', rfIds),
            // 设备本地上报的按键槽位→GPIO（只读展示，后台不反向下发）。
            espButtons: normalizeEspButtons(machine.espButtons),
            // 远程配置下发：期望值（espCfg，带 ver）+ 设备最近一次自报（cfgNow、已应用版本）。
            espCfg: normalizeEspCfg(machine.espCfg),
            cfgNow: machine.cfgNow && typeof machine.cfgNow === 'object' ? machine.cfgNow : null,
            cfgApplied: Number(machine.cfgApplied) || 0,
            // 唤醒诊断：最近一次唤醒来源 + PIR 唤醒累计次数。
            lastWake: typeof machine.lastWake === 'string' ? machine.lastWake : '',
            pirWakes: Number(machine.pirWakes) || 0,
            pirLevel: Number(machine.pirLevel) === 1 ? 1 : 0,
            slpErr: machine.slpErr && typeof machine.slpErr === 'object' ? machine.slpErr : null,
            pirMode: Number(machine.pirMode) || 0,
            diag: machine.diag && typeof machine.diag === 'object' ? machine.diag : null,
            // 播放诊断（ESP 心跳上报）：rate/ch/frames/dl/pcm/underrun/eof/i2s。
            // 必须进白名单，否则 upsertMachine 赋的值在保存时被过滤掉。
            playDiag: machine.playDiag && typeof machine.playDiag === 'object' ? machine.playDiag : null,
            // 槽位显示名（1..8）：设备级，屏幕底部提示用名字代替数字。
            espSlotNames: normalizeEspSlotNames(machine.espSlotNames),
            // 熄屏（人体感应）：设备级，SCREEN 行下发给固件。
            espScreen: normalizeEspScreen(machine.espScreen),
            // 电台字幕页标题行模板（设备级覆盖；空串 = 全局兜底 {station} {time:HH:mm}）。
            espRadioTitleTpl: espRadioTitle.normalizeRadioTitleTemplate(machine.espRadioTitleTpl),
            // 音乐歌词页标题行模板（设备级覆盖，与电台独立；空串 = 全局兜底 {name}）。
            espMusicTitleTpl: espMusicTitle.normalizeMusicTitleTemplate(machine.espMusicTitleTpl),
            // 来电铃声：后台音乐库曲目 id（设备级；空 = 固件本地提示音）。
            espRingtone: /^[A-Za-z0-9_-]{1,40}$/.test(String(machine.espRingtone || ''))
                ? String(machine.espRingtone) : '',
            // 智能应答「当地天气城市」：设备级，城市表里的 id；与屏显模板 {sys.weather.*} 解耦。
            localWeatherCity: typeof machine.localWeatherCity === 'string'
                ? machine.localWeatherCity.slice(0, 24) : '',
            // 语音播放音量（0~100，后台配置值）：心跳时按 vol= 下发。
            espVolume: normalizeEspVolume(machine.espVolume),
            // 设备当前实际音量（心跳上报的 ampVolume，0=静音，未上报=null）：
            // 与后台配置值分开存，语音 vol_set 改的是它，供智能应答「现在音量多少」查询。
            espVolNow: Number.isFinite(Number(machine.espVolNow)) && machine.espVolNow !== null && machine.espVolNow !== ''
                ? Math.max(0, Math.min(100, Math.round(Number(machine.espVolNow)))) : null,
            // 单条录音上限（秒）：10/20/30，随心跳 recSec= 下发。
            espRecSec: normalizeEspRecSec(machine.espRecSec),
            // 提问 VAD 调参（设备级）：喂 VADNet 的固定增益与「说完后静音多久自动提交」。
            espAudioGain: normalizeEspAudioGain(machine.espAudioGain ?? machine.espRecGain ?? machine.espSrGain),
            espSrSilenceMs: normalizeEspSrSilenceMs(machine.espSrSilenceMs),
            // 旧字段保留给老固件/旧页面读取；新页面只使用统一 audioGain。
            espRecGain: normalizeEspRecGain(machine.espRecGain),
            // 语音家长：只允许这些家长给本机发留言 / 看本机录音（ESP 专属，不影响电视 parents）。
            espVoiceParents: normalizeEspVoiceParents(machine.espVoiceParents),
            // 433 遥控键（设备级，接收板串口模式下学习）：编码 + 显示名，
            // 页面按键用 slot='rf1' 这类 id 引用。
            espRfKeys,
            // 433 串口累计字节数（设备上报，诊断用）。
            rfBytes: Number(machine.rfBytes) || 0,
            // 人体感应状态（设备上报）：后台只读展示。
            espPresence: normalizeEspPresence(machine.espPresence),
            platform: typeof machine.platform === 'string' ? machine.platform.slice(0, 32) : '',
            model: typeof machine.model === 'string' ? machine.model.slice(0, 64) : '',
            // 主从角色由设备本机设置页或后台维护；芯片型号（model）决定 OTA 轨道。
            role: machine.role === 'slave' ? 'slave' : 'master',
            masterMac: typeof machine.masterMac === 'string' ? machine.masterMac.slice(0, 32) : '',
            batteryMv: Number(machine.batteryMv) || 0,
            appVersion: typeof machine.appVersion === 'string' ? machine.appVersion.slice(0, 32) : '',
            ip: typeof machine.ip === 'string' ? machine.ip.slice(0, 64) : '',
            lanIp: typeof machine.lanIp === 'string' ? machine.lanIp.slice(0, 64) : '',
            currentHome: typeof machine.currentHome === 'string' ? machine.currentHome.slice(0, MAX_HOME_NAME) : '',
            knownHomes: Array.isArray(machine.knownHomes)
                ? machine.knownHomes.filter((home) => typeof home === 'string' && home.trim())
                    .map((home) => home.trim().slice(0, MAX_HOME_NAME)).slice(0, MAX_HOMES)
                : [],
            haConnected: machine.haConnected === true,
            commAccount: typeof machine.commAccount === 'string' ? machine.commAccount.slice(0, 64) : '',
            // ws 握手回写的客户端标识（包名 / 版本 / 构建号），区分控制端形态。
            commApp: typeof machine.commApp === 'string' ? machine.commApp.slice(0, 64) : '',
            commVersion: typeof machine.commVersion === 'string' ? machine.commVersion.slice(0, 32) : '',
            commBuild: typeof machine.commBuild === 'string' ? machine.commBuild.slice(0, 32) : '',
            firstSeen: Number(machine.firstSeen) || 0,
            lastSeen: Number(machine.lastSeen) || 0,
            // 最后一次「建立连接」（ws 握手 / 首次建档）的时间，不被 ping/report
            // 这类保活刷新；与 lastSeen（最后活跃）分开，便于后台区分在线时长。
            lastConnectedAt: Number(machine.lastConnectedAt) || 0,
            // 远程更新：后台点「远程更新」写入的时间戳，随心跳/注册下发。
            // 设备据此强制检查并安装固件（即使本机把「自动更新」关了）。
            fwPushAt: Number(machine.fwPushAt) || 0,
            // 设备自报的 OTA 轨道（esp32s3 / esp32c6）：后台据此找对应的发布版本。
            fwTarget: typeof machine.fwTarget === 'string' ? machine.fwTarget.slice(0, 16) : '',
            // 深睡从机自报的定时唤醒间隔（秒）：后台据此显示「预计唤醒时间」。
            sleepSec: Number(machine.sleepSec) || 0,
            // oled-7.75 上次死亡现场：固件 BootScene 上报，只作归因，不参与在线判定。
            prevDeath: normalizePrevDeath(machine.prevDeath),
            // 后台「清除安全模式」的请求时刻（5 分钟窗口内随心跳下发 safeOff=1）。
            safeOffAt: Number(machine.safeOffAt) || 0,
            // oled-7.75 当前运行模式：0 正常 / 1 安全 / 2 救援；hangCount 为连续自愈次数。
            runMode: Math.round(Number(machine.runMode) || 0),
            hangCount: Math.max(0, Math.round(Number(machine.hangCount) || 0)),
            // oled-7.76 内存水位：内部 SRAM 只剩 ~19KB 是历次 NO_MEM 的根因，必须可观测。
            mem: normalizeMem(machine.mem),
            // oled-9.69 提问 VADNet 状态（心跳上报）：模型分区被误删时后台卡片立刻红标。
            vad: normalizeVad(machine.vad),
        };
    }

    // 保存前滚动备份：后台误改/误清空（例如只传一个设备级参数把整份配置覆盖）
    // 时能直接回滚。只按「有效内容」去重——心跳会不停刷新 lastSeen/mem 这些
    // 易变字段，若按原文比较，20 个槽位几分钟就被心跳冲干净，等于没有历史。
    const MACHINES_BACKUP_KEEP = 20;
    const machinesBackupDir = path.join(adminDir, 'backups');
    const MACHINES_BACKUP_RE = /^machines-\d{8}-\d{6}-[0-9a-f]{12}\.json$/;

    // 心跳/遥测字段：内容变了不代表配置变了。递归剔除，否则设备每报一次
    // PIR 电平或当前家庭就会顶掉一份真正有价值的备份。
    const MACHINES_VOLATILE_KEYS = new Set([
        'lastSeen', 'lastConnectedAt', 'firstSeen', 'lastWake',
        'mem', 'vad', 'espPresence', 'espVolNow', 'batteryMv',
        'prevDeath', 'runMode', 'hangCount', 'safeOffAt', 'sleepSec', 'slpErr',
        'pirLevel', 'pirWakes', 'diag', 'playDiag',
        'ip', 'lanIp', 'rfBytes', 'haConnected',
        'commAccount', 'commApp', 'commVersion', 'commBuild',
        'cfgNow', 'cfgApplied', 'fwPushAt', 'fwTarget',
        'currentHome', 'knownHomes',
    ]);

    function stripVolatile(value) {
        if (Array.isArray(value)) return value.map(stripVolatile);
        if (!value || typeof value !== 'object') return value;
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            if (MACHINES_VOLATILE_KEYS.has(key)) continue;
            out[key] = stripVolatile(item);
        }
        return out;
    }

    /** 去掉心跳类易变字段后的签名：只有真正的配置变化才算「新版本」。 */
    function machinesSignature(machines) {
        return crypto.createHash('sha1')
            .update(JSON.stringify(stripVolatile(machines || {})))
            .digest('hex')
            .slice(0, 12);
    }

    /** 写盘前把磁盘上的旧版本存一份，保留最近 MACHINES_BACKUP_KEEP 份。 */
    function backupMachinesBeforeWrite() {
        try {
            if (!fs.existsSync(machinesFile)) return;
            const text = fs.readFileSync(machinesFile, 'utf8');
            let parsed = {};
            try { parsed = JSON.parse(text) || {}; } catch (_) { return; }
            const sig = machinesSignature(parsed);
            fs.mkdirSync(machinesBackupDir, { recursive: true });
            const names = fs.readdirSync(machinesBackupDir).filter((name) => MACHINES_BACKUP_RE.test(name)).sort();
            // 同一份内容只留一份。
            if (names.some((name) => name.endsWith(`-${sig}.json`))) return;
            const d = new Date();
            const p = (n) => String(n).padStart(2, '0');
            const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
                + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
            const name = `machines-${stamp}-${sig}.json`;
            fs.writeFileSync(path.join(machinesBackupDir, name), text);
            names.push(name);
            names.sort();
            for (const old of names.slice(0, Math.max(0, names.length - MACHINES_BACKUP_KEEP))) {
                fs.unlinkSync(path.join(machinesBackupDir, old));
            }
        } catch (err) {
            console.error('[machines] 备份失败:', err.message);
        }
    }

    function saveMachines(machines) {
        backupMachinesBeforeWrite();
        writeJson(machinesFile, machines);
    }

    // ------------------------------------------------------------ HA 调用（ESP 按键）

    /** 读取 HA 连接信息：admin 页保存值优先，环境变量兜底。 */
    function readHaConfig() {
        const raw = readJson(haFile, {}) || {};
        const pick = (fileValue, envValue) => {
            const fromFile = typeof fileValue === 'string' ? fileValue.trim() : '';
            if (fromFile) return fromFile;
            return typeof envValue === 'string' ? envValue.trim() : '';
        };
        return {
            baseUrl: pick(raw.baseUrl, process.env.HA_BASE_URL),
            token: pick(raw.token, process.env.HA_TOKEN),
        };
    }

    function haConfigView() {
        const { baseUrl, token } = readHaConfig();
        return { baseUrl, hasToken: token !== '', configured: baseUrl !== '' && token !== '' };
    }

    // 设备类型字典服务（S1/S3）：home 与 ESP 共用的唯一真源。覆盖层落在
    // datas/admin/deviceTypes.json，admin 页改一处两端生效。
    const deviceTypesFile = path.join(adminDir, 'deviceTypes.json');
    const deviceTypeService = deviceTypes.createDeviceTypeService({ file: deviceTypesFile });

    // HA 设备「是否显示到中控屏」开关（三态：未配置/显示/隐藏）。
    const haDeviceVisibilityFile = path.join(adminDir, 'haDeviceVisibility.json');
    const haDeviceVisibilityService = haDeviceVisibility.createHaDeviceVisibilityService({ file: haDeviceVisibilityFile });

    // HA 实体目录服务：拉注册表 + 状态 + 服务清单，按「家 → 房间」分组。
    // 带 60 秒缓存（HA 在同一局域网内，实时性要求不高）；HA 短暂不可用时
    // 服务清单沿用上一份缓存，避免按键全挂。
    const haCatalogService = haCatalog.createHaCatalog({ readHaConfig });

    /**
     * 调一次 HA REST 服务。抛错由调用方转成业务失败。
     *
     * ⚠️ 服务名不能写死「domain/action」：HA 各域支持的服务不一样，
     * 例如 cover 只有 open_cover/close_cover（没有 turn_on）、lock 是 lock/unlock、
     * button 是 press。写死会让「选了就 404」。这里按该域实际支持的服务
     * 动态解析（见 ha_catalog.resolveActionService），解析不出直接报错。
     */
    // 带参动作 → HA 服务请求体的字段名。统一由 ha_catalog.ACTION_SPECS 提供，
    // 这里不再维护第二份映射（含 set_percentage→set_speed、亮度/音量换算等差异）。

    /**
     * 调一次 HA REST 服务。抛错由调用方转成业务失败。
     *
     * ⚠️ 服务名不能写死「domain/action」：HA 各域支持的服务不一样，
     * 例如 cover 只有 open_cover/close_cover（没有 turn_on）、lock 是 lock/unlock、
     * button 是 press。写死会让「选了就 404」。这里按该域实际支持的服务
     * 动态解析（见 ha_catalog.resolveActionService），解析不出直接报错。
     *
     * S5：param 是带参动作的值（如 "0.5" / "+0.5" / "制冷"）。相对值先读当前
     * 状态属性再相加；亮度和音量的单位换算、范围限幅都在
     * ha_catalog.resolveActionValue 里完成，令牌和数值运算都不进设备。
     */
    async function callHaService(entityId, action, param, authorizeBeforeSend) {
        const { baseUrl, token } = readHaConfig();
        if (!baseUrl || !token) throw new Error('服务端未配置 HA 地址或令牌');
        const base = /^https?:\/\//i.test(baseUrl) ? baseUrl : `http://${baseUrl}`;
        const domain = entityId.split('.')[0].toLowerCase();
        // 兼容 `set_temperature(+0.5)` 这类整串写法（智能手动控制的存量数据），
        // 以及 ESP 按键已经拆好的 action + param。
        let actionKey = haCatalog.normalizeAction(action);
        let actionParam = param;
        const inline = actionKey.match(/^([a-z_]+)\(([^)]*)\)$/i);
        if (inline && haCatalog.actionSpec(inline[1])) {
            actionKey = haCatalog.normalizeAction(inline[1]);
            if (!String(actionParam == null ? '' : actionParam).trim()) actionParam = inline[2];
        }
        // HA REST 的服务路径是 /api/services/<domain>/<service>（斜杠，不是点号）
        const service = await haCatalogService.resolveActionService(entityId, actionKey);
        const url = `${base.replace(/\/+$/, '')}/api/services/${domain}/${service}`;

        const body = { entity_id: entityId };
        const paramKey = haCatalog.paramKeyFor(actionKey, service);
        if (paramKey) {
            const rawParam = String(actionParam == null ? '' : actionParam).trim();
            let attributes = {};
            // 只有数值型的相对调节需要读当前状态；绝对值和文本参数直接下发。
            if (/^[+-]\d/.test(rawParam)) {
                const current = await haCatalogService.getStates([entityId]);
                const stateObj = current[entityId];
                attributes = (stateObj && stateObj.attributes) || {};
            }
            const resolved = haCatalog.resolveActionValue(actionKey, service, rawParam, attributes, entityId);
            if (resolved.error) throw new Error(resolved.error);
            body[paramKey] = resolved.value;
        }

        if (authorizeBeforeSend && !authorizeBeforeSend()) throw new Error('授权已撤销或动作定义已变化');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                throw new Error(`HA 返回 HTTP ${res.status}${text ? `：${text.slice(0, 120)}` : ''}`);
            }
        } catch (error) {
            if (error.name === 'AbortError') throw new Error('调用 HA 超时');
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    function readLayouts() {
        const raw = readJson(layoutsFile, {});
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const result = {};
        for (const [key, layout] of Object.entries(raw)) {
            if (!key || key.length > 200) continue;
            result[key] = normalizeLayout(layout);
        }
        return result;
    }

    function saveLayouts(layouts) {
        writeJson(layoutsFile, layouts);
    }

    // ------------------------------------------------------------ 答题题库

    /** 读题库存储（坏条目容错丢弃，单条损坏不能让整份 JSON 读不出来）。 */
    function readQuizStore() {
        const raw = readJson(quizFile, {});
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const result = {};
        for (const [deviceId, children] of Object.entries(raw)) {
            if (!safeDeviceId(deviceId) || !children || typeof children !== 'object' || Array.isArray(children)) continue;
            const banks = {};
            for (const [childId, bank] of Object.entries(children)) {
                const id = String(childId || '').trim();
                if (!id || id.length > 64) continue;
                try {
                    banks[id] = {
                        updatedAt: Math.max(0, Math.trunc(Number(bank && bank.updatedAt) || 0)),
                        questions: normalizeQuizQuestions(bank && bank.questions),
                    };
                } catch (error) {
                    console.warn(`[quiz] 丢弃损坏题库 ${deviceId}/${id}: ${error.message}`);
                }
            }
            result[deviceId] = banks;
        }
        return result;
    }

    function saveQuizStore(store) {
        writeJson(quizFile, store);
    }

    /** 家长操作权限：parent 只能改自己绑定电视的题库，admin 全放行。 */
    function canEditMachineQuizzes(req, machine) {
        if (!machine) return false;
        if (req.adminUser.role === 'parent') return machine.parents.includes(req.adminUser.name);
        return true;
    }

    /**
     * 儿童档案写护栏三态（档案引用共享）：
     * - master：本台主本档案，可读写；
     * - shared：引用进来的档案（主本在别台），只读，写操作须拒绝并提示去主本改；
     * - missing：既非本台档案也无此引用。
     * 保留 childExists 布尔版供既有调用点先兼容，新逻辑统一走 childWriteState。
     */
    function childWriteState(machine, childId, viewerParent) {
        return parentalShare.resolveChild(machine, readMachines(), childId, viewerParent || null);
    }

    function childExists(machine, childId) {
        const children = machine.parental && Array.isArray(machine.parental.children) ? machine.parental.children : [];
        return children.some((child) => child.id === childId);
    }

    /** 题库/头像读取落点：引用档案重定向到主本电视。 */
    function quizLookup(machine, childId, viewerParent) {
        return parentalShare.resolveQuizTarget(machine, readMachines(), childId, viewerParent || null);
    }

    // ------------------------------------------------------------ 头像索引

    /** 头像素材索引：{ "<deviceId>": [ { id, url, sha256, mime, size, uploadedBy, createdAt, childIds: [] } ] }。
     *  跨设备相同 sha256 的图片视为同一张（列表接口会按 sha256 去重）。 */
    function readAvatarStore() {
        const raw = readJson(avatarFile, {});
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const result = {};
        for (const [deviceId, list] of Object.entries(raw)) {
            if (!safeDeviceId(deviceId) || !Array.isArray(list)) continue;
            const items = [];
            const seenSha = new Set();
            for (const item of list) {
                if (!item || typeof item !== 'object') continue;
                const sha = typeof item.sha256 === 'string' ? item.sha256 : '';
                if (!sha || seenSha.has(sha)) continue;
                seenSha.add(sha);
                const url = typeof item.url === 'string' ? item.url.trim() : '';
                if (!url) continue;
                items.push({
                    id: typeof item.id === 'string' ? item.id.trim() : '',
                    url,
                    sha256: sha,
                    mime: typeof item.mime === 'string' ? item.mime : 'image/png',
                    size: Number.isFinite(Number(item.size)) ? Number(item.size) : 0,
                    uploadedBy: typeof item.uploadedBy === 'string' ? item.uploadedBy : '',
                    createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
                    childIds: Array.isArray(item.childIds) ? item.childIds.filter((x) => typeof x === 'string') : [],
                });
            }
            if (items.length > 0) result[deviceId] = items;
        }
        return result;
    }

    function saveAvatarStore(store) {
        writeJson(avatarFile, store);
    }

    // ------------------------------------------------------------ 卡片图标索引（sha256 → 相对路径）
    function readCardIconStore() {
        const raw = readJson(cardIconFile, {});
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const out = {};
        for (const [sha, item] of Object.entries(raw)) {
            if (!/^[0-9a-f]{64}$/i.test(sha) || !item || typeof item !== 'object') continue;
            const url = typeof item.url === 'string' ? item.url.trim() : '';
            if (!CARD_ICON_URL_RE.test(url)) continue;
            out[sha.toLowerCase()] = {
                id: typeof item.id === 'string' ? item.id : '',
                url,
                mime: typeof item.mime === 'string' ? item.mime : 'image/png',
                size: Number.isFinite(Number(item.size)) ? Number(item.size) : 0,
                createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
            };
        }
        return out;
    }

    /** 按 family 维度合并头像（同一家长能管的所有 tv 的头像，按 sha256 去重）。 */
    function listAvatarsForParent(parentName) {
        const store = readAvatarStore();
        const machines = readMachines();
        const merged = [];
        const seenSha = new Set();
        for (const [deviceId, items] of Object.entries(store)) {
            const machine = machines[deviceId];
            if (!machine || machineKind(machine) !== 'tv') continue;
            const isOwner = machine.owner === parentName;
            const isParent = Array.isArray(machine.parents) && machine.parents.includes(parentName);
            if (!isOwner && !isParent) continue;
            for (const item of items) {
                if (seenSha.has(item.sha256)) continue;
                seenSha.add(item.sha256);
                merged.push(item);
            }
        }
        return merged;
    }

    /** 图片 magic bytes → mime；不合法返回 null（防止伪装成图片上传任意字节）。 */
    function detectImageMime(buffer) {
        if (!buffer || buffer.length < 8) return null;
        if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return 'image/png';
        if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return 'image/jpeg';
        if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
            && buffer.length >= 12
            && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
        // GIF 87a / 89a
        if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38
            && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61) return 'image/gif';
        return null;
    }

    /**
     * 机器 → 生效配置：机器设置 > 所属用户设置 > 未配置（App 回落 .env）。
     *
     * `allMachines` 可复用调用方已读出的设备表，避免逐台解析时重复读盘
     * （只在设备有共享引用时才会用到）。
     */
    /**
     * D-02 写路径：把进来的整份 parental 配置
     * 拆分写入家庭级存储——children → FamilyChild、分配 → Assignment、本台设置 →
     * DeviceLocal。映射关系严格对应 projectDevice 的投影，保证「写后读」一致。
     * 操作者为家长号；admin 已在调用方被 requireParentWriter 拒绝。
     */
    function applyParentalToFamily(machine, parentalBlob, operator) {
        const normalized = normalizeParental(parentalBlob || {});
        const deviceId = machine.id;
        const childIds = [];
        for (const child of normalized.children) {
            const id = typeof child.id === 'string' ? child.id.trim() : '';
            if (!id) continue;
            familyStore.upsertChild(
                {
                    childId: id,
                    name: child.name,
                    age: child.age,
                    avatarId: child.avatarId,
                    profileMode: child.profileMode,
                    dailyLimitMin: child.dailyLimitMin,
                    sessionLimitMin: child.sessionLimitMin,
                    bedtimeStart: child.bedtimeStart,
                    bedtimeEnd: child.bedtimeEnd,
                    blacklist: child.blacklist,
                    whitelist: child.whitelist,
                    locked: child.locked,
                },
                operator,
            );
            childIds.push(id);
        }
        const existingAssignment = familyStore.data.assignments[deviceId];
        const existingIds = existingAssignment && Array.isArray(existingAssignment.childIds)
            ? existingAssignment.childIds : [];
        // 防御：整份 parental 里 children 为空，多半是客户端只改了本台设置（旧缓存/
        // 旧版 TV 页开关），不能据此清空该电视的档案分配——否则电视端 children 为空，
        // 儿童模式会立即被自动关闭（线上已复现）。清空分配走 assignment 接口。
        if (childIds.length > 0 || existingIds.length === 0) {
            familyStore.setAssignment(deviceId, childIds, operator);
        }
        familyStore.setDeviceLocal(
            deviceId,
            {
                mode: normalized.mode,
                unlockMode: normalized.unlockMode,
                pin: normalized.pin,
                activeChildIds: normalized.activeChildIds && normalized.activeChildIds.length > 0
                    ? normalized.activeChildIds
                    : childIds,
            },
            operator,
        );
    }

    function resolveMachineConfig(machine, usersByName, allMachines) {
        const owner = machine.owner || '';
        const user = owner ? usersByName.get(owner) : null;
        let homes = null;
        let source = 'none';
        if (machine.homes !== null && machine.homes !== undefined) {
            homes = machine.homes;
            source = 'machine';
        } else if (user && user.homes !== null && user.homes !== undefined) {
            homes = user.homes;
            source = 'user';
        }
        // 儿童模式配置：默认沿用旧透传（本机 children + 共享引用展开）。
        // D-02 开启后改走家庭级投影：按 deviceId 取已分配的家庭主档案，
        // 旧 machine.parental 不再作为生效来源（首次启用会原地迁移一次）。
        let parental;
        if (Object.keys(familyStore.data.children).length === 0) {
            familyStore.migrateFromLegacy(allMachines || readMachines());
        }
        parental = familyStore.projectDevice(machine.id);
        return {
            homes,
            source,
            owner,
            parents: machine.parents || (owner ? [owner] : []),
            ownerName: user ? user.displayName || user.name : '',
            layoutKey: owner || `device_${machine.id}`,
            parental,
            // 节目文件版本：保存后时间戳变化，设备据此重新拉取频道（只带版本号，不带文件内容）。
            programsUpdatedAt: programs ? programs.updatedAt() : 0,
            programsRevision: programs ? programs.revision() : 0,
            // 设备类型/布局字典版本：admin 保存类型后递增，home 端据此重新拉取布局，
            // 不必重启 App（只带版本号，不带字典本体）。
            deviceTypesUpdatedAt: deviceTypeService ? deviceTypeService.version() : 0,
        };
    }

    // ------------------------------------------------------------ 会话

    function signSession(payload) {
        const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
        const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
        return `${body}.${mac}`;
    }

    function verifySession(token) {
        if (typeof token !== 'string' || !token.includes('.')) return null;
        const index = token.lastIndexOf('.');
        const body = token.slice(0, index);
        const mac = token.slice(index + 1);
        const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
        const a = Buffer.from(mac);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
        try {
            const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
            if (!payload || typeof payload.u !== 'string' || !payload.exp) return null;
            if (Number(payload.exp) < nowMs()) return null;
            return payload;
        } catch (_) {
            return null;
        }
    }

    function currentSession(req) {
        const payload = verifySession(req.cookies ? req.cookies[SESSION_COOKIE] : '');
        if (!payload) return null;
        const user = normalizeUser(readUserInfo(payload.u));
        if (user.enabled === false) return null;
        return user;
    }

    function currentAdmin(req) {
        const user = currentSession(req);
        if (!user || user.role !== 'admin') return null;
        return user;
    }

    // 家长操作门禁（方案 §4.2 三级角色）：parent + admin 放行、user 拒绝。
    // 覆盖概览查看与机器配置（含 parental）编辑；用户管理/布局/删机器仍 admin-only。
    function currentParentOperator(req) {
        const user = currentSession(req);
        if (!user || (user.role !== 'admin' && user.role !== 'parent')) return null;
        return user;
    }

    function requireAdmin(req, res, next) {
        const admin = currentAdmin(req);
        if (!admin) {
            return jsonFail(res, '未登录或会话已过期', 401, 401);
        }
        req.adminUser = admin;
        next();
    }

    function requireParentOperator(req, res, next) {
        const operator = currentParentOperator(req);
        if (!operator) {
            return jsonFail(res, '未登录或无家长操作权限', 401, 401);
        }
        req.adminUser = operator;
        next();
    }

    // 家长配置写门禁（D-03 只读代管）：仅 parent 角色可写；admin 放行读但禁止写。
    // 只覆盖「家长域配置写接口」（儿童模式 / 档案共享 / 题库 / 头像 / 解锁方式），
    // 不用于用户管理、布局、删机器等管理员后台自有接口（避免误伤）。
    function requireParentWriter(req, res, next) {
        const operator = currentParentOperator(req);
        if (!operator) {
            return jsonFail(res, '未登录或无家长操作权限', 401, 401);
        }
        if (operator.role !== 'parent') {
            return jsonFail(res, '只读代管不支持修改家长配置，请使用家长号操作', 403, 403);
        }
        req.adminUser = operator;
        next();
    }

    // KWS 训练样本库：独立于留言录音通道，供 admin 页导入/标注/导出 EI zip。
    const kwsDataset = attachKwsDataset(app, {
        adminDir,
        requireAdmin,
        readJson,
        writeJson,
        jsonOk,
        jsonFail,
        safeDeviceId,
        espMachineOrFail,
        // 词动作与按键动作共用同一套白名单；白名单里没有的动作（例如已下线的
        // 训练采集 rec_kws_*）在归一化时直接判空，存量配置读回即失效。
        normalizeWordAction: (raw) => {
            const spec = normalizeEspActionPart(raw);
            if (!spec) {
                // 允许「选了 HA 但还没填实体」的草稿落盘。否则切到 HA 后整行马上
                // 弹回「不执行」，用户连实体输入框都看不到；真正命中时再明确报错。
                if (raw && raw.kind === 'ha') {
                    return {
                        kind: 'ha',
                        action: String(raw.action || 'toggle').slice(0, 40) || 'toggle',
                        param: String(raw.param || '').slice(0, 40),
                        entityId: '',
                    };
                }
                return null;
            }
            return spec;
        },
        log: (msg) => console.log(msg),
    });

    // AI 智能应答：ESP 上传提问音频 → Azure STT → DeepSeek → Azure TTS 分句 → 心跳下发。
    // 密钥/参数全局一份，落 datas/admin/ai_reply/；上传音频路由在 esp/audio 里按 purpose=ai 分流。
    // 电台目录 → music（复用播放状态机）→ radio 流端点（job 校验引用 music）。顺序不可调换。
    const radioScreenDir = options.screenDatasDir ? path.resolve(options.screenDatasDir) : path.join(datasDir, 'screen', 'datas');
    const radioCatalog = require('./radio').createRadioCatalog({ adminDir, readJson, writeJson, screenDir: radioScreenDir });
    const inboxVoice = require('./inbox_voice').createInboxVoice({
        list: id => {
            // Missing/corrupt storage is not an empty mailbox.
            const map = JSON.parse(fs.readFileSync(espInboxIndexFile, 'utf8'));
            if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('暂时读不到留言箱');
            return map[id] || [];
        },
        markRead: (id, msgId) => {
            const map = JSON.parse(fs.readFileSync(espInboxIndexFile, 'utf8'));
            const item = (map[id] || []).find(it => it.id === msgId);
            if (item && item.read !== true) { item.read = true; writeInbox(map); notifyInboxChanged(id); }
        },
    });
    let playbackScheduler;
    // 电台字幕：music 先挂载，radio 后挂载，用惰性引用避免循环依赖。
    let radioService = null;
    const aiReplyConfigFile = path.join(adminDir, 'ai_reply', 'config.json');
    const music = require('./music').attachMusic(app, {
        onManualStop: id => playbackScheduler?.cancelCountdown(id),
        scheduleRun: (id, runId) => playbackScheduler?.history(id).find(r => r.id === runId),
        scheduleAck: (id, runId) => playbackScheduler?.history(id).some(r => r.id === runId && r.status === 'applied') || playbackScheduler?.acknowledge(runId, id, true),
        inboxVoice,
        adminDir, requireAdmin, readJson, writeJson, jsonOk, jsonFail,
        machineOf: id => readMachines()[id] || null,
        stationOf: id => radioCatalog.stationOf(id),
        // 「上一个/下一个电台」按后台电台列表顺序切换，因此需要整份目录（含 linkState）。
        stations: () => radioCatalog.list(),
        radioSubtitleEnabled: () => !!(radioService && radioService.subtitleEnabled && radioService.subtitleEnabled()),
        radioSubtitle: (id, bufms) => (radioService ? radioService.subtitleFor(id, bufms) : null),
        // 音乐歌词：按设备上报的 mpos 从歌词池查当前页，复用 sub| 搭车下发
        musicLyricPage: (trackId, posMs) => music.lyricPage(trackId, posMs),
        onCommandReady: (deviceId, command, result) => app.locals.espControl?.push(deviceId, 'music_command', {
            command, job: result && result.job ? result.job : '',
        }),
        // 电台字幕页标题行：服务端按设备模板 + 服务时区渲染，固件只画收到的纯文本。
        radioTitleHead: (id, stationName) => {
            const machine = readMachines()[id] || {};
            return espRadioTitle.renderRadioTitle(machine.espRadioTitleTpl, {
                station: stationName,
                tzMin: machine.espTimezone,
            });
        },
        // 音乐歌词页标题行：按设备独立模板 + 歌曲元数据与服务时区时间渲染，与电台模板互不干扰。
        musicTitleHead: (id, track) => {
            const machine = readMachines()[id] || {};
            return espMusicTitle.renderMusicTitle(machine.espMusicTitleTpl, track, { tzMin: machine.espTimezone });
        },
    });
    const scheduleFile = path.join(adminDir, 'playback-schedule.json');
    const scheduleModule = require('./playback_schedule');
    playbackScheduler = scheduleModule.createPlaybackScheduler({
        read: () => fs.existsSync(scheduleFile) ? JSON.parse(fs.readFileSync(scheduleFile, 'utf8')) : null,
        write: value => { fs.writeFileSync(scheduleFile + '.tmp', JSON.stringify(value)); fs.renameSync(scheduleFile + '.tmp', scheduleFile); },
        validateTarget: (id, command, origin) => {
            music.catalog(id);
            if (!command) return null;
            const plan = music.plan(id, command, origin);
            if (plan.cmd.op !== 'play') throw new Error('定时播放必须使用播放动作');
            return plan.cmd;
        },
        dispatch: run => {
            const result = music.scheduleExecute(run.deviceId, run.action === 'play' ? run.command : { op: 'stop' }, run.origin, run.id, run.parentRunId);
            if (result.skipped) playbackScheduler.acknowledge(run.id, run.deviceId, false, result.reason);
            return result;
        },
    });
    scheduleModule.attachPlaybackSchedule(app, { scheduler: playbackScheduler, requireAdmin, jsonOk, jsonFail, machineOf: id => readMachines()[id] });
    const playbackTimer = setInterval(() => playbackScheduler.tick().catch(error => console.error('[playback-schedule]', error.message)), 1000);
    playbackTimer.unref();
    const radio = require('./radio').attachRadio(app, {
        adminDir, requireAdmin, readJson, writeJson, jsonOk, jsonFail, screenDir: radioScreenDir,
        // 复用语音回答同一个本地 SenseVoice；配置缺失时用备份机默认地址。
        subtitleSttUrl: () => {
            const cfg = readJson(aiReplyConfigFile, null);
            return (cfg && cfg.sensevoiceUrl) || 'http://100.83.142.107:8765/transcribe';
        },
        hostsOf: () => Object.entries(readMachines()).map(([id, m]) => ({ id, ...m })),
        stationOf: id => radioCatalog.stationOf(id),
        jobAuth: (deviceId, job, stationId) => {
            try {
                const s = music.current(deviceId);
                return !!(s && !s.stopped && s.source === 'radio' && s.job === job && s.trackId === stationId);
            } catch (_) { return false; }
        },
        log: msg => console.log(msg),
    });
    radioService = radio.service;
    // 企业微信自建应用推送：回调验签（解锁企业可信 IP）+ 后台配置 + 录音上传后异步提醒。
    const wecomPush = attachWecomPush(app, {
        adminDir,
        requireAdmin,
        readJson,
        writeJson,
        jsonOk,
        jsonFail,
        log: (msg) => console.log(msg),
    });

    // ---- 语音通话通讯录 + 呼叫辅助 ----
    // 号码固定 3 位；目标两类：wechat（企微通知接收人 → 对方打开 H5 接听）/ host（另一台 ESP 主机互拨）。
    const contactsFile = path.join(adminDir, 'contacts.json');
    function normalizeContacts(value) {
        if (!Array.isArray(value)) return [];
        const out = [];
        const seen = new Set();
        for (const raw of value) {
            if (!raw || typeof raw !== 'object') continue;
            const number = String(raw.number || '').trim();
            if (!/^\d{3}$/.test(number) || seen.has(number)) continue;
            const name = String(raw.name || '').trim().replace(/[|\r\n]/g, ' ').slice(0, 20);
            if (!name) continue;
            const type = raw.type === 'host' ? 'host' : (raw.type === 'wechat' ? 'wechat' : '');
            if (!type) continue;
            const recipientId = type === 'wechat' ? String(raw.recipientId || '').trim().slice(0, 40) : '';
            const deviceId = type === 'host' ? String(raw.deviceId || '').trim().slice(0, 64) : '';
            if (type === 'wechat' && !recipientId) continue;
            if (type === 'host' && !deviceId) continue;
            seen.add(number);
            out.push({ number, name, type, recipientId, deviceId });
            if (out.length >= 100) break;
        }
        return out;
    }
    function readContacts() {
        return normalizeContacts(readJson(contactsFile, []));
    }
    app.get('/api/admin/contacts', requireAdmin, (req, res) => {
        return jsonOk(res, { items: readContacts() });
    });
    app.put('/api/admin/contacts', requireAdmin, (req, res) => {
        const body = req.body || {};
        const rawItems = Array.isArray(body.items) ? body.items : [];
        if (rawItems.length > 100) return jsonFail(res, '通讯录最多 100 条');
        const seenNumbers = new Set();
        for (const raw of rawItems) {
            const num = String((raw && raw.number) || '').trim();
            if (!/^\d{3}$/.test(num)) return jsonFail(res, '号码必须是 3 位数字');
            if (seenNumbers.has(num)) return jsonFail(res, `号码 ${num} 重复`);
            seenNumbers.add(num);
        }
        const items = normalizeContacts(rawItems);
        const cfg = wecomPush && typeof wecomPush.read === 'function' ? (wecomPush.read() || {}) : {};
        const recipients = new Set((Array.isArray(cfg.recipients) ? cfg.recipients : []).map((r) => r && r.id));
        const machines = readMachines();
        for (const item of items) {
            if (item.type === 'wechat' && !recipients.has(item.recipientId))
                return jsonFail(res, `号码 ${item.number} 的微信接收人不存在`);
            if (item.type === 'host') {
                const m = machines[item.deviceId];
                if (!m || !/^esp/i.test(item.deviceId) || (m.role || (m.espCfg || {}).role) === 'slave')
                    return jsonFail(res, `号码 ${item.number} 的目标主机无效`);
            }
        }
        writeJson(contactsFile, items);
        return jsonOk(res, { items }, '已保存');
    });
    function h5CallerNameFor(deviceId) {
        try {
            const cfg = wecomPush && typeof wecomPush.read === 'function' ? (wecomPush.read() || {}) : {};
            const rid = (cfg.targets || {})[deviceId];
            const rec = (Array.isArray(cfg.recipients) ? cfg.recipients : []).find((r) => r && r.id === rid);
            if (rec && rec.name) return rec.name;
        } catch (_) { /* 读不到配置时回落 */ }
        return '家人';
    }
    function espRingtoneUrlFor(deviceId) {
        const m = readMachines()[deviceId];
        const trackId = m && /^[A-Za-z0-9_-]{1,40}$/.test(String(m.espRingtone || '')) ? m.espRingtone : '';
        if (!trackId) return '';
        try {
            if (!fs.existsSync(path.join(adminDir, 'music', trackId + '.mp3'))) return '';
        } catch (_) { return ''; }
        return '/api/device/esp/ringtone/file?deviceId=' + encodeURIComponent(deviceId);
    }
    function espDeviceNameOf(id) {
        const m = readMachines()[id];
        return (m && (m.displayName || m.name)) || id;
    }
    const aiReplyUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });
    const aiReply = attachAiReply(app, {
        playbackScheduler,
        music,
        inboxVoice,
        radioStations: deviceId => radioCatalog.read().stations
            .filter(s => s.enabled !== false && (!Array.isArray(s.grants) || !s.grants.length || s.grants.includes(deviceId)))
            .map(s => ({ id: s.id, name: s.name, aliases: s.aliases || '' })),
        adminDir,
        requireAdmin,
        readJson,
        writeJson,
        jsonOk,
        jsonFail,
        safeDeviceId,
        espMachineOrFail,
        fallbackUpload: aiReplyUpload.single('file'),
        log: (msg) => console.log(msg),
        onReplyReady: (deviceId, reply, text) => app.locals.espControl?.push(deviceId, 'ai_reply', {
            sid: Number(reply.sid) || 0, seq: Number(reply.seq) || 0, reply: String(text || ''),
        }),
        onTalkWake: (deviceId, sid) => app.locals.espControl?.push(deviceId, 'talk_wake', {
            sid: Number(sid) || 0,
        }),
        // 语音指令控制只开放「手动控制」，执行前 ai_reply 还会按设备白名单再校验一次。
        // 用惰性函数包一层：sceneEngine 在本函数稍后才初始化，注册时不能直接调用。
        listManualScenes: () => sceneEngine.list()
            .filter((s) => s && s.kind === 'manual' && !s.deletedAt)
            .map((s) => ({ id: s.id, name: s.name, actionTexts: s.actionTexts || [], definition: s.actions || [] })),
        runManualScene: (sceneId) => sceneEngine.run(sceneId, { reason: 'voice', force: true }),
        // 提醒/闹钟（语音完整版）：store 在本函数更后面才创建，用惰性引用 app.locals。
        listReminders: (deviceId) => {
            const store = app.locals.reminderStore;
            return store ? store.listForDevice(deviceId) : [];
        },
        listReminderRings: (kind) => {
            const store = app.locals.reminderStore;
            if (!store) return [];
            return store.ringList(kind === 'reminder' ? 'reminder' : 'alarm')
                .map((r) => ({ id: r.id, name: r.name }));
        },
        applyReminder: (op, deviceId, payload) => {
            const store = app.locals.reminderStore;
            if (!store) return { ok: false, reason: '提醒模块未就绪' };
            try {
                if (op === 'list') return { ok: true, items: store.listForDevice(deviceId) };
                if (op === 'create') {
                    // 强制绑定到提问设备，模型给的 deviceId 一律忽略，防止跨设备建闹钟。
                    const item = store.create({ ...payload, deviceId });
                    if (item && item.deduped) return { ok: true, item, deduped: true, message: '已经定好了' };
                    return { ok: true, item, message: '已创建' };
                }
                if (op === 'update') {
                    const existing = store.find(String(payload.id || ''));
                    if (!existing) return { ok: false, reason: '提醒不存在' };
                    if (existing.deviceId && existing.deviceId !== deviceId) return { ok: false, reason: '无权修改其它设备的提醒' };
                    const item = store.update(String(payload.id || ''), { ...payload, deviceId: existing.deviceId });
                    return { ok: true, item, message: '已修改' };
                }
                const owned = (id) => {
                    const ex = store.find(String(id || ''));
                    return ex && (!ex.deviceId || ex.deviceId === deviceId);
                };
                if (op === 'delete') {
                    if (!owned(payload.id)) return { ok: false, reason: '提醒不存在或无权操作' };
                    store.remove(String(payload.id));
                    return { ok: true, message: '已删除' };
                }
                if (op === 'enable' || op === 'disable') {
                    if (!owned(payload.id)) return { ok: false, reason: '提醒不存在或无权操作' };
                    const item = store.setEnabled(String(payload.id), op === 'enable');
                    return { ok: true, item, message: op === 'enable' ? '已开启' : '已关闭' };
                }
                if (op === 'skip') {
                    if (!owned(payload.id)) return { ok: false, reason: '提醒不存在或无权操作' };
                    store.skipOnce(String(payload.id));
                    return { ok: true, message: '已跳过本次' };
                }
                return { ok: false, reason: '不支持的操作' };
            } catch (e) {
                return { ok: false, reason: e.message };
            }
        },
        listWrapperActions: async () => require('./voice_wrappers').buildCatalog(
            await haCatalogService.getCatalog(), deviceTypeService.list()),
        runWrapperAction: async (grant, isStillAllowed, runtimeValue) => {
            const wrappers = require('./voice_wrappers');
            const rawCatalog = await haCatalogService.getCatalog();
            const catalog = wrappers.buildCatalog(rawCatalog, deviceTypeService.list());
            const item = wrappers.authorized([grant], catalog)[0];
            if (!item || item.class !== 'action' || !isStillAllowed()) return { ok: false, reason: '授权已撤销、非动作能力或定义已变化' };
            // 动态数值封装：只有 param 明确含 {N} 占位符时才用运行时 value 替换。
            // 占位符本身写死在封装里、进授权指纹；模型给的 value 只替换数字，改不了动作/实体/授权。
            // 固定参数封装即使收到 value 也忽略，防止越权改参数。数值范围由 callHaService 内
            // resolveActionValue 按动作 spec.min/max 强校验（亮度即 0-100）。
            let param = item.param;
            if (String(param).includes('{N}')) {
                if (runtimeValue === null || runtimeValue === undefined || !Number.isFinite(Number(runtimeValue))) {
                    return { ok: false, reason: '该动作需要明确的数值，未取到有效数字' };
                }
                param = String(param).replace(/\{N\}/g, String(runtimeValue));
            }
            await callHaService(item.entityId, item.op, param, () => isStillAllowed()
                && wrappers.authorized([grant], wrappers.buildCatalog(rawCatalog, deviceTypeService.list())).length === 1);
            return { ok: true };
        },
        getStates: (ids) => haCatalogService.getStates(ids),
        machineOf: (id) => readMachines()[id] || null,
        // 智能应答里注入「当前环境」用：日期/农历 + 天气（与屏显共用 espSys 缓存）
        weather: {
            lunarText: (date) => espSys.lunarText(date),
            resolveCityFromQuestion: (text) => espSys.resolveCityFromQuestion(text),
            weatherNowFor: (city) => espSys.weatherNowFor(city),
            // 问「明天/未来几天」时才取，取不到返回空数组（调用方按「查不到」处理）
            weatherForecastFor: (city) => espSys.weatherForecastFor(city),
            cityById: (id) => espSys.cityById(id),
            readCities: () => espSys.readCities(),
        },
    });

    // oled-9.79：ESP 回声消除远程拨打测试（单麦 + 喇叭实际播放 PCM 作参考）。
    // 独立的内存任务与音频目录，完全不占用 ai_reply 的远程测试队列和智能应答链路。
    const espCall = attachEspCall(app, {
        adminDir,
        datasDir,
        requireAdmin,
        jsonOk,
        jsonFail,
        safeDeviceId,
        machineOf: (id) => readMachines()[id] || null,
        radioCatalog,
        log: (msg) => console.log(msg),
        onStart: (deviceId, info) => app.locals.espControl?.push(deviceId, 'call_test', {
            token: info && info.token ? info.token : '',
            taskId: info && info.taskId ? info.taskId : '',
        }),
    });

    // oled-9.90：ESP 全双工对讲（单麦 + 喇叭 PCM 参考 AEC，HTTP 分块流双向 PCM）。
    const espTalk = attachEspTalk(app, {
        datasDir,
        requireAdmin,
        jsonOk,
        jsonFail,
        safeDeviceId,
        machineOf: (id) => readMachines()[id] || null,
        adminOf: currentAdmin,
        onTalkEnd: (deviceId, sessionId, reason, state, token) => app.locals.espControl?.push(deviceId, 'talk_end', {
            sessionId, reason, state, token: token || '',
        }),
        // 通话中收到新来电被拒（忙）：推给被叫设备显示「有来电但被拒绝（通话中忙）」。
        onCallNotice: (deviceId, text) => app.locals.espControl?.push(deviceId, 'call_notice', {
            text: String(text || ''),
        }),
        // oled-12.05/12.11：来电/外呼立刻经控制 WS 推送；mode=incoming 进来电页响铃，
        // mode=outgoing 表示对方已接听、设备直接领取 token 开播。
        onTalkStart: (deviceId, info) => app.locals.espControl?.push(deviceId, 'talk_start', {
            token: info && info.token ? info.token : '',
            sessionId: info && info.sessionId ? info.sessionId : '',
            aec: !!(info && info.aec),
            delayMs: Number(info && info.delayMs) || 0,
            mode: info && info.mode === 'outgoing' ? 'outgoing' : 'incoming',
            number: info && info.number ? String(info.number) : '',
            name: info && info.name ? String(info.name) : '',
            ringUrl: info && info.ringUrl ? String(info.ringUrl) : '',
        }),
        contactsOf: () => readContacts(),
        deviceForCode: (code) => wecomPush.deviceForCode(code),
        codeForDevice: (deviceId) => wecomPush.codeForDevice(deviceId),
        wecomPush,
        ringUrlFor: (deviceId) => espRingtoneUrlFor(deviceId),
        deviceNameOf: (id) => espDeviceNameOf(id),
        h5CallerNameFor: (deviceId) => h5CallerNameFor(deviceId),
        wecomBase: process.env.WECOM_PUBLIC_BASE || 'https://www.potatokid.cn',
        log: (msg) => console.log(msg),
    });

    // 微信「留言通知」会话里的文字/语音回复 → 变成设备的一条未读留言：
    // 文字走现有 Azure/百炼 TTS 合成 MP3；语音下载企微临时素材后 ffmpeg 转 24k 单声道 MP3。
    wecomPush.setOnMessage(async (msg) => {
        const label = msg.msgType === 'voice' ? '微信语音' : '微信文字';
        for (const id of msg.deviceIds) {
            let buf = null;
            if (msg.msgType === 'text') {
                const text = String(msg.text || '').slice(0, 500);
                if (!text) continue;
                buf = await aiReply.speak(text);
            } else {
                const media = await wecomPush.downloadMedia(msg.mediaId);
                const fmt = String(msg.format || 'amr').toLowerCase().replace(/[^a-z0-9]/g, '') || 'amr';
                buf = await convertAudioToMp3(media.buffer, fmt);
            }
            const out = appendWecomInboxMessage(id, buf, 'mp3', label, msg.fromUser || 'wechat');
            console.log(`[wecom] ${label}已转设备留言 device=${id} msg=${out.id} size=${buf.length}`);
        }
    });

    // 节目编辑：全局一份，仅 admin 可读写。数据目录沿用线上 screen/datas。
    const programs = attachPrograms(app, {
        screenDir: options.screenDatasDir
            ? path.resolve(options.screenDatasDir)
            : path.join(datasDir, 'screen', 'datas'),
        backupRoot: path.join(datasDir, 'backups', 'programs'),
        stateFile: path.join(adminDir, 'programs_state.json'),
        requireAdmin,
        jsonOk,
        jsonFail,
        // 节目文件变更后给在线 TV / 中控推一次完整 config 帧（含 programsUpdatedAt），
        // 不推文件本体，避免触碰 ws 128KiB 上限。
        pushToOnlineDevices: () => {
            const machines = readMachines();
            let sent = 0;
            for (const machine of Object.values(machines)) {
                if (machineKind(machine) === 'parent') continue;
                sent += pushConfigToMachine(machine) || 0;
            }
            return sent;
        },
    });

    // 登录失败限流：同一 IP 10 分钟内最多 8 次失败。
    const loginFailures = new Map();
    function isLoginBlocked(ip) {
        const item = loginFailures.get(ip);
        if (!item) return false;
        if (nowMs() > item.until) {
            loginFailures.delete(ip);
            return false;
        }
        return item.count >= 8;
    }
    function markLoginFailure(ip) {
        const item = loginFailures.get(ip) || { count: 0, until: nowMs() + 10 * 60 * 1000 };
        item.count += 1;
        item.until = nowMs() + 10 * 60 * 1000;
        loginFailures.set(ip, item);
    }

    function setSessionCookie(res, name) {
        const token = signSession({ u: name, exp: nowMs() + SESSION_TTL_MS });
        res.cookie(SESSION_COOKIE, token, {
            maxAge: SESSION_TTL_MS,
            httpOnly: true,
            secure: false,
            sameSite: 'lax',
            path: '/',
        });
    }

    // claim ticket 复用会话的 HMAC 密钥，但加独立前缀：带上前缀的串无法被
    // verifySession() 解析，因此即便被塞进 pk_admin cookie 也不能冒充登录态。
    const claimTicketsFile = path.join(adminDir, 'claim_tickets.json');

    function signClaimTicket(account) {
        const payload = {
            u: account,
            exp: nowMs() + CLAIM_TICKET_TTL_MS,
            kind: 'claim',
            jti: crypto.randomBytes(16).toString('hex'),
        };
        return CLAIM_TOKEN_PREFIX + signSession(payload);
    }

    function verifyClaimTicket(token, account) {
        if (typeof token !== 'string' || !token.startsWith(CLAIM_TOKEN_PREFIX)) return null;
        const payload = verifySession(token.slice(CLAIM_TOKEN_PREFIX.length));
        if (!payload || payload.kind !== 'claim' || payload.u !== account) return null;
        if (typeof payload.jti !== 'string' || !payload.jti) return null;
        return payload;
    }

    // ------------------------------------------------------------ Admin API

    // 设置家长号（route 2 / claim）：设备派生号与家长号是两层身份，互不替代。
    // 派生号（设备身份证，实时通道恒用）永不改名/禁用；这里只新建家长号账号，
    // 并把「家长可见性绑定」从派生号映射到家长号。口令由用户自设、可跨设备登录。
    // 认证来源是已登录的 pk_admin 会话，不碰 /api/login，也不改中控端登录链路。
    app.post('/api/admin/claim/ticket', requireParentOperator, (req, res) => {
        try {
            const name = req.adminUser.name;
            const info = readUserInfo(name);
            if (req.adminUser.role !== 'parent' || !claims.isDerivedAccount(name)) {
                return jsonFail(res, '只有设备自举的家长账号可以设置家长号', 403, 403);
            }
            // 已通过家长号登录（req.adminUser.name 非派生号）时无需再领票；
            // 派生号已关联过家长号时也不允许重复关联，改口令走独立接口。
            if (info.parentAccount || info.claimedAt || info.claimedTo) {
                return jsonFail(res, '该设备已关联过家长号，改口令请在设置页操作', 403, 403);
            }
            return jsonOk(res, {
                claimToken: signClaimTicket(name),
                expiresIn: Math.round(CLAIM_TICKET_TTL_MS / 1000),
            });
        } catch (error) {
            console.error('[admin] 签发 claim 凭证失败:', error);
            return jsonFail(res, error.message);
        }
    });

    app.post('/api/admin/claim', requireParentOperator, (req, res) => {
        try {
            const oldName = req.adminUser.name;
            const body = req.body || {};
            const payload = verifyClaimTicket(body.claimToken, oldName);
            if (!payload) return jsonFail(res, '凭证无效或已过期，请重新获取', 403, 403);
            const verdict = claims.validateClaimName(body.account, {
                adminUsername: ADMIN_USERNAME,
                accountExists: (name) => fs.existsSync(passwordPath(name)),
            });
            if (!verdict.ok) return jsonFail(res, verdict.reason);
            // 家长号口令由用户自设（不再服务端随机下发只存本机）：换设备凭
            // 「家长号 + 自设口令」即可登录，不再有「重装即锁死」的问题。
            const password = String(body.password || '');
            if (password.length < 6 || password.length > 128) {
                return jsonFail(res, '家长号口令需为 6-128 位');
            }
            if (password === '123456') {
                return jsonFail(res, '家长号口令不能与设备默认口令相同，请自设一个');
            }
            const info = readUserInfo(oldName);
            if (req.adminUser.role !== 'parent' || !claims.isDerivedAccount(oldName)
                || info.role !== 'parent' || info.parentAccount || info.claimedAt || info.claimedTo) {
                return jsonFail(res, '该设备不能重复关联家长号', 403, 403);
            }
            // 先核销 jti 再建档：并发重复提交只会有一个请求真正生效。
            if (!claims.consumeTicket(claimTicketsFile, payload.jti, nowMs(), CLAIM_TICKET_TTL_MS)) {
                return jsonFail(res, '凭证已被使用，请重新获取', 403, 403);
            }
            const result = claims.applyAccountRename({
                datasDir,
                registerUsersDir,
                oldName,
                newName: verdict.name,
                newPasswordMd5: hashPassword(password),
            });
            // 管理会话切到家长号：后续 /api/admin/* 的可见性按 machine.parents
            // （已映射到家长号）判定。实时通道另用派生号 + principal 握手，不受影响。
            setSessionCookie(res, verdict.name);
            console.log(`[admin] 家长号关联: 派生号 ${oldName} -> ${verdict.name} 备份=${result.backupDir}`);
            return jsonOk(res, {
                account: verdict.name,
                changed: result.changed,
            }, '家长号已设置');
        } catch (error) {
            console.error('[admin] 设置家长号失败:', error);
            return jsonFail(res, error.message);
        }
    });

    // 家长号改口令：已用「家长号 + 旧口令」登录后即可自设新口令。
    // 派生号账号本身保持默认口令不变（实时通道恒用），这里只动家长号这一层。
    app.post('/api/admin/parent-account/password', requireParentOperator, (req, res) => {
        try {
            const name = req.adminUser.name;
            const info = readUserInfo(name);
            if (req.adminUser.role !== 'parent' || !info || info.role !== 'parent'
                || claims.isDerivedAccount(name)) {
                return jsonFail(res, '请先使用家长号登录', 403, 403);
            }
            const body = req.body || {};
            const current = String(body.currentPassword || '');
            const next = String(body.newPassword || '');
            // 与 /api/login、ws 握手同一校验源：账号文件里存的就是口令 MD5。
            const stored = fs.existsSync(passwordPath(name))
                ? fs.readFileSync(passwordPath(name), 'utf8').trim()
                : '';
            if (stored !== hashPassword(current)) {
                return jsonFail(res, '当前口令不正确');
            }
            if (next.length < 6 || next.length > 128 || next === '123456') {
                return jsonFail(res, '新口令需为 6-128 位且不同于默认口令');
            }
            fs.writeFileSync(passwordPath(name), hashPassword(next), 'utf8');
            console.log(`[admin] 家长号改口令: ${name}`);
            return jsonOk(res, { account: name }, '口令已更新');
        } catch (error) {
            console.error('[admin] 家长号改口令失败:', error);
            return jsonFail(res, error.message);
        }
    });

    // 公开自助注册已关闭：过去开放此端点产生了大量无人认领的账号。
    // 家长登录名改由 /api/admin/claim 的 ticket 流程产生；这里仅允许管理员补建账号。
    app.post('/api/admin/register', requireAdmin, (req, res) => {
        try {
            const username = safeUsername(req.body ? req.body.username : '');
            const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
            if (!username) {
                return jsonFail(res, '用户名需为 2-64 位字母、数字、下划线或中文');
            }
            if (username === ADMIN_USERNAME) {
                return jsonFail(res, '该用户名已被管理员占用');
            }
            if (!password || password.length < 4 || password.length > 128) {
                return jsonFail(res, '密码长度不合法');
            }
            if (fs.existsSync(passwordPath(username))) {
                return jsonFail(res, '用户名已存在');
            }

            fs.mkdirSync(registerUsersDir, { recursive: true });
            fs.writeFileSync(passwordPath(username), hashPassword(password), 'utf8');

            const maxIdFile = path.join(registerUsersDir, 'max_id.txt');
            let maxId = 0;
            try {
                if (fs.existsSync(maxIdFile)) {
                    maxId = parseInt(fs.readFileSync(maxIdFile, 'utf8').trim(), 10) || 0;
                }
            } catch (_) {
                maxId = 0;
            }
            const id = maxId + 1;
            fs.writeFileSync(maxIdFile, String(id), 'utf8');

            const info = {
                id,
                name: username,
                role: 'user',
                homes: null,
                enabled: true,
                createdAt: new Date().toISOString(),
            };
            writeUserInfo(username, info);
            console.log(`[admin] 新用户注册: ${username} (#${id})`);
            return jsonOk(res, { user: normalizeUser(info) }, '注册成功，请登录');
        } catch (error) {
            console.error('[admin] 注册失败:', error);
            return jsonFail(res, error.message);
        }
    });

    app.post('/api/admin/login', (req, res) => {
        try {
            const ip = normalizeIp(req.ip || req.socket.remoteAddress);
            if (isLoginBlocked(ip)) {
                return jsonFail(res, '尝试次数过多，请 10 分钟后再试', 429, 429);
            }
            const username = safeUsername(req.body ? req.body.username : '');
            const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
            if (!username || !password) {
                return jsonFail(res, '用户名和密码不能为空');
            }
            if (!fs.existsSync(passwordPath(username))) {
                markLoginFailure(ip);
                return jsonFail(res, '用户不存在');
            }
            const stored = fs.readFileSync(passwordPath(username), 'utf8').trim();
            if (stored !== hashPassword(password)) {
                markLoginFailure(ip);
                return jsonFail(res, '密码错误');
            }
            const user = normalizeUser(readUserInfo(username));
            // 登录放行 admin|parent（家长要用管理页配置儿童模式），user 拒绝。
            if (user.role !== 'admin' && user.role !== 'parent') {
                return jsonFail(res, '该账号无管理页访问权限', 403, 403);
            }
            if (user.enabled === false) {
                return jsonFail(res, '该账号已被禁用', 403, 403);
            }
            loginFailures.delete(ip);

            const info = readUserInfo(username);
            info.loginTime = new Date().toISOString();
            writeUserInfo(username, info);
            setSessionCookie(res, username);
            console.log(`[admin] 管理页登录: ${username} role=${user.role} ip=${ip}`);
            return jsonOk(res, { user }, '登录成功');
        } catch (error) {
            console.error('[admin] 登录失败:', error);
            return jsonFail(res, error.message);
        }
    });

    app.post('/api/admin/logout', (req, res) => {
        res.clearCookie(SESSION_COOKIE, { path: '/' });
        return jsonOk(res, null, '已退出登录');
    });

    app.get('/api/admin/me', (req, res) => {
        // admin.html 自动登录用；parent 登录也需通过（否则家长登录后 401 循环）。
        const operator = currentParentOperator(req);
        if (!operator) return jsonFail(res, '未登录', 401, 401);
        return jsonOk(res, { user: operator });
    });

    function buildOverview(admin) {
        const isParent = admin.role === 'parent';
        const users = listUsers();
        const usersByName = new Map(users.map((user) => [user.name, user]));
        const machineMap = readMachines();
        const allMachines = Object.values(machineMap).map((machine) => {
            const config = resolveMachineConfig(machine, usersByName, machineMap);
            // 别名是家长私有数据：只回传当前操作者自己的那一条，绝不把
            // aliases 整表（含其他家长的别名）下发给前端。
            const alias = (machine.aliases && machine.aliases[admin.name]) || '';
            const machineFields = { ...machine };
            delete machineFields.aliases;
            // 管理员额外拿到只读的完整别名表（家长仍只拿自己那一条），
            // 供后台排查「这台电视在谁那里叫什么」，不影响设备备注。
            if (admin.role === 'admin') machineFields.aliases = machine.aliases || {};
            // 档案引用共享：为电视展开家长端共享视图（主本 + 引用 + 可引用候选）。
            // 只做派生，不落盘；viewer 为当前家长号，引用可见性按 source.sharedTo 白名单校验。
            const shareView = machineKind(machine) === 'tv'
                ? parentalShare.buildShareView(machine, machineMap, admin.name)
                : null;
            return {
                ...machineFields,
                alias,
                kind: machineKind(machine),
                ownerName: config.ownerName,
                parentalShareView: shareView,
                // 设备通信账号的展示名（后台设备列表 / 家长端按此列回落）。
                commDisplayName: usersByName.get(machine.commAccount)?.displayName || '',
                parents: config.parents,
                effectiveHomes: config.homes,
                homesSource: config.source,
                layoutKey: config.layoutKey,
                online: machine.lastSeen > 0 && nowMs() - machine.lastSeen < MACHINE_ONLINE_MS,
            };
        });
        allMachines.sort((a, b) => {
            if (a.online !== b.online) return a.online ? -1 : 1;
            return (b.lastSeen || 0) - (a.lastSeen || 0);
        });
        // 家长只能看到绑定到自己名下的电视；中控设备不参与家长绑定。
        // 未绑定的电视单独给出，供家长自助认领。
        const tvMachines = allMachines.filter((machine) => machine.kind === 'tv');
        const machines = isParent
            ? tvMachines.filter((machine) => machine.parents.includes(admin.name))
            : allMachines;
        // 一台电视可被多个家长绑定，家长也可绑定任意多台电视：未包含当前
        // 家长的电视都作为「可加入」项返回，不再要求设备完全未绑定。
        const availableMachines = isParent
            ? tvMachines.filter((machine) => !machine.parents.includes(admin.name))
            : [];

        // 账号 → 关联设备（通信账号或所属中控）：后台用户列表展示设备备注名用。
        const machinesByAccount = new Map();
        for (const machine of machines) {
            const keys = new Set([machine.commAccount, machine.owner].filter(Boolean));
            for (const key of keys) {
                const list = machinesByAccount.get(key) || [];
                if (!list.some((item) => item.id === machine.id)) {
                    list.push({ id: machine.id, name: machine.name, nameSet: machine.nameSet });
                }
                machinesByAccount.set(key, list);
            }
        }

        const homeSet = new Set();
        for (const machine of machines) {
            for (const home of machine.knownHomes) homeSet.add(home);
            if (machine.homes) for (const home of machine.homes) homeSet.add(home);
        }
        for (const user of (isParent ? users.filter((item) => item.name === admin.name) : users)) {
            if (user.homes) for (const home of user.homes) homeSet.add(home);
        }
        const homes = Array.from(homeSet).sort((a, b) => a.localeCompare(b, 'zh-CN'));

        const allLayouts = Object.entries(readLayouts()).map(([key, layout]) => ({
            key,
            owner: key.startsWith('device_') ? '' : key,
            ...layout,
        }));
        // 家长只能看到自己账号名下 / 自己绑定设备的布局，避免顺带拿到全部
        // 家庭的数据（布局 Tab 本身已对家长隐藏，这里做服务端兜底）。
        const layouts = isParent
            ? allLayouts.filter(
                (layout) => layout.owner === admin.name || machines.some((machine) => machine.layoutKey === layout.key),
            )
            : allLayouts;

        const realtime = onlineAccounts() || [];
        const visibleAccounts = new Set([admin.name]);
        for (const machine of machines) {
            if (machine.commAccount) visibleAccounts.add(machine.commAccount);
            visibleAccounts.add(machine.id);
        }
        return {
            serverTime: nowMs(),
            admin,
            users: (isParent ? users.filter((user) => user.name === admin.name) : users).map((user) => ({
                ...user,
                machineCount: tvMachines.filter((machine) => machine.parents.includes(user.name)).length,
                machines: machinesByAccount.get(user.name) || [],
            })),
            machines,
            availableMachines,
            homes,
            layouts,
            realtimeOnline: isParent ? realtime.filter((account) => visibleAccounts.has(account)) : realtime,
            stats: {
                users: isParent ? 1 : users.length,
                machines: machines.length,
                online: machines.filter((machine) => machine.online).length,
                homes: homes.length,
            },
        };
    }

    app.get('/api/admin/overview', requireParentOperator, (req, res) => {
        try {
            return jsonOk(res, buildOverview(req.adminUser));
        } catch (error) {
            console.error('[admin] 读取概览失败:', error);
            return jsonFail(res, error.message);
        }
    });

    // ------------------------------------------------------------ 智能场景引擎

    /** ESP 小屏列表：感应实体与「感应/按键」触发源都从这里选。 */
    function espMachines() {
        return Object.values(readMachines()).filter((machine) => isEspMachine(machine));
    }

    // 只翻译最常见的几个，其余原样露出 service 名（自定义动作不该被硬编码挡住）。
    const HA_ACTION_TEXT = { turn_on: '开', turn_off: '关', toggle: '切换', run: '执行' };

    /** 动作的人话标签：卡片摘要、执行结果、日志三处共用。 */
    function sceneActionLabel(action) {
        if (!action) return '';
        if (action.label) return action.label;
        if (action.type === 'delay') return `等待 ${action.seconds} 秒`;
        if (action.type === 'ha') {
            const text = HA_ACTION_TEXT[action.action] || action.action;
            return `${action.entityId} ${text}${action.param ? `(${action.param})` : ''}`;
        }
        if (action.type === 'remote') {
            const target = readMachines()[action.target];
            const cmd = REMOTE_CMD_MAP.get(action.action);
            return `${target ? (target.name || target.id) : action.target} ${cmd ? cmd.label : action.action}`;
        }
        return '';
    }

    /**
     * 场景动作执行：直接复用 ESP 按键那两条路径（HA / 遥控），
     * 不另写一套，避免同一个动作在按键和自动化里行为不一致。
     *
     * 与按键的一处差异：遥控送达数为 0 在这里算失败。按键是「有人在屏前按，
     * 提示已发送即可」；自动化没人看着，发出去了却没人接，等于没做到，
     * 应该让卡片标红而不是假装成功。
     */
    async function runSceneAction(action) {
        if (!action || typeof action !== 'object') throw new Error('动作配置无效');
        if (action.type === 'ha') {
            await callHaService(action.entityId, action.action, action.param);
            return;
        }
        if (action.type === 'remote') {
            const target = readMachines()[action.target];
            if (!target) throw new Error('绑定的中控/电视已不存在');
            if (target.kind !== 'home' && target.kind !== 'tv') throw new Error('绑定的设备不是中控或电视');
            if (!remoteCapabilities(target.kind).some((item) => item.cmd === action.action)) {
                throw new Error(`${target.name || '目标设备'} 不支持「${action.action}」`);
            }
            const account = target.commAccount || '';
            if (!account) throw new Error('目标设备缺少通信账号，请让它重新连接一次');
            const lastSeen = Number(target.lastSeen) || 0;
            if (!lastSeen || nowMs() - lastSeen > MACHINE_ONLINE_MS) {
                throw new Error(`${target.name || '目标设备'} 离线`);
            }
            const frame = {
                t: 'msg',
                from: 'scene',
                to: account,
                body: JSON.stringify({ t: 'cmd', name: action.action, args: remoteCommandArgs(action) }),
                ts: nowMs(),
            };
            const delivered = pushRemoteCommand(account, frame) || 0;
            if (!delivered) throw new Error(`${target.name || '目标设备'} 暂无在线连接`);
            return;
        }
        throw new Error(`不支持的动作类型：${action.type}`);
    }

    /** 保存时校验遥控目标，避免存进一个永远失败的动作（设计文档第七节）。 */
    function checkSceneRemote(targetId, cmd, index) {
        const machines = readMachines();
        const target = machines[targetId];
        if (!target) throw new Error(`第 ${index} 个动作：绑定的设备不存在，请重新选择`);
        if (target.kind !== 'home' && target.kind !== 'tv') {
            throw new Error(`第 ${index} 个动作：只能遥控中控或电视`);
        }
        if (!remoteCapabilities(target.kind).some((item) => item.cmd === cmd)) {
            throw new Error(`第 ${index} 个动作：${target.name || '目标设备'} 不支持该命令`);
        }
    }

    // 场景条件的实体状态来源，与 ESP「插入实体」弹窗里的遥控伪实体同源：
    // HA 实体走 haCatalogService.getStates；remote.<设备>.<字段> 走机器表反查。
    const sceneReadRemoteState = (entityId) => {
        const match = /^remote\.([a-z0-9_]+)(?:\.([a-z]+))?$/i.exec(String(entityId || ''));
        if (!match) return '';
        const machines = readMachines();
        const machine = Object.values(machines).find((m) => remoteEntityId(m.id) === `remote.${match[1].toLowerCase()}`);
        if (!machine || (machine.kind !== 'home' && machine.kind !== 'tv')) return '';
        const fields = remoteStateFields(remoteStateOf(machine.commAccount || ''));
        if (match[2] && REMOTE_STATE_FIELDS.includes(match[2])) return fields[match[2]] || '';
        return fields.text || '';
    };

    const sceneEngine = attachScenes({
        file: scenesFile,
        runAction: runSceneAction,
        listMachines: espMachines,
        labelOf: sceneActionLabel,
        checkRemote: checkSceneRemote,
        getStates: (ids) => haCatalogService.getStates(ids),
        readRemoteState: sceneReadRemoteState,
        log: (message) => console.log(`[scenes] ${message}`),
    });

    // 1 秒推进 holdSec 计时（定时触发的 30 秒节流在引擎内部）。unref 让进程不被它挂住。
    const sceneTickTimer = setInterval(() => {
        try {
            sceneEngine.tick();
        } catch (error) {
            console.error('[scenes] tick 失败:', error.message);
        }
    }, 1000);
    if (typeof sceneTickTimer.unref === 'function') sceneTickTimer.unref();

    // ------------------------------------------------------------ oled-7.75 掉线告警
    //
    // 12-09 那次：棠德 S3 在 00:01:54 之后 11 小时零心跳，后台列表里只有「离线」两个字，
    // 没人发现，最后靠人肉看列表才知道。这里每 60 秒扫一遍：
    //   主机（常供电，sleepSec=0）：lastSeen 超 3 分钟就告警
    //   从机（深睡，sleepSec>0）    ：lastSeen 超 sleepSec + 10 分钟才告警（深睡本来就不上报）
    // 恢复时补一条「已恢复（中断 X 分钟）」，形成闭环。
    const alertsDir = path.join(datasDir, 'alerts');
    fs.mkdirSync(alertsDir, { recursive: true });
    const alertState = new Map();   // deviceId -> { since }，仅在内存，进程重启后重新判定

    function alertDayKey(ts) {
        const d = new Date(ts);
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    }

    function appendAlert(record) {
        try {
            fs.appendFileSync(path.join(alertsDir, `alerts-${alertDayKey(record.at)}.jsonl`),
                `${JSON.stringify(record)}\n`, 'utf8');
        } catch (error) {
            console.error('[alert] 落盘失败:', error.message);
        }
    }

    function readRecentAlerts(limit) {
        try {
            const file = path.join(alertsDir, `alerts-${alertDayKey(Date.now())}.jsonl`);
            if (!fs.existsSync(file)) return [];
            const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
            return lines.slice(-limit)
                .map((line) => { try { return JSON.parse(line); } catch (_) { return null; } })
                .filter(Boolean);
        } catch (_) {
            return [];
        }
    }

    function scanOfflineAlerts() {
        let machines;
        try {
            machines = readMachines();
        } catch (_) {
            return;
        }
        const now = Date.now();
        for (const machine of Object.values(machines)) {
            if (!isEspMachine(machine) || !machine.id) continue;
            const lastSeen = Number(machine.lastSeen) || 0;
            if (!lastSeen) continue;   // 从没上报过：还没联网，不告警
            const sleepSec = Number(machine.sleepSec) || 0;
            // 主从以 role 为准：主机常供电、20 秒一次心跳，3 分钟没消息就该报。
            // 不能只看 sleepSec——棠德 S3 是 master 却带着 sleepSec=21600，
            // 按 sleepSec 判会把「主机掉线」拖到 6 小时后才告警，等于没有告警。
            const isSlave = machine.role === 'slave'
                || (machine.role !== 'master' && sleepSec > 0);
            // 深睡从机本来就不常上报，阈值要按它自己的唤醒节奏放宽。
            const limitMs = isSlave ? sleepSec * 1000 + 10 * 60 * 1000 : 3 * 60 * 1000;
            const downMs = now - lastSeen;
            const state = alertState.get(machine.id);
            if (downMs > limitMs) {
                if (state) continue;
                alertState.set(machine.id, { since: lastSeen });
                appendAlert({
                    type: 'offline',
                    deviceId: machine.id,
                    name: machine.name || '',
                    downMin: Math.round(downMs / 60000),
                    limitMin: Math.round(limitMs / 60000),
                    at: now,
                });
                console.log(`[alert] ${machine.id} 心跳中断 ${Math.round(downMs / 60000)} 分钟`);
            } else if (state) {
                alertState.delete(machine.id);
                const gapMin = Math.max(1, Math.round((now - state.since) / 60000));
                appendAlert({
                    type: 'online',
                    deviceId: machine.id,
                    name: machine.name || '',
                    gapMin,
                    at: now,
                });
                console.log(`[alert] ${machine.id} 已恢复（中断约 ${gapMin} 分钟）`);
            }
        }
    }

    const alertTimer = setInterval(scanOfflineAlerts, 60000);
    if (typeof alertTimer.unref === 'function') alertTimer.unref();
    setTimeout(scanOfflineAlerts, 15000);   // 启动 15 秒后先扫一次，不用等满一分钟

    app.get('/api/admin/alerts', requireAdmin, (req, res) => {
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
        return jsonOk(res, {
            alerts: readRecentAlerts(limit),
            active: [...alertState.keys()],
        });
    });

    /**
     * 轻量人体感应状态：admin 设备列表高频轮询专用。
     *
     * 上游固件在 PIR 电平跳变时立刻发心跳（不受 60 秒心跳影响），所以链路本身
     * 是秒级的；界面的滞后完全取决于这个轮询间隔。走 buildOverview 太重
     * （整机列表 + 页面配置），这里只回 id + espPresence。
     */
    app.get('/api/admin/esp/presence', requireParentOperator, (req, res) => {
        try {
            // 感应四态（有人/无人/休眠/离线）统一走场景引擎的归一化，前端只管展示。
            const entityById = new Map(sceneEngine.presenceEntities()
                .map((entity) => [entity.deviceId, entity]));
            const devices = Object.values(readMachines())
                .filter((machine) => isEspMachine(machine))
                .map((machine) => {
                    const entity = entityById.get(machine.id);
                    return {
                        id: machine.id,
                        espPresence: normalizeEspPresence(machine.espPresence),
                        // 兼容旧字段：online = 心跳窗口内；sleeping = 深睡从机休眠窗口内。
                        online: entity ? entity.online
                            : (Boolean(machine.lastSeen) && nowMs() - machine.lastSeen <= MACHINE_ONLINE_MS),
                        sleeping: entity ? Boolean(entity.sleeping) : false,
                        // presenceState：present/absent/sleep/unknown，没上报过感应为 null。
                        presenceState: entity ? entity.presence : null,
                        presenceText: entity ? entity.presenceText : '',
                        lastSeen: machine.lastSeen || 0,
                    };
                });
            return jsonOk(res, { devices });
        } catch (error) {
            console.error('[admin] 读取感应状态失败:', error);
            return jsonFail(res, error.message);
        }
    });

    // ------------------------------------------------------------ 智能 Tab 接口

    /**
     * 人体感应历史：近 N 天每天「有人」次数（PIR 无人→有人跳变算一次），按设备分组。
     * 数据来自 presence-YYYY-MM-DD.jsonl（8.15 起开始记录，之前的补不回来）。
     */
    app.get('/api/admin/esp/presence/history', requireParentOperator, (req, res) => {
        try {
            const days = Math.max(1, Math.min(PRESENCE_LOG_KEEP_DAYS, Math.round(Number(req.query.days) || 7)));
            return jsonOk(res, readPresenceHistory(days));
        } catch (error) {
            console.error('[admin] 读取感应历史失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /**
     * 场景列表：一次拉全量（量级小），前端切 Tab 时调一次就够。
     * 顺带回感应实体与全局设置，省掉两次请求。
     */
    app.get('/api/admin/scenes', requireParentOperator, (req, res) => {
        try {
            return jsonOk(res, {
                scenes: sceneEngine.list(),
                settings: sceneEngine.settings(),
                presence: sceneEngine.presenceEntities(),
            });
        } catch (error) {
            console.error('[admin] 读取场景失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 全局设置只有一项：occupied 判空闲窗口（秒）。 */
    app.put('/api/admin/scenes/settings', requireParentOperator, (req, res) => {
        try {
            return jsonOk(res, sceneEngine.setSettings(req.body || {}), '已保存');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    app.post('/api/admin/scenes', requireParentOperator, (req, res) => {
        try {
            return jsonOk(res, sceneEngine.create(req.body || {}), '已创建');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    app.put('/api/admin/scenes/:id', requireParentOperator, (req, res) => {
        try {
            return jsonOk(res, sceneEngine.update(String(req.params.id || ''), req.body || {}), '已保存');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    app.delete('/api/admin/scenes/:id', requireParentOperator, (req, res) => {
        try {
            return jsonOk(res, sceneEngine.remove(String(req.params.id || '')), '已删除');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** 开关单独一条：列表上高频点，避免整表覆盖把别人的编辑冲掉。 */
    app.patch('/api/admin/scenes/:id/enabled', requireParentOperator, (req, res) => {
        try {
            const body = req.body || {};
            return jsonOk(res, sceneEngine.setEnabled(String(req.params.id || ''), body.enabled), '已更新');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /**
     * 执行 / 试运行。手动执行 force=true，忽略 enabled 与冷却；
     * 返回逐步结果，前端按 steps 渲染哪一步失败、失败原因。
     */
    app.post('/api/admin/scenes/:id/run', requireParentOperator, async (req, res) => {
        try {
            const result = await sceneEngine.run(String(req.params.id || ''), { reason: 'manual', force: true });
            if (result.skipped) return jsonFail(res, result.reason);
            return jsonOk(res, result, result.ok ? '已执行' : '部分动作失败');
        } catch (error) {
            console.error('[admin] 执行场景失败:', error.message);
            return jsonFail(res, error.message);
        }
    });

    /**
     * 感应实体（虚拟，不是 HA 实体）。
     *
     * `presence` 是传感器电平，人坐着不动 2 秒就会变无人；`occupied` 是
     * 「最近 occupiedWindowSec 秒内出现过有人」的去抖值，判断「人还在不在」用它。
     */
    app.get('/api/admin/presence/entities', requireParentOperator, (req, res) => {
        try {
            return jsonOk(res, {
                windowSec: sceneEngine.settings().occupiedWindowSec,
                entities: sceneEngine.presenceEntities(),
            });
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** 儿童模式相关查询只涉及电视设备（中控不参与）。 */
    function scopedMachines(user) {
        const tvs = Object.values(readMachines()).filter((machine) => isTvMachine(machine));
        if (user.role === 'admin') return tvs;
        return tvs.filter((machine) => machine.parents.includes(user.name));
    }

    /** 设备对应的通信账号集合：事件 from/to 命中任一即可纳入记录。 */
    function machineAccounts(machines) {
        const accounts = new Set();
        for (const machine of machines) {
            if (machine.commAccount) accounts.add(machine.commAccount);
            accounts.add(machine.id);
        }
        return Array.from(accounts);
    }

    function machineForEvent(machines, event) {
        return machines.find((machine) => machine.commAccount === event.from || machine.id === event.from);
    }

    /**
     * 从 `parental_watch` 心跳还原会话级观看记录。
     *
     * 心跳里带每个孩子的累计 `sessionSec`，因此可用 `event.ts - sessionSec`
     * 反推本次会话起点；同一孩子会话内的心跳会命中同一段时间窗。
     */
    function deriveParentalSessions(machines, events) {
        const sessions = [];
        const lastByChild = new Map();
        const seen = new Set();
        const sorted = events
            .filter((event) => event && event.event === 'parental_watch' && event.data)
            .sort((a, b) => a.ts - b.ts);
        for (const event of sorted) {
            // 兼容旧版按家长扇出时落库的副本：同一事件 id 只处理一次。
            if (event.id) {
                if (seen.has(event.id)) continue;
                seen.add(event.id);
            }
            const machine = machineForEvent(machines, event);
            if (!machine) continue;
            const data = event.data || {};
            const childIds = Array.isArray(data.childIds) ? data.childIds : [];
            const sessionSecByChild = data.sessionSecByChild && typeof data.sessionSecByChild === 'object'
                ? data.sessionSecByChild
                : {};
            const dailySecByChild = data.dailySecByChild && typeof data.dailySecByChild === 'object'
                ? data.dailySecByChild
                : {};
            for (const childId of childIds) {
                const sessionSec = Number(sessionSecByChild[childId]);
                if (!Number.isFinite(sessionSec) || sessionSec <= 0) continue;
                const startMs = event.ts - sessionSec * 1000;
                // 时长按「主本档案坐标」归并：引用档案归到来源电视 / 主本档案，
                // 使同一档案在客厅 + 卧室的观看会话累加到同一条（每日限额共用）。
                // 实际观看的电视仍记录在本条 session 的 machineId/machineName（分台明细）。
                const anchor = parentalShare.durationAnchorKey(machine, readMachines(), childId);
                const key = anchor;
                const anchorChildId = anchor.slice(anchor.indexOf(':') + 1);
                const last = lastByChild.get(key);
                if (last && Math.abs(last.startMs - startMs) < 120000) {
                    last.endMs = Math.max(last.endMs, event.ts);
                    last.durationSec = Math.max(last.durationSec, sessionSec);
                    last.dailySec = Math.max(last.dailySec, Number(dailySecByChild[childId]) || 0);
                    continue;
                }
                const resolved = parentalShare.resolveChild(machine, readMachines(), childId, null);
                const child = resolved.kind === 'master' ? resolved.child
                    : resolved.kind === 'shared' ? resolved.child
                        : (machine.parental && machine.parental.children || []).find((item) => item.id === childId);
                const session = {
                    machineId: machine.id,
                    machineName: machine.name,
                    // anchorKey / anchorChildId：家长端据此跨电视合并时长。
                    anchorKey: anchor,
                    anchorChildId,
                    childId,
                    childName: child ? child.name : childId,
                    date: data.date || '',
                    startMs,
                    endMs: event.ts,
                    durationSec: sessionSec,
                    dailySec: Number(dailySecByChild[childId]) || 0,
                };
                sessions.push(session);
                lastByChild.set(key, session);
            }
        }
        sessions.sort((a, b) => b.endMs - a.endMs);
        return sessions.slice(0, 200);
    }

    app.get('/api/admin/parental/records', requireParentOperator, (req, res) => {
        try {
            const user = req.adminUser;
            const machines = scopedMachines(user);
            const accounts = machineAccounts(machines);
            // 观看心跳改为 25 秒后，放宽到内存上限 5000 条以保留接近一天的会话。
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5000, 1), 5000);
            const watch = eventsForAccounts(accounts, { event: 'parental_watch', limit });
            const unlock = eventsForAccounts(accounts, { event: 'parental_unlock_request', limit });
            // 电视端同一解锁请求会「owner 直投 + 管理员」双发（id 不同、短码
            // 相同），按短码去重，避免记录页出现两条一样的请求。
            const unlockSeen = new Set();
            const uniqueUnlock = unlock.filter((event) => {
                const code = String((event.data && event.data.code) || '').trim();
                const key = code ? `${event.from}|${code}` : (event.id || `${event.ts}`);
                if (unlockSeen.has(key)) return false;
                unlockSeen.add(key);
                return true;
            });
            return jsonOk(res, {
                machines: machines.map((machine) => ({
                    ...machine,
                    online: machine.lastSeen > 0 && nowMs() - machine.lastSeen < MACHINE_ONLINE_MS,
                })),
                sessions: deriveParentalSessions(machines, watch),
                unlockRequests: uniqueUnlock.map((event) => {
                    const machine = machineForEvent(machines, event);
                    return {
                        ...event,
                        machineName: machine ? machine.name : '',
                    };
                }),
            });
        } catch (error) {
            console.error('[admin] 读取家长记录失败:', error);
            return jsonFail(res, error.message);
        }
    });

    // 接口流量统计查询：?date=YYYY-MM-DD（空 = 今天）。
    const traffic = options.traffic || null;
    app.get('/api/admin/traffic', requireAdmin, (req, res) => {
        try {
            if (!traffic) return jsonFail(res, '流量统计未启用');
            const date = String(req.query.date || '').trim();
            if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
                return jsonFail(res, '日期格式应为 YYYY-MM-DD');
            }
            const stats = traffic.snapshot(date);
            if (!stats) return jsonFail(res, '该日期没有统计数据');
            return jsonOk(res, {
                dates: traffic.availableDates(),
                stats,
            });
        } catch (error) {
            console.error('[admin] 读取流量统计失败:', error);
            return jsonFail(res, error.message);
        }
    });

    // 上传镜像转发状态（只读，admin 权限；不含 serviceToken 明文）。
    app.get('/api/admin/forward/status', requireAdmin, (req, res) => {
        try {
            if (!forward) return jsonFail(res, '镜像转发未启用');
            return jsonOk(res, forward.status());
        } catch (error) {
            console.error('[admin] 读取镜像转发状态失败:', error);
            return jsonFail(res, error.message);
        }
    });

    app.put('/api/admin/users/:name', requireAdmin, (req, res) => {
        try {
            const name = safeUsername(req.params.name);
            if (!name || !fs.existsSync(passwordPath(name))) {
                return jsonFail(res, '用户不存在');
            }
            const info = readUserInfo(name);
            const user = normalizeUser(info);

            if (Object.prototype.hasOwnProperty.call(req.body || {}, 'homes')) {
                info.homes = normalizeHomes(req.body.homes);
            }
            if (Object.prototype.hasOwnProperty.call(req.body || {}, 'displayName')) {
                // 空串 = 清除展示名，回落账号 id（与本人自助改名接口口径一致）。
                const nextDisplayName = String(req.body.displayName || '').trim().slice(0, 40);
                if (nextDisplayName) info.displayName = nextDisplayName;
                else delete info.displayName;
            }
            if (Object.prototype.hasOwnProperty.call(req.body || {}, 'enabled')) {
                if (name === ADMIN_USERNAME && req.body.enabled === false) {
                    return jsonFail(res, '不能禁用管理员账号');
                }
                info.enabled = req.body.enabled !== false;
            }
            if (Object.prototype.hasOwnProperty.call(req.body || {}, 'role')) {
                if (name === ADMIN_USERNAME && req.body.role !== 'admin') {
                    return jsonFail(res, '不能降级管理员账号');
                }
                // 三级角色：admin / parent / user（其余值按 user 归一）。
                info.role = req.body.role === 'admin' ? 'admin' : (req.body.role === 'parent' ? 'parent' : 'user');
            }
            writeUserInfo(name, info);
            console.log(`[admin] 更新用户 ${name}: homes=${JSON.stringify(info.homes)} role=${info.role}`);
            // 用户家庭白名单变化会影响其名下设备 → 逐台推送最新生效配置。
            for (const machine of Object.values(readMachines())) {
                if (machine.owner === name) pushConfigToMachine(machine, { reason: 'user' });
            }
            return jsonOk(res, { user: normalizeUser(readUserInfo(name)) });
        } catch (error) {
            console.error('[admin] 更新用户失败:', error);
            return jsonFail(res, error.message);
        }
    });

    app.put('/api/admin/machines/:id', requireParentOperator, (req, res) => {
        try {
            const id = safeDeviceId(req.params.id);
            if (!id) return jsonFail(res, '设备 ID 无效');
            const machines = readMachines();
            const machine = machines[id];
            if (!machine) return jsonFail(res, '设备不存在');
            const usersByName = new Map(listUsers().map((user) => [user.name, user]));
            const isParent = req.adminUser.role === 'parent';
            const kind = machineKind(machine);
            if (isParent && !machine.parents.includes(req.adminUser.name)) {
                return jsonFail(res, '家长只能编辑已绑定到自己名下的设备', 403, 403);
            }
            if (kind === 'home' && Object.prototype.hasOwnProperty.call(req.body || {}, 'parents')) {
                return jsonFail(res, '中控设备不支持绑定家长');
            }
            if (kind === 'home' && Object.prototype.hasOwnProperty.call(req.body || {}, 'parental')) {
                return jsonFail(res, '中控设备没有儿童模式');
            }
            if (kind === 'parent' && Object.prototype.hasOwnProperty.call(req.body || {}, 'parents')) {
                return jsonFail(res, '家长端设备不支持绑定家长');
            }
            if (kind === 'parent' && Object.prototype.hasOwnProperty.call(req.body || {}, 'parental')) {
                return jsonFail(res, '家长端设备没有儿童模式');
            }

            if (Object.prototype.hasOwnProperty.call(req.body || {}, 'name')) {
                // 空值 = 清除备注：normalizeMachine 会把 name 回落成占位符并置
                // nameSet=false，不再把「未命名设备」当成用户设置的真名。
                machine.name = String(req.body.name || '').trim().slice(0, MAX_MACHINE_NAME);
            }
            if (Object.prototype.hasOwnProperty.call(req.body || {}, 'owner')) {
                // 归属变更会重排 parents，家长无权改写（否则可挤掉其他家长）。
                if (isParent) return jsonFail(res, '家长不能修改设备归属', 403, 403);
                const owner = String(req.body.owner || '').trim();
                if (owner && !usersByName.has(owner)) {
                    return jsonFail(res, '所属用户不存在');
                }
                machine.owner = owner;
            }
            if (Object.prototype.hasOwnProperty.call(req.body || {}, 'parents')) {
                const raw = req.body.parents;
                if (!Array.isArray(raw)) return jsonFail(res, 'parents 必须是账号数组');
                const requested = normalizeStringList(raw, MAX_PARENT_ACCOUNTS);
                for (const name of requested) {
                    const user = usersByName.get(name);
                    if (!user) return jsonFail(res, `家长账号不存在：${name}`);
                    if (user.role !== 'parent' && user.role !== 'admin') {
                        return jsonFail(res, `账号不是家长角色：${name}`);
                    }
                }
                if (isParent) {
                    const self = req.adminUser.name;
                    const others = machine.parents.filter((name) => name !== self);
                    if (requested.some((name) => name !== self)) {
                        return jsonFail(res, '家长只能绑定自己，其他家长需由管理员分配', 403, 403);
                    }
                    // 已有其他家长时只允许增删自己，不能把别人挤掉。
                    machine.parents = others.concat(requested.includes(self) ? [self] : []);
                } else {
                    machine.parents = requested;
                }
            }
            if (Object.prototype.hasOwnProperty.call(req.body || {}, 'homes')) {
                machine.homes = normalizeHomes(req.body.homes);
            }
            const placementChanged = Object.prototype.hasOwnProperty.call(req.body || {}, 'placement')
                && JSON.stringify(normalizePlacement(req.body.placement))
                    !== JSON.stringify(normalizePlacement(machine.placement));
            if (Object.prototype.hasOwnProperty.call(req.body || {}, 'placement')) {
                machine.placement = normalizePlacement(req.body.placement);
            }
            // 儿童模式配置（方案 §2.2 三处小改之一）：body 给 parental 对象则校验后
            // 整体替换（整对象替换语义，后台表单先读后改再全量回传）；给 null 清除；
            // 不给该键则保持原值。校验失败 throw → 走下方 catch 整体拒绝，不落盘。
            if (Object.prototype.hasOwnProperty.call(req.body || {}, 'parental')) {
                // D-03 只读代管：admin 可看全量但禁止写家长配置。
                if (req.adminUser.role === 'admin') {
                    return jsonFail(res, '只读代管不支持修改儿童模式配置，请使用家长号操作', 403, 403);
                }
                // D-02 写路径：把整份 parental 拆分写入家庭级存储
                // （children→FamilyChild / 分配→Assignment / 本台设置→DeviceLocal），
                // 不再以 machine.parental 为生效来源。读路径由 resolveMachineConfig
                // 改走 projectDevice 投影。这里把投影写回 machine.parental，使响应
                // 回声与 GET /config 一致（客户端 saveParental 据此回读校验）。
                applyParentalToFamily(machine, req.body.parental, req.adminUser.name);
                machine.parental = familyStore.projectDevice(machine.id);
            }
            machines[id] = normalizeMachine(id, machine);
            saveMachines(machines);
            console.log(`[admin] 更新设备 ${id}: parents=${JSON.stringify(machine.parents)} homes=${JSON.stringify(machine.homes)} parental=${machine.parental ? machine.parental.mode : 'null'}`);
            pushConfigToMachine(machines[id], { reason: 'machine' });
            // 设备级归属（placement）变更后，虚拟实体走公开字典下发。
            // 递增字典版本并给在线中控推 config 帧，触发 App 热重拉，无需重启。
            if (placementChanged) {
                deviceTypeService.touch();
                pushConfigForDeviceTypes({ reason: 'placement' });
                console.log(`[admin] ${id} 归属已变更，已推送中控热更新`);
            }
            return jsonOk(res, { machine: machines[id] });
        } catch (error) {
            console.error('[admin] 更新设备失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /**
     * 家长私有别名（方案 B）：只写当前操作者自己的 `aliases[账号]`，
     * 不改设备全局备注 `machine.name`，也不影响其他家长看到的名称。
     *
     * 权限与改名一致：家长必须是该设备的绑定家长；管理员可写任意设备
     *（写的是管理员自己账号下的别名）。
     */
    app.put('/api/admin/machines/:id/alias', requireParentOperator, (req, res) => {
        try {
            const id = safeDeviceId(req.params.id);
            if (!id) return jsonFail(res, '设备 ID 无效');
            const machines = readMachines();
            const machine = machines[id];
            if (!machine) return jsonFail(res, '设备不存在');
            const operator = req.adminUser;
            if (operator.role !== 'admin' && !machine.parents.includes(operator.name)) {
                return jsonFail(res, '只能给已绑定到自己名下的设备设置别名', 403, 403);
            }
            const alias = String((req.body && req.body.alias) || '').trim().slice(0, MAX_ALIAS_LENGTH);
            const nextAliases = { ...(machine.aliases || {}) };
            if (alias) nextAliases[operator.name] = alias;
            else delete nextAliases[operator.name];
            machine.aliases = nextAliases;
            machines[id] = normalizeMachine(id, machine);
            saveMachines(machines);
            const deviceAccount = machines[id].commAccount || id;
            console.log(`[admin] 设备别名 ${id} ${operator.name}=${alias || '(清除)'}`);
            // 只通知改名者自己的连接：别名是私有数据，不能发给其他家长。
            if (typeof options.pushAlias === 'function') {
                options.pushAlias(operator.name, { id, account: deviceAccount, alias });
            }
            return jsonOk(res, { id, alias });
        } catch (error) {
            console.error('[admin] 更新设备别名失败:', error);
            return jsonFail(res, error.message);
        }
    });

    // ------------------------------------------------------------ 档案引用共享

    /** 家长可写某台电视：必须是绑定家长；管理员放行。 */
    function canManageTv(req, machine) {
        if (!machine) return false;
        if (req.adminUser.role === 'parent') return Array.isArray(machine.parents) && machine.parents.includes(req.adminUser.name);
        return true;
    }

    /**
     * 设置本台某个主本档案的「对外分享」家长号白名单（owner opt-in）。
     * 只能改本台 children[] 里的主本档案；引用来的档案无权设置。
     */
    app.put('/api/admin/parental/share-to', requireParentWriter, (req, res) => {
        try {
            const body = req.body || {};
            const id = safeDeviceId(body.deviceId);
            const childId = String(body.childId || '').trim();
            if (!id) return jsonFail(res, 'deviceId 无效');
            if (!childId) return jsonFail(res, 'childId 无效');
            const machines = readMachines();
            const machine = machines[id];
            if (!machine) return jsonFail(res, '设备不存在', 404, 404);
            if (machineKind(machine) !== 'tv') return jsonFail(res, '只有电视设备支持儿童档案');
            if (!canManageTv(req, machine)) return jsonFail(res, '只能管理绑定到自己名下的电视', 403, 403);
            const children = machine.parental && Array.isArray(machine.parental.children) ? machine.parental.children : [];
            const child = children.find((c) => c.id === childId);
            if (!child) return jsonFail(res, '本台主本档案不存在（引用档案不能设置分享）', 404, 404);
            child.sharedTo = parentalShare.normalizeSharedTo(body.sharedTo, 'sharedTo');
            machines[id] = normalizeMachine(id, machine);
            saveMachines(machines);
            const view = parentalShare.buildShareView(machines[id], machines, req.adminUser.name);
            console.log(`[share] ${req.adminUser.name} 设置 ${id}/${childId} sharedTo=${JSON.stringify(child.sharedTo)}`);
            return jsonOk(res, { deviceId: id, childId, sharedTo: child.sharedTo, view }, '分享范围已保存');
        } catch (error) {
            console.error('[share] 设置分享范围失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /**
     * 添加一条引用：当前家长在自己绑定的目标电视上，引用一个可见的主本档案。
     * 可见性：来源档案是同一家长号名下其它电视（默认可见），或来源档案 sharedTo 含当前家长号。
     * 只引用主本（来源 children[]），不允许引用别人「引用进来」的档案（杜绝多级链与环）。
     */
    app.post('/api/admin/parental/shared', requireParentWriter, (req, res) => {
        try {
            const body = req.body || {};
            const id = safeDeviceId(body.deviceId);
            const fromMachineId = safeDeviceId(body.fromMachineId);
            const fromChildId = String(body.fromChildId || '').trim();
            if (!id || !fromMachineId || !fromChildId) return jsonFail(res, 'deviceId / fromMachineId / fromChildId 不能为空');
            if (id === fromMachineId) return jsonFail(res, '不能引用本台自己的档案');
            const machines = readMachines();
            const machine = machines[id];
            if (!machine) return jsonFail(res, '目标电视不存在', 404, 404);
            if (machineKind(machine) !== 'tv') return jsonFail(res, '只有电视设备支持档案引用');
            if (!canManageTv(req, machine)) return jsonFail(res, '只能管理绑定到自己名下的电视', 403, 403);
            const source = machines[fromMachineId];
            if (!source || machineKind(source) !== 'tv') return jsonFail(res, '来源电视不存在', 404, 404);
            // 来源档案必须是主本（children[]），不能是引用（shared[]）。
            const sourceChildren = source.parental && Array.isArray(source.parental.children) ? source.parental.children : [];
            const child = sourceChildren.find((c) => c.id === fromChildId);
            if (!child) {
                // 引用失败的现场：多半是客户端缓存的旧 childId（档案被重建/换 id）或选了「引用进来」的档案。
                console.warn('[parental/share] 引用失败: 来源档案不存在', JSON.stringify({
                    viewer: req.adminUser.name,
                    target: id,
                    fromMachineId,
                    fromChildId,
                    sourceChildren: sourceChildren.map((c) => `${c.id}:${c.name}`),
                    sourceRefs: ((source.parental && source.parental.shared) || []).map((r) => `${r.childId}:${r.name}`),
                }));
                return jsonFail(res, '来源档案不存在或不是主本档案', 404, 404);
            }
            const viewer = req.adminUser.name;
            const sameAccount = Array.isArray(source.parents) && source.parents.includes(viewer);
            const sharedTo = Array.isArray(child.sharedTo) ? child.sharedTo : [];
            if (!sameAccount && !sharedTo.includes(viewer)) {
                // 管理员可代管引用做排查；家长必须命中白名单或同账号。
                if (req.adminUser.role !== 'admin') {
                    return jsonFail(res, '该档案未分享给你（需档案所有者在主本上把你加入分享名单）', 403, 403);
                }
            }
            const refs = machine.parental && Array.isArray(machine.parental.shared)
                ? machine.parental.shared.slice() : [];
            if (refs.some((r) => r.machineId === fromMachineId && r.childId === fromChildId)) {
                return jsonFail(res, '已经引用过该档案');
            }
            if (refs.length >= parentalShare.MAX_SHARED_REFS) {
                return jsonFail(res, `最多引用 ${parentalShare.MAX_SHARED_REFS} 个档案`);
            }
            refs.push({
                refId: `${fromMachineId}:${fromChildId}`,
                owner: (source.parents && source.parents[0]) || viewer,
                machineId: fromMachineId,
                childId: fromChildId,
                createdAt: nowMs(),
            });
            if (!machine.parental) machine.parental = { mode: 'off', children: [], shared: [] };
            machine.parental.shared = parentalShare.normalizeSharedRefs(refs);
            machines[id] = normalizeMachine(id, machine);
            saveMachines(machines);
            const view = parentalShare.buildShareView(machines[id], machines, viewer);
            console.log(`[share] ${viewer} 在 ${id} 引用 ${fromMachineId}/${fromChildId}`);
            return jsonOk(res, { deviceId: id, view }, '已引用，主本改一次本台自动同步');
        } catch (error) {
            console.error('[share] 添加引用失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 取消一条引用：只删本台 shared[] 里的坐标，绝不触碰主本档案。 */
    app.delete('/api/admin/parental/shared', requireParentWriter, (req, res) => {
        try {
            const body = req.body || {};
            const id = safeDeviceId(body.deviceId);
            const refId = String(body.refId || '').trim();
            if (!id || !refId) return jsonFail(res, 'deviceId / refId 不能为空');
            const machines = readMachines();
            const machine = machines[id];
            if (!machine) return jsonFail(res, '设备不存在', 404, 404);
            if (!canManageTv(req, machine)) return jsonFail(res, '只能管理绑定到自己名下的电视', 403, 403);
            const refs = machine.parental && Array.isArray(machine.parental.shared) ? machine.parental.shared : [];
            const next = refs.filter((r) => r.refId !== refId);
            if (next.length === refs.length) return jsonFail(res, '引用不存在', 404, 404);
            machine.parental.shared = next;
            machines[id] = normalizeMachine(id, machine);
            saveMachines(machines);
            const view = parentalShare.buildShareView(machines[id], machines, req.adminUser.name);
            console.log(`[share] ${req.adminUser.name} 在 ${id} 取消引用 ${refId}`);
            return jsonOk(res, { deviceId: id, view }, '已取消引用（不影响主本档案）');
        } catch (error) {
            console.error('[share] 取消引用失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 读取某台电视的完整共享视图（主本 / 已引用含 broken / 可引用候选）。 */
    app.get('/api/admin/parental/shared-view', requireParentOperator, (req, res) => {
        try {
            const id = safeDeviceId(req.query.deviceId);
            if (!id) return jsonFail(res, 'deviceId 无效');
            const machines = readMachines();
            const machine = machines[id];
            if (!machine) return jsonFail(res, '设备不存在', 404, 404);
            if (!canManageTv(req, machine)) return jsonFail(res, '只能管理绑定到自己名下的电视', 403, 403);
            const view = parentalShare.buildShareView(machine, machines, req.adminUser.name);
            return jsonOk(res, { deviceId: id, machineName: machine.name, ...view });
        } catch (error) {
            console.error('[share] 读取共享视图失败:', error);
            return jsonFail(res, error.message);
        }
    });

    // ------------------------------------------------------------ 答题解锁题库

    /** 读取某台电视 / 某个儿童档案的题库（家长视图编辑前拉取）。 */
    app.get('/api/admin/parental/quiz', requireParentOperator, (req, res) => {
        try {
            const id = safeDeviceId(req.query.deviceId);
            const childId = String(req.query.childId || '').trim();
            if (!id) return jsonFail(res, 'deviceId 无效');
            if (!childId) return jsonFail(res, 'childId 无效');
            const machine = readMachines()[id];
            if (!machine) return jsonFail(res, '设备不存在', 404, 404);
            if (machineKind(machine) !== 'tv') return jsonFail(res, '只有电视设备支持答题解锁');
            if (!canEditMachineQuizzes(req, machine)) return jsonFail(res, '家长只能编辑已绑定到自己名下的设备', 403, 403);
            // D-02：题库按家庭 childId 分库（S5 / CR-01），直接读家庭题库实体，
            // 不再有「引用重定向 / 只读」三态（CR-01 取消跨电视档案引用）。
            familyStore.load();
            const bank = familyStore.data.quizzes[childId] || { questions: [], updatedAt: 0 };
            return jsonOk(res, {
                deviceId: id, childId,
                sourceDeviceId: id,
                sourceChildId: childId,
                readOnly: false,
                updatedAt: bank.updatedAt || 0,
                revision: bank.revision || 0,
                questions: Array.isArray(bank.questions) ? bank.questions : [],
            });
        } catch (error) {
            console.error('[quiz] 读取失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 整库替换保存（先读后改再全量回传；空数组 = 清空该档案题库）。 */
    app.put('/api/admin/parental/quiz', requireParentWriter, (req, res) => {
        try {
            const body = req.body || {};
            const id = safeDeviceId(body.deviceId);
            const childId = String(body.childId || '').trim();
            if (!id) return jsonFail(res, 'deviceId 无效');
            if (!childId) return jsonFail(res, 'childId 无效');
            const machine = readMachines()[id];
            if (!machine) return jsonFail(res, '设备不存在', 404, 404);
            if (machineKind(machine) !== 'tv') return jsonFail(res, '只有电视设备支持答题解锁');
            if (!canEditMachineQuizzes(req, machine)) return jsonFail(res, '家长只能编辑已绑定到自己名下的设备', 403, 403);
            // D-02：题库按家庭 childId 分库；childId 必须是已存在的家庭主档案。
            familyStore.load();
            if (!familyStore.data.children[childId]) {
                return jsonFail(res, '儿童档案不存在', 404, 404);
            }
            const questions = normalizeQuizQuestions(body.questions);
            // D-01：题库实体版本守卫。
            if (guardRevision(res, body.baseRevision, familyStore.data.quizzes[childId], '该题库')) return;
            familyStore.setQuiz(childId, questions, req.adminUser.name);
            const saved = familyStore.data.quizzes[childId];
            console.log(`[quiz] 保存 ${id}/${childId}: ${questions.length} 题 (family)`);
            // 题库变更后立即把 config 推给所有分配了该档案的电视，
            // 让电视端无需等下一次重启 / 锁屏才重新拉题库。
            pushToAssignedTvs(childId, 'family-quiz');
            return jsonOk(res, { deviceId: id, childId, updatedAt: saved.updatedAt, revision: saved.revision || 0, questions }, '题库已保存');
        } catch (error) {
            console.error('[quiz] 保存失败:', error);
            return jsonFail(res, error.message);
        }
    });

    // ------------------------------------------------------------ 家庭级档案（D-02 全局儿童主档案 + CR-01 题库分享）
    // 家庭级档案接口（D-02 全局儿童主档案 + CR-01 题库分享）。

    /**
     * D-01 并发写入保护：请求带 `baseRevision` 且与当前实体版本不一致时，
     * 不落盘并返回 409（同时回带服务端当前实体，供客户端展示差异 / 覆盖）。
     * 返回 true 表示已响应、调用方应直接 return；不带 baseRevision 维持旧行为。
     */
    function guardRevision(res, baseRevision, current, label) {
        if (baseRevision === undefined || baseRevision === null || baseRevision === '') return false;
        const want = Number(baseRevision);
        const cur = current && Number.isFinite(Number(current.revision)) ? Number(current.revision) : 0;
        if (Number.isFinite(want) && want === cur) return false;
        jsonFail(res, `${label}已被其他设备修改，请刷新后再试`, 409, 409, { current: current || null });
        return true;
    }

    /** 把某儿童档案的变更推送到所有分配了该档案的电视（家庭内改一次、各电视同步）。 */
    function pushToAssignedTvs(childId, reason) {
        try {
            const machines = readMachines();
            const assignments = familyStore.data.assignments;
            for (const m of Object.values(machines)) {
                if ((m.kind || '') !== 'tv') continue;
                const ass = assignments[m.id];
                if (ass && Array.isArray(ass.childIds) && ass.childIds.includes(childId)) {
                    pushConfigToMachine(m, { reason });
                }
            }
        } catch (error) {
            console.warn('[family] 推送失败:', error.message);
        }
    }

    /** 列出全部家庭儿童主档案（全局），并附每台电视的分配情况。 */
    app.get('/api/admin/parental/children', requireParentOperator, (req, res) => {
        try {
            familyStore.load();
            const machines = readMachines();
            const assignmentsByChild = {};
            for (const [deviceId, a] of Object.entries(familyStore.data.assignments)) {
                for (const cid of (a.childIds || [])) {
                    (assignmentsByChild[cid] = assignmentsByChild[cid] || []).push(deviceId);
                }
            }
            const tvNames = {};
            for (const m of Object.values(machines)) {
                if ((m.kind || '') === 'tv') tvNames[m.id] = m.name || m.id;
            }
            const children = Object.values(familyStore.data.children).map((fc) => ({
                id: fc.childId,
                name: fc.name,
                age: fc.age,
                avatarId: fc.avatarId,
                profileMode: fc.profileMode,
                dailyLimitMin: fc.dailyLimitMin,
                sessionLimitMin: fc.sessionLimitMin,
                bedtimeStart: fc.bedtimeStart,
                bedtimeEnd: fc.bedtimeEnd,
                blacklist: fc.blacklist,
                whitelist: fc.whitelist,
                locked: fc.locked === true,
                revision: fc.revision || 0,
                updatedBy: fc.updatedBy || '',
                updatedAt: fc.updatedAt || 0,
                sharedTo: (familyStore.data.quizzes[fc.childId] && familyStore.data.quizzes[fc.childId].sharedTo) || [],
                // D-01：题库实体版本号（与档案版本分开），供题库分享保存携带 baseRevision。
                quizRevision: (familyStore.data.quizzes[fc.childId] && familyStore.data.quizzes[fc.childId].revision) || 0,
                assignedTo: (assignmentsByChild[fc.childId] || []).map((id) => ({ id, name: tvNames[id] || id })),
            }));
            return jsonOk(res, { children });
        } catch (error) {
            console.error('[family] 列出儿童失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 新增 / 更新一个全局儿童主档案（按 childId 全局唯一）。 */
    app.post('/api/admin/parental/child', requireParentWriter, (req, res) => {
        try {
            const body = req.body || {};
            const child = {
                childId: String(body.id || body.childId || '').trim(),
                name: String(body.name || '').trim(),
                age: Number(body.age) || 0,
                avatarId: String(body.avatarId || body.avatar || '').trim(),
                profileMode: body.profileMode === 'strict' ? 'strict' : 'mild',
                dailyLimitMin: Number(body.dailyLimitMin) || 0,
                sessionLimitMin: Number(body.sessionLimitMin) || 0,
                bedtimeStart: String(body.bedtimeStart || '').trim(),
                bedtimeEnd: String(body.bedtimeEnd || '').trim(),
                blacklist: Array.isArray(body.blacklist) ? body.blacklist.map(String) : [],
                whitelist: Array.isArray(body.whitelist) ? body.whitelist.map(String) : [],
                locked: body.locked === true,
            };
            if (!child.childId) return jsonFail(res, 'childId 不能为空');
            if (!child.name) return jsonFail(res, '姓名不能为空');
            // D-01：更新已有档案时校验版本号，避免多端并发静默覆盖。
            familyStore.load();
            if (guardRevision(res, body.baseRevision, familyStore.data.children[child.childId], '该儿童档案')) return;
            const saved = familyStore.upsertChild(child, req.adminUser.name);
            pushToAssignedTvs(saved.childId, 'family-child');
            return jsonOk(res, { child: saved }, '已保存');
        } catch (error) {
            console.error('[family] 保存儿童失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 删除一个全局儿童主档案（级联清空各电视分配）。 */
    app.delete('/api/admin/parental/child', requireParentWriter, (req, res) => {
        try {
            const childId = String((req.body && req.body.childId) || req.query.childId || '').trim();
            if (!childId) return jsonFail(res, 'childId 不能为空');
            const ok = familyStore.removeChild(childId, req.adminUser.name);
            if (!ok) return jsonFail(res, '档案不存在', 404, 404);
            return jsonOk(res, { childId }, '已删除');
        } catch (error) {
            console.error('[family] 删除儿童失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 读取某台电视的分配（启用了哪些家庭儿童档案）。 */
    app.get('/api/admin/parental/assignment', requireParentOperator, (req, res) => {
        try {
            const id = safeDeviceId(req.query.deviceId);
            if (!id) return jsonFail(res, 'deviceId 无效');
            const a = familyStore.data.assignments[id];
            return jsonOk(res, { deviceId: id, childIds: a ? a.childIds.slice() : [], revision: a ? (a.revision || 0) : 0 });
        } catch (error) {
            console.error('[family] 读取分配失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 设置某台电视的分配（启用了哪些家庭儿童档案）。 */
    app.put('/api/admin/parental/assignment', requireParentWriter, (req, res) => {
        try {
            const body = req.body || {};
            const id = safeDeviceId(body.deviceId);
            if (!id) return jsonFail(res, 'deviceId 无效');
            const machine = readMachines()[id];
            if (!machine) return jsonFail(res, '设备不存在', 404, 404);
            if ((machine.kind || '') !== 'tv') return jsonFail(res, '只有电视设备支持分配');
            if (!canManageTv(req, machine)) return jsonFail(res, '只能管理绑定到自己名下的电视', 403, 403);
            const childIds = Array.isArray(body.childIds) ? body.childIds.map(String).filter(Boolean) : [];
            for (const cid of childIds) {
                if (!familyStore.data.children[cid]) return jsonFail(res, `儿童档案不存在：${cid}`, 404, 404);
            }
            // D-01：分配实体版本守卫。
            if (guardRevision(res, body.baseRevision, familyStore.data.assignments[id], '该电视的档案分配')) return;
            familyStore.setAssignment(id, childIds, req.adminUser.name);
            pushConfigToMachine(machine, { reason: 'family-assign' });
            return jsonOk(res, { deviceId: id, childIds: familyStore.data.assignments[id].childIds.slice(), revision: familyStore.data.assignments[id].revision || 0 }, '分配已保存');
        } catch (error) {
            console.error('[family] 保存分配失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 读取某台电视的本台设置（儿童模式开关 / 解锁方式 / PIN / 已应用档案，CR-02 U1）。 */
    app.get('/api/admin/parental/device-local', requireParentOperator, (req, res) => {
        try {
            const id = safeDeviceId(req.query.deviceId);
            if (!id) return jsonFail(res, 'deviceId 无效');
            familyStore.load();
            const dl = familyStore.data.deviceLocal[id] || { deviceId: id, mode: 'off', unlockMode: 'remote', pin: '', activeChildIds: [], revision: 0 };
            return jsonOk(res, {
                deviceId: id,
                mode: dl.mode === 'on' ? 'on' : 'off',
                unlockMode: dl.unlockMode || 'remote',
                pin: dl.pin || '',
                activeChildIds: Array.isArray(dl.activeChildIds) ? dl.activeChildIds.slice() : [],
                revision: dl.revision || 0,
                updatedBy: dl.updatedBy || '',
                updatedAt: dl.updatedAt || 0,
            });
        } catch (error) {
            console.error('[family] 读取本台设置失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 写入某台电视的本台设置（CR-02：解锁方式 / PIN / 儿童模式开关，按 deviceId 独立保存）。 */
    app.put('/api/admin/parental/device-local', requireParentWriter, (req, res) => {
        try {
            const body = req.body || {};
            const id = safeDeviceId(body.deviceId);
            if (!id) return jsonFail(res, 'deviceId 无效');
            const machine = readMachines()[id];
            if (!machine) return jsonFail(res, '设备不存在', 404, 404);
            if ((machine.kind || '') !== 'tv') return jsonFail(res, '只有电视设备支持本台设置');
            if (!canManageTv(req, machine)) return jsonFail(res, '只能管理绑定到自己名下的电视', 403, 403);
            familyStore.load();
            if (guardRevision(res, body.baseRevision, familyStore.data.deviceLocal[id], '该电视的本台设置')) return;
            const patch = {};
            if (body.mode === 'on' || body.mode === 'off') patch.mode = body.mode;
            if (body.unlockMode !== undefined) patch.unlockMode = body.unlockMode;
            if (body.pin !== undefined) patch.pin = String(body.pin || '');
            if (Array.isArray(body.activeChildIds)) patch.activeChildIds = body.activeChildIds.map(String).filter(Boolean);
            const saved = familyStore.setDeviceLocal(id, patch, req.adminUser.name);
            pushConfigToMachine(machine, { reason: 'device-local' });
            return jsonOk(res, {
                deviceId: id,
                mode: saved.mode === 'on' ? 'on' : 'off',
                unlockMode: saved.unlockMode || 'remote',
                pin: saved.pin || '',
                activeChildIds: Array.isArray(saved.activeChildIds) ? saved.activeChildIds.slice() : [],
                revision: saved.revision || 0,
                updatedBy: saved.updatedBy || '',
                updatedAt: saved.updatedAt || 0,
            }, '本台设置已保存');
        } catch (error) {
            console.error('[family] 保存本台设置失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 设置某儿童题库的跨家长分享白名单（CR-01：sharedTo 挂 Quiz 实体）。 */
    app.put('/api/admin/parental/quiz/share', requireParentWriter, (req, res) => {
        try {
            const body = req.body || {};
            const childId = String(body.childId || '').trim();
            if (!childId) return jsonFail(res, 'childId 无效');
            if (!familyStore.data.children[childId]) return jsonFail(res, '儿童档案不存在', 404, 404);
            const sharedTo = Array.isArray(body.sharedTo) ? body.sharedTo.map(String).filter(Boolean) : [];
            // D-01：题库实体版本守卫（授权写只改 sharedTo，不触碰家庭档案）。
            familyStore.load();
            if (guardRevision(res, body.baseRevision, familyStore.data.quizzes[childId], '该题库分享设置')) return;
            familyStore.setQuizSharedTo(childId, sharedTo, req.adminUser.name);
            pushToAssignedTvs(childId, 'family-quiz-share');
            return jsonOk(res, { childId, sharedTo: familyStore.data.quizzes[childId].sharedTo, revision: familyStore.data.quizzes[childId].revision || 0 }, '分享范围已保存');
        } catch (error) {
            console.error('[family] 设置题库分享失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 从他人分享的题库复制一份到自己的儿童档案（CR-01 Q1 复制副本）。 */
    app.post('/api/admin/parental/quiz/import', requireParentWriter, (req, res) => {
        try {
            const body = req.body || {};
            const targetChildId = String(body.targetChildId || '').trim();
            const sourceChildId = String(body.sourceChildId || '').trim();
            const sourceAccount = String(body.sourceAccount || req.adminUser.name).trim();
            if (!targetChildId || !sourceChildId) return jsonFail(res, 'targetChildId / sourceChildId 不能为空');
            if (!familyStore.data.children[targetChildId]) return jsonFail(res, '目标儿童档案不存在', 404, 404);
            const src = familyStore.data.quizzes[sourceChildId];
            if (!src) return jsonFail(res, '来源题库不存在', 404, 404);
            const viewer = req.adminUser.name;
            const allowed = (src.sharedTo || []).includes(viewer) || src.sourceAccount === viewer;
            if (!allowed) return jsonFail(res, '该题库未分享给你', 403, 403);
            const copy = familyStore.importQuizCopy(targetChildId, src, sourceAccount, req.adminUser.name);
            pushToAssignedTvs(targetChildId, 'family-quiz-import');
            return jsonOk(res, { targetChildId, isCopy: copy.isCopy, questionCount: copy.questions.length }, '已复制题库副本');
        } catch (error) {
            console.error('[family] 导入题库副本失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 列出分享给我的题库（CR-01 Q3：仅显示哪些家长号分享给了我，不含任何使用统计）。 */
    app.get('/api/admin/parental/quiz/shared-to-me', requireParentOperator, (req, res) => {
        try {
            familyStore.load();
            const viewer = req.adminUser.name;
            const list = [];
            for (const [childId, q] of Object.entries(familyStore.data.quizzes || {})) {
                if (!q || !Array.isArray(q.sharedTo) || !q.sharedTo.includes(viewer)) continue;
                if (q.sourceAccount === viewer) continue; // 自己的题库不算「分享给我」
                const ownerChild = familyStore.data.children[childId];
                list.push({
                    sourceAccount: q.sourceAccount || '',
                    sourceChildId: childId,
                    childName: ownerChild ? ownerChild.name : childId,
                    questionCount: Array.isArray(q.questions) ? q.questions.length : 0,
                });
            }
            return jsonOk(res, { quizzes: list });
        } catch (error) {
            console.error('[family] 列出分享题库失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 题干 / 选项配图上传：base64 落盘，题目里只存 URL。 */
    app.post('/api/admin/parental/quiz/image', requireParentWriter, (req, res) => {
        try {
            const body = req.body || {};
            const id = safeDeviceId(body.deviceId);
            const childId = String(body.childId || '').trim();
            if (!id) return jsonFail(res, 'deviceId 无效');
            if (!childId) return jsonFail(res, 'childId 无效');
            const machine = readMachines()[id];
            if (!machine) return jsonFail(res, '设备不存在', 404, 404);
            if (machineKind(machine) !== 'tv') return jsonFail(res, '只有电视设备支持答题解锁');
            if (!canEditMachineQuizzes(req, machine)) return jsonFail(res, '家长只能编辑已绑定到自己名下的设备', 403, 403);
            const mimeToExt = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
            let data = typeof body.data === 'string' ? body.data : '';
            let mime = typeof body.mime === 'string' ? body.mime.toLowerCase() : '';
            const dataUrl = data.match(/^data:(image\/[a-z+]+);base64,([\s\S]*)$/i);
            if (dataUrl) {
                mime = dataUrl[1].toLowerCase();
                data = dataUrl[2];
            }
            const ext = mimeToExt[mime];
            if (!ext) return jsonFail(res, '仅支持 PNG / JPEG / WebP / GIF 图片');
            if (!data) return jsonFail(res, '图片内容为空');
            const buffer = Buffer.from(data, 'base64');
            if (!buffer.length) return jsonFail(res, '图片内容为空');
            if (buffer.length > MAX_QUIZ_IMAGE_BYTES) {
                return jsonFail(res, `图片不能超过 ${MAX_QUIZ_IMAGE_BYTES / 1024 / 1024}MB`);
            }
            fs.mkdirSync(quizImageDir, { recursive: true });
            const name = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
            fs.writeFileSync(path.join(quizImageDir, name), buffer);
            return jsonOk(res, { url: `/api/parental/quiz-image/${name}` }, '图片已上传');
        } catch (error) {
            console.error('[quiz] 图片上传失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 儿童档案头像上传：base64 → magic bytes 校验 → sha256 去重 → 同步转发 app_server。
     *  同一个 sha256 第二次上传会直接返回已有的 URL（不重复转发）。
     *  必须走 mirrorAndWait（同步等待公网 URL 回来再存索引），这样客户端拿到的一定是可直连地址。 */
    app.post('/api/admin/parental/avatar', requireParentWriter, async (req, res) => {
        try {
            const body = req.body || {};
            const id = safeDeviceId(body.deviceId);
            if (!id) return jsonFail(res, 'deviceId 无效');
            const machine = readMachines()[id];
            if (!machine) return jsonFail(res, '设备不存在', 404, 404);
            if (machineKind(machine) !== 'tv') return jsonFail(res, '只有电视设备支持儿童档案');
            if (req.adminUser.role === 'parent' && !machine.parents.includes(req.adminUser.name)) {
                return jsonFail(res, '只能给你管理的电视上传头像', 403, 403);
            }
            let data = typeof body.data === 'string' ? body.data : '';
            const dataUrl = data.match(/^data:(image\/[a-z+]+);base64,([\s\S]*)$/i);
            if (dataUrl) data = dataUrl[2];
            if (!data) return jsonFail(res, '图片内容为空');
            const buffer = Buffer.from(data, 'base64');
            if (!buffer.length) return jsonFail(res, '图片内容为空');
            if (buffer.length > MAX_AVATAR_IMAGE_BYTES) {
                return jsonFail(res, `图片不能超过 ${MAX_AVATAR_IMAGE_BYTES / 1024 / 1024}MB`);
            }
            const mime = detectImageMime(buffer);
            if (!mime) return jsonFail(res, '仅支持 PNG / JPEG / WebP / GIF 图片（magic bytes 校验未通过）');

            const sha = crypto.createHash('sha256').update(buffer).digest('hex');
            const store = readAvatarStore();
            const existing = (store[id] || []).find((item) => item.sha256 === sha);
            if (existing) {
                return jsonOk(res, { url: existing.url, sha256: sha, id: existing.id, reused: true }, '头像已存在');
            }

            fs.mkdirSync(avatarImageDir, { recursive: true });
            const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
            const ext = extMap[mime] || 'png';
            const localName = `${sha.slice(0, 16)}.${ext}`;
            const localPath = path.join(avatarImageDir, localName);
            if (!fs.existsSync(localPath)) fs.writeFileSync(localPath, buffer);

            if (!forward || typeof forward.mirrorAndWait !== 'function') {
                return jsonFail(res, '上传镜像转发未配置（请先配置 datas/forward_config.json 的 baseUrl 和 serviceToken）');
            }
            const mirrorResult = await forward.mirrorAndWait(localPath, `parental-avatars/${id}/${localName}`, { 'x-pinned': 'true' });
            // app_server mirror 返回的是 /download 路由（需要 Service Token），
            // 我们要 /avatar 公开路由（无令牌、返回 image/*、长缓存）。两者只差路径段，直接替换。
            let downloadUrl = mirrorResult.downloadUrl;
            if (downloadUrl && downloadUrl.endsWith('/download')) {
                downloadUrl = downloadUrl.slice(0, -'/download'.length) + '/avatar';
            }
            if (!downloadUrl || !AVATAR_URL_RE.test(downloadUrl)) {
                return jsonFail(res, '镜像转发成功但未返回有效的下载地址');
            }

            const avatarId = mirrorResult.id || `local_${sha.slice(0, 12)}`;
            const record = {
                id: avatarId,
                url: downloadUrl,
                sha256: sha,
                mime,
                size: buffer.length,
                uploadedBy: req.adminUser.name,
                createdAt: new Date().toISOString(),
                childIds: [],
            };
            if (!store[id]) store[id] = [];
            store[id].push(record);
            saveAvatarStore(store);
            console.log(`[avatar] ${req.adminUser.name} 上传头像 ${avatarId} → ${downloadUrl}`);
            return jsonOk(res, { url: downloadUrl, sha256: sha, id: avatarId, mime: mime }, '头像已上传');
        } catch (error) {
            console.error('[avatar] 上传失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 列出可用头像素材：按家庭维度合并（所有该家长能管的 tv 的头像，按 sha256 去重）。 */
    app.get('/api/admin/parental/avatars', requireParentOperator, (req, res) => {
        try {
            const avatars = listAvatarsForParent(req.adminUser.name);
            return jsonOk(res, { avatars });
        } catch (error) {
            console.error('[avatar] 列表失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 从索引移除头像素材（app_server 那边的物理文件不动，避免其他电视/档案还在引用）。 */
    app.delete('/api/admin/parental/avatar/:avatarId', requireParentWriter, (req, res) => {
        try {
            const avatarId = String(req.params.avatarId || '').trim();
            if (!avatarId) return jsonFail(res, 'avatarId 无效');
            const store = readAvatarStore();
            let removed = 0;
            const machines = readMachines();
            const parentName = req.adminUser.name;
            for (const [deviceId, list] of Object.entries(store)) {
                const machine = machines[deviceId];
                if (!machine) continue;
                if (req.adminUser.role === 'parent') {
                    const isOwner = machine.owner === parentName;
                    const isParent = Array.isArray(machine.parents) && machine.parents.includes(parentName);
                    if (!isOwner && !isParent) continue;
                }
                const before = list.length;
                store[deviceId] = list.filter((item) => item.id !== avatarId);
                removed += before - store[deviceId].length;
            }
            saveAvatarStore(store);
            return jsonOk(res, { removed }, removed > 0 ? '头像已移除' : '头像未找到');
        } catch (error) {
            console.error('[avatar] 删除失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 设备类型卡片图标上传：与头像共用镜像转发链路，但只返回相对路径。
     *  配置里存 /api/files/<id>/avatar，客户端按当前 serverBaseUrl 拼接，
     *  yuntu IP 变化只需改 forward_config.json，旧图标不会失效。 */
    app.post('/api/admin/device-type/icon', requireAdmin, async (req, res) => {
        try {
            const body = req.body || {};
            let data = typeof body.data === 'string' ? body.data : '';
            const dataUrl = data.match(/^data:(image\/[a-z+]+);base64,([\s\S]*)$/i);
            if (dataUrl) data = dataUrl[2];
            if (!data) return jsonFail(res, '图片内容为空');
            const buffer = Buffer.from(data, 'base64');
            if (!buffer.length) return jsonFail(res, '图片内容为空');
            if (buffer.length > MAX_CARD_ICON_BYTES) {
                return jsonFail(res, `图片不能超过 ${MAX_CARD_ICON_BYTES / 1024 / 1024}MB`);
            }
            const mime = detectImageMime(buffer);
            if (!mime) return jsonFail(res, '仅支持 PNG / JPEG / WebP / GIF 图片（magic bytes 校验未通过）');

            const sha = crypto.createHash('sha256').update(buffer).digest('hex');
            const store = readCardIconStore();
            if (store[sha]) {
                const old = store[sha];
                return jsonOk(res, {
                    url: old.url, sha256: sha, id: old.id, mime: old.mime, reused: true,
                }, '图标已存在');
            }
            if (!forward || typeof forward.mirrorAndWait !== 'function') {
                return jsonFail(res, '上传镜像转发未配置（请检查 datas/forward_config.json）');
            }
            const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
            const localName = `${sha.slice(0, 16)}.${extMap[mime] || 'png'}`;
            fs.mkdirSync(cardIconDir, { recursive: true });
            const localPath = path.join(cardIconDir, localName);
            if (!fs.existsSync(localPath)) fs.writeFileSync(localPath, buffer);
            const mirrorResult = await forward.mirrorAndWait(localPath, `device-type-icons/${localName}`, { 'x-pinned': 'true' });

            let url = '';
            try {
                let pathname = new URL(mirrorResult.downloadUrl).pathname;
                if (pathname.endsWith('/download')) {
                    pathname = pathname.slice(0, -'/download'.length) + '/avatar';
                }
                if (CARD_ICON_URL_RE.test(pathname)) url = pathname;
            } catch (_) { /* 返回值不合法时下面统一报错 */ }
            if (!url) return jsonFail(res, '镜像转发成功但未返回有效的资源路径');

            const record = {
                id: mirrorResult.id || '',
                url,
                mime,
                size: buffer.length,
                createdAt: new Date().toISOString(),
            };
            store[sha] = record;
            writeJson(cardIconFile, store);
            console.log(`[card-icon] 上传图标 ${sha.slice(0, 12)} → ${url}`);
            return jsonOk(res, {
                url, sha256: sha, id: record.id, mime,
            }, '图标已上传');
        } catch (error) {
            console.error('[card-icon] 上传失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 公共资源代理：客户端只存 /api/files/:id/avatar；这里按当前 forward 配置
     *  解析到 yuntu。IP / 端口变化只改 forward_config.json，历史图标路径不变。 */
    app.get('/api/files/:id/avatar', (req, res) => {
        const id = String(req.params.id || '').trim();
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return res.status(400).end();
        let base = '';
        try {
            base = String((forward && typeof forward.status === 'function' ? forward.status().baseUrl : '') || '')
                .replace(/\/+$/, '');
        } catch (_) { /* forward 未注入 */ }
        if (!base) return res.status(503).end();
        let target;
        try {
            target = new URL(`${base}/api/files/${encodeURIComponent(id)}/avatar`);
        } catch (_) {
            return res.status(502).end();
        }
        const client = target.protocol === 'https:' ? https : http;
        const upstream = client.get(target, (upstreamRes) => {
            const status = upstreamRes.statusCode || 502;
            if (status >= 300 && status < 400 && upstreamRes.headers.location) {
                upstreamRes.resume();
                return res.redirect(302, upstreamRes.headers.location);
            }
            res.status(status);
            for (const key of ['content-type', 'content-length', 'cache-control', 'etag', 'last-modified']) {
                if (upstreamRes.headers[key]) res.setHeader(key, upstreamRes.headers[key]);
            }
            upstreamRes.pipe(res);
        });
        upstream.on('error', (error) => {
            console.error('[card-icon] 代理失败:', error.message);
            if (!res.headersSent) res.status(502).end();
            else res.end();
        });
    });

    /**
     * 电视端拉取题库：不走管理会话，用登录后的 `username` cookie 鉴权
     * （电视用设备账号登录，与 commAccount / owner / 绑定家长比对）。
     */
    app.get('/api/parental/quiz', (req, res) => {
        try {
            const id = safeDeviceId(req.query.deviceId);
            if (!id) return jsonFail(res, 'deviceId 无效');
            const username = String((req.cookies && req.cookies.username) || '').trim();
            // 用业务码 100000（而不是 HTTP 401）才能被电视端 fetchUrl 识别并自动重登。
            if (!username) return jsonFail(res, '未登录', definds.code.UNLOGIN);
            const machine = readMachines()[id];
            if (!machine) return jsonFail(res, '设备未注册', 404, 404);
            if (username !== ADMIN_USERNAME) {
                const accounts = [machine.owner, machine.commAccount, ...(machine.parents || [])].filter(Boolean);
                if (accounts.length > 0 && !accounts.includes(username)) {
                    return jsonFail(res, '无权读取该设备题库', 403, 403);
                }
                if (!listUsers().some((user) => user.name === username)) {
                    return jsonFail(res, '账号不存在', definds.code.UNLOGIN);
                }
            }
            // D-02：电视按本台分配的家庭 childId 取各自家庭题库（S5 / CR-01）。
            // 题库缺失也返回空 bank，电视端据此把答题解锁降级为远程确认（U2）。
            familyStore.load();
            const assignment = familyStore.data.assignments[id];
            const childIds = assignment ? assignment.childIds.slice() : [];
            const banks = childIds.map((cid) => {
                const q = familyStore.data.quizzes[cid] || { questions: [], updatedAt: 0 };
                return { childId: cid, updatedAt: q.updatedAt || 0, questions: Array.isArray(q.questions) ? q.questions : [] };
            });
            return jsonOk(res, { deviceId: id, banks });
        } catch (error) {
            console.error('[quiz] 电视拉取失败:', error);
            return jsonFail(res, error.message);
        }
    });

    /** 题库配图静态读取（随机文件名不可枚举，家庭场景不做额外鉴权）。 */
    app.get('/api/parental/quiz-image/:name', (req, res) => {
        const name = String(req.params.name || '');
        if (!QUIZ_IMAGE_FILE_RE.test(name)) return res.status(404).end();
        const file = path.join(quizImageDir, name);
        if (!fs.existsSync(file)) return res.status(404).end();
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        return res.sendFile(file);
    });

    // 家长自助绑定/解绑：只能增删自己；一台电视可同时属于多个家长。
    app.post('/api/admin/parental/bind', requireParentOperator, (req, res) => {
        try {
            const user = req.adminUser;
            const id = safeDeviceId(req.body ? req.body.deviceId : '');
            const bind = req.body ? req.body.bind !== false : true;
            if (!id) return jsonFail(res, '设备 ID 无效');
            const machines = readMachines();
            const machine = machines[id];
            if (!machine) return jsonFail(res, '设备不存在');
            if (machineKind(machine) !== 'tv') {
                return jsonFail(res, '只有电视设备支持绑定家长');
            }
            if (user.role === 'parent') {
                machine.parents = bind
                    ? Array.from(new Set(machine.parents.concat(user.name)))
                    : machine.parents.filter((name) => name !== user.name);
            } else {
                // 管理员走完整 parents 分配（PUT），这里只做单账号增删。
                const next = bind
                    ? Array.from(new Set(machine.parents.concat(user.name)))
                    : machine.parents.filter((name) => name !== user.name);
                machine.parents = next;
            }
            machines[id] = normalizeMachine(id, machine);
            saveMachines(machines);
            pushConfigToMachine(machines[id], { reason: 'parent-bind' });
            return jsonOk(res, { machine: machines[id] });
        } catch (error) {
            console.error('[admin] 家长绑定设备失败:', error);
            return jsonFail(res, error.message);
        }
    });

    app.delete('/api/admin/machines/:id', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        if (!id) return jsonFail(res, '设备 ID 无效');
        const machines = readMachines();
        if (!machines[id]) return jsonFail(res, '设备不存在');
        delete machines[id];
        saveMachines(machines);
        return jsonOk(res, null, '设备已删除');
    });

    /**
     * 远程更新：给设备打一个「立即升级」标记。
     * 设备下次心跳（或下次唤醒并联网）会带着它，即使本机关掉了「自动更新」也会装。
     * 只对 ESP 屏幕设备有意义（它们用 version 字符串比对固件版本）。
     */
    app.post('/api/admin/machines/:id/fw_push', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        if (!id) return jsonFail(res, '设备 ID 无效');
        const machines = readMachines();
        if (!machines[id]) return jsonFail(res, '设备不存在');
        const machine = machines[id];
        if (machine.platform !== 'esp32') return jsonFail(res, '只有 ESP 屏幕设备支持远程更新');
        // 手动点「远程更新」= 用户显式要求这台先升，直接清掉该轨道的租约，
        // 让它下一次心跳就能拿到版本并下载（不会被别的设备正在升级挡住）。
        if (machine.fwTarget) otaLease.delete(firmwareTarget(machine.fwTarget));
        machine.fwPushAt = Date.now();
        machines[id] = machine;
        saveMachines(machines);
        pushConfigToMachine(machines[id], { reason: 'fw-push' });
        return jsonOk(res, { fwPushAt: machine.fwPushAt }, '已下发远程更新标记');
    });

    /**
     * oled-7.75 清除安全模式：设备连续卡死 3 次会进安全模式（停自动 OTA、停自动播放），
     * 后台点一下即通过心跳下发 safeOff=1，设备立刻回到正常模式并恢复自动更新。
     * 用途：设备崩进安全模式后，从这里推一版稳定固件把它救回来，不必跑到设备跟前。
     */
    app.post('/api/admin/machines/:id/safe_off', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        if (!id) return jsonFail(res, '设备 ID 无效');
        const machines = readMachines();
        if (!machines[id]) return jsonFail(res, '设备不存在');
        const machine = machines[id];
        if (machine.platform !== 'esp32') return jsonFail(res, '只有 ESP 屏幕设备支持');
        machine.safeOffAt = Date.now();
        machines[id] = machine;
        saveMachines(machines);
        pushConfigToMachine(machines[id], { reason: 'safe-off' });
        return jsonOk(res, { safeOffAt: machine.safeOffAt }, '已下发清除安全模式（设备下次心跳生效）');
    });

    app.put('/api/admin/layouts/:key', requireAdmin, (req, res) => {
        try {
            const key = String(req.params.key || '').trim();
            if (!key || key.length > 200) return jsonFail(res, '布局标识无效');
            const layouts = readLayouts();
            const layout = normalizeLayout({
                all: req.body ? req.body.all : [],
                byHome: req.body ? req.body.byHome : {},
                updatedAt: nowMs(),
                savedAt: nowMs(),
            });
            layouts[key] = layout;
            saveLayouts(layouts);
            pushConfigForLayout(key, { reason: 'layout', layoutChanged: true });
            return jsonOk(res, { key, layout });
        } catch (error) {
            console.error('[admin] 保存布局失败:', error);
            return jsonFail(res, error.message);
        }
    });

    app.delete('/api/admin/layouts/:key', requireAdmin, (req, res) => {
        const key = String(req.params.key || '').trim();
        if (!key || key.length > 200) return jsonFail(res, '布局标识无效');
        const layouts = readLayouts();
        // 不直接删除文件：写一个「更新的空布局」作为墓碑，
        // 否则 App 本地较新的顺序会在下次同步时把重置覆盖回去。
        const now = nowMs();
        layouts[key] = { all: [], byHome: {}, updatedAt: now, savedAt: now };
        saveLayouts(layouts);
        pushConfigForLayout(key, { reason: 'layout', layoutChanged: true });
        return jsonOk(res, null, '布局已重置');
    });

    // ------------------------------------------------------------ 设备 API

    /** 注册/上报共用：更新机器信息并返回生效配置。 */
    function upsertMachine(req, body) {
        const id = safeDeviceId(body.deviceId);
        if (!id) throw new Error('deviceId 无效');
        const machines = readMachines();
        const now = nowMs();
        let machine = machines[id];
        const isNew = !machine;
        if (!machine) {
            machine = normalizeMachine(id, {
                name: body.model || body.name || '未命名设备',
                firstSeen: now,
            });
            // 首次建档本身就发生在这次连接里，给「最后连接时间」一个初值，
            // 否则仅靠 HTTP 登录建档的老设备该字段会一直是 0。
            machine.lastConnectedAt = now;
        }
        if (typeof body.name === 'string' && body.name.trim() && (isNew || machine.name === '未命名设备')) {
            machine.name = body.name.trim().slice(0, 40);
        }
        if (typeof body.platform === 'string' && body.platform.trim()) {
            machine.platform = body.platform.trim().slice(0, 32);
        }
        if (typeof body.model === 'string' && body.model.trim()) {
            machine.model = body.model.trim().slice(0, 64);
        }
        // 主从角色与所属主机 MAC：设备设置页保存后随注册/心跳上报。
        if (body.role === 'master' || body.role === 'slave') machine.role = body.role;
        if (typeof body.masterMac === 'string') machine.masterMac = body.masterMac.trim().slice(0, 32);
        // 电池电压（mV）：从机休眠前上报，后台用于展示电量。
        if (Number.isFinite(Number(body.batteryMv)) && Number(body.batteryMv) > 0) {
            machine.batteryMv = Math.round(Number(body.batteryMv));
        }
        if (typeof body.appVersion === 'string' && body.appVersion.trim()) {
            machine.appVersion = body.appVersion.trim().slice(0, 32);
        }
        // OTA 轨道：设备自报 esp32s3 / esp32c6，后台按它下发对应版本号。
        if (typeof body.target === 'string' && /^esp32[a-z0-9]+$/i.test(body.target.trim())) {
            machine.fwTarget = body.target.trim().toLowerCase().slice(0, 16);
        }
        // 深睡从机自报的定时唤醒间隔（秒），用于后台显示「预计唤醒时间」。
        if (Number.isFinite(Number(body.sleepSec)) && Number(body.sleepSec) > 0) {
            machine.sleepSec = Math.round(Number(body.sleepSec));
        }
        // 远程配置：本机已应用到的配置版本 + 本机当前实际值（供后台对照编辑）。
        if (Number.isFinite(Number(body.cfgVer))) machine.cfgApplied = Math.round(Number(body.cfgVer));
        // oled-7.75 当前运行模式（0 正常 / 1 安全 / 2 救援）与连续自愈次数。
        if (Number.isFinite(Number(body.runMode))) machine.runMode = Math.round(Number(body.runMode));
        if (Number.isFinite(Number(body.hangCount))) machine.hangCount = Math.round(Number(body.hangCount));
        // oled-7.76 内存水位（每轮心跳刷新，后台据此看 heap/栈余量趋势）。
        if (body.mem && typeof body.mem === 'object') {
            const mem = normalizeMem(body.mem);
            if (mem) machine.mem = mem;
        }
        // oled-9.69 提问 VADNet 状态：分区缺失时上报 {ok:0,e:"no-model"}，后台红标。
        if (body.vad && typeof body.vad === 'object') {
            const vad = normalizeVad(body.vad);
            if (vad) machine.vad = vad;
        }
        // oled-7.77 升级租约：设备已经跑在发布版本上 → 立刻释放，下一台马上能开始，
        // 不用每台都等满 90 秒烧写窗口（多台设备排队升级时差很多）。
        try {
            const tk = machine.fwTarget ? firmwareTarget(machine.fwTarget) : '';
            const cur = tk ? otaLeaseHolder(tk) : null;
            const meta = tk ? readFirmwareMeta(tk) : null;
            if (cur && meta && cur.holder === machine.id && machine.appVersion === meta.version) {
                otaLease.delete(tk);
                console.log(`[ota] ${machine.id} 已在 v${meta.version}，租约释放`);
            }
        } catch (_) { /* 租约只是调度手段，出错不能影响心跳落库 */ }
        if (body.cfgNow && typeof body.cfgNow === 'object') machine.cfgNow = body.cfgNow;
        // 唤醒诊断：PIR 唤醒累计次数（RTC 内存），用来判断人体感应能否唤醒深睡。
        if (Number.isFinite(Number(body.pirWakes))) machine.pirWakes = Math.round(Number(body.pirWakes));
        if (typeof body.wake === 'string') machine.lastWake = body.wake.slice(0, 12);
        if (Number.isFinite(Number(body.pirLevel))) machine.pirLevel = Math.round(Number(body.pirLevel));
        if (body.slpErr && typeof body.slpErr === 'object') machine.slpErr = body.slpErr;
        if (Number.isFinite(Number(body.pirMode))) machine.pirMode = Math.round(Number(body.pirMode));
        // 唤醒原始诊断：复位原因 / 唤醒原因 / 两条唤醒通道的引脚掩码。
        if (body.diag && typeof body.diag === 'object') machine.diag = body.diag;
        // 433 串口累计字节数：排查「接收板到底有没有输出」用的只读计数。
        if (Number.isFinite(Number(body.rfBytes))) machine.rfBytes = Math.round(Number(body.rfBytes));
        // 播放诊断（oled-7.48）：定位 ESP「只播一小节/播得快/卡顿」，
        // rate/ch=I2S 实际配置，frames/dl/pcm/underrun=最近一次播放累计，eof=下载结束原因。
        if (body.playDiag && typeof body.playDiag === 'object') machine.playDiag = body.playDiag;
        // 设备当前实际音量（心跳上报 ampVolume，0=静音）：与后台配置值 espVolume 分开存。
        // 语音 vol_set 立刻改本机音量，这里让服务端看到真实值，供「现在音量多少」查询。
        if (body.volNow !== undefined && body.volNow !== null && body.volNow !== ''
            && Number.isFinite(Number(body.volNow))) {
            machine.espVolNow = Math.max(0, Math.min(100, Math.round(Number(body.volNow))));
        }
        // oled-8.14：设备本地改过音量（volLocal=1）就以设备为准，把配置值改成实际值，
        // 这样重启后下发的是 10 而不是后台旧值。要求设备回报的 volAt 与后台一致：
        // 不一致说明后台刚下发的新值设备还没应用，这时不能拿设备旧值反覆盖后台。
        if ((body.volLocal === 1 || body.volLocal === true) && machine.espVolNow !== null
            && machine.espVolNow !== undefined
            && Number(body.volAt) === Math.floor((Number(machine.espVolumeAt) || 0) / 1000)) {
            const nextVolume = normalizeEspVolume(machine.espVolNow);
            if (nextVolume !== normalizeEspVolume(machine.espVolume)) machine.espVolume = nextVolume;
        }
        // oled-7.75：上次死亡现场。固件只在开机后前 3 次心跳里带，同一 seq 会重复到 3 次，
        // 这里保留首次落库的 at（真正的开机时刻），避免被后两次覆盖成「晚 40 秒」。
        if (body.prev && typeof body.prev === 'object') {
            const p = body.prev;
            const seq = Math.max(0, Math.round(Number(p.seq) || 0));
            const sameSeq = machine.prevDeath && Number(machine.prevDeath.seq) === seq && seq > 0;
            const next = normalizePrevDeath({
                phase: p.phase,
                up: p.up,
                hang: p.hang,
                heapMin: p.heapMin,
                rst: p.rst,
                mode: p.mode,
                fw: p.fw,
                seq,
                // torn=1：固件是从 NVS 快照恢复的，说明上一轮断电（RTC 内存已丢）。
                kind: Number(p.torn) === 1 ? 'powerloss' : undefined,
                at: sameSeq ? machine.prevDeath.at : now,
            });
            if (next) machine.prevDeath = next;
        }
        // ESP 设备每次注册/心跳上报本机槽位→GPIO 映射；后台据此展示实际引脚，
        // 并提示「后台配了槽位但本机没启用」的情况。
        if (Array.isArray(body.espButtons)) {
            machine.espButtons = normalizeEspButtons(body.espButtons);
        }
        // 人体感应状态：固件在 0/1 跳变时会立刻发一次心跳。
        // 只在跳变时刷新进入/离开时间，普通心跳只更新 updatedAt。
        const pirRaw = body.pir;
        // 只在电平跳变时联动自动化：普通心跳也会带 pir，每次都跑会白耗。
        // 引擎读的是落盘后的 machines.json，所以事件要等 saveMachines 之后再发。
        let pirJump = null;
        if (pirRaw === 0 || pirRaw === 1 || pirRaw === '0' || pirRaw === '1') {
            const present = Number(pirRaw) === 1;
            const prev = normalizeEspPresence(machine.espPresence);
            if (!prev || prev.present !== present) pirJump = present;
            machine.espPresence = {
                present,
                lastEnterAt: present
                    ? ((prev && prev.present) ? prev.lastEnterAt : now)
                    : ((prev && prev.lastEnterAt) || 0),
                lastLeaveAt: present
                    ? ((prev && prev.lastLeaveAt) || 0)
                    : ((prev && !prev.present) ? prev.lastLeaveAt : now),
                updatedAt: now,
            };
        }
        if (Array.isArray(body.knownHomes)) {
            machine.knownHomes = body.knownHomes
                .filter((home) => typeof home === 'string' && home.trim())
                .map((home) => home.trim().slice(0, MAX_HOME_NAME))
                .slice(0, MAX_HOMES);
        }
        if (typeof body.currentHome === 'string') {
            machine.currentHome = body.currentHome.trim().slice(0, MAX_HOME_NAME);
        }
        if (typeof body.haConnected === 'boolean') {
            machine.haConnected = body.haConnected;
        }
        // 当前生效的通信账号（ptools 登录 / ws 上报用的账号，可能被自定义覆盖）
        if (typeof body.commAccount === 'string') {
            machine.commAccount = body.commAccount.trim().slice(0, 64);
        }
        // req.ip 是请求来源（经公网隧道的出口地址），拿它打不开设备的设置页。
        // 设备自己上报的 WiFi.localIP() 才是局域网地址，单独存 lanIp 供后台展示。
        const bodyIp = typeof body.ip === 'string' ? normalizeIp(body.ip) : '';
        if (bodyIp && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(bodyIp)) machine.lanIp = bodyIp;
        machine.ip = normalizeIp(req.ip || req.socket.remoteAddress);
        machine.lastSeen = now;
        machines[id] = normalizeMachine(id, machine);
        saveMachines(machines);
        // 感应跳变 → 自动化联动（读的是刚落盘的状态，保证引擎算 occupied 用的是新值）。
        if (pirJump !== null) {
            // 先落盘事件历史（后台「每日有人次数」图表的数据源）：之前只存最后状态，
            // 次数无从统计，这里按天 append，一行一次跳变。
            try {
                appendPresenceEvent(id, pirJump, now);
            } catch (error) {
                console.error('[presence] 事件落盘失败:', error.message);
            }
            try {
                sceneEngine.onPresence({ deviceId: id, present: pirJump });
            } catch (error) {
                console.error('[scenes] 感应联动失败:', error.message);
            }
        }
        if (isNew) console.log(`[device] 新设备注册: ${id} ${machine.name} ip=${machine.ip}`);
        return machines[id];
    }

    /** 登录侧自动建档：登录请求携带 deviceId 且设备表无该记录时，复用 upsertMachine 建档。 */
    function ensureMachineForLogin(req, body) {
        const id = safeDeviceId(body && body.deviceId);
        if (!id) return null;
        if (findMachineKey(readMachines(), id)) return null; // 已有记录：登录不改动既有数据
        return upsertMachine(req, body);
    }

    function deviceConfigResponse(machine, opts = {}) {
        const usersByName = new Map(listUsers().map((user) => [user.name, user]));
        const config = resolveMachineConfig(machine, usersByName);
        const layouts = readLayouts();
        const layout = layouts[config.layoutKey] || null;
        // oled-12.07：lean=true 用于设备注册/心跳——去掉全量 machine（espPages 可达 30KB，
        // 超过设备 WS 15KB 单帧上限；设备固件只解析 config 下的字段）。
        const cfgOut = {
                ...config,
                layoutUpdatedAt: layout ? layout.updatedAt : 0,
                // 远程更新标记：设备心跳里看到比本地记录更新的时间戳就强制升级。
                fwPush: Number(machine.fwPushAt) || 0,
                // 当前发布版本：设备定时唤醒时一次往返即可完成「上报状态 + 查版本」，
                // 不用再单独请求 /firmware/latest。轨道未知时不下发，避免装错固件。
                // oled-7.76：别人正在升级就下发空串（本轮视为无更新），下次心跳再问，
                // 避免多台同时下载抢带宽。手动 fwPush 的不受限制（已清租约）。
                latestFw: (() => {
                    const m = machine.fwTarget ? readFirmwareMeta(machine.fwTarget) : null;
                    if (!m) return '';
                    if (machine.fwPushAt) return m.version;
                    return otaCanUpgrade(firmwareTarget(machine.fwTarget), machine.id) ? m.version : '';
                })(),
                // 远程配置版本号：与本机已应用版本不同就去 /api/device/esp/config 拉取。
                cfgVer: normalizeEspCfg(machine.espCfg).ver,
                // 语音播放音量（0~100）：跟心跳一起下发，改完最多 60 秒生效，不重启设备。
                vol: normalizeEspVolume(machine.espVolume),
                // oled-8.14 音量时间戳（秒）：设备只在它变化时才应用 vol，本地调过
                // 的音量不会被每轮心跳打回后台旧值（老固件忽略该字段，行为不变）。
                volAt: Math.floor((Number(machine.espVolumeAt) || 0) / 1000),
                // 单条录音上限（秒）：10/20/30。
                recSec: normalizeEspRecSec(machine.espRecSec),
                // 统一麦克风自动增益上限：同时作用于唤醒、提问和留言录音。
                audioGain: normalizeEspAudioGain(machine.espAudioGain ?? machine.espRecGain ?? machine.espSrGain),
                srSilenceMs: normalizeEspSrSilenceMs(machine.espSrSilenceMs),
                // 未读语音留言条数：设备收到后播放提示音 + 屏幕角标，不阻塞播放。
                inbox: espInboxUnreadCount(machine.id),
                // oled-7.75：后台点「清除安全模式」→ 时间窗内每轮心跳都带 safeOff=1，
                // 设备收到即退出安全/救援模式并恢复自动更新。用时间窗而不是一次性标记，
                // 是因为深睡从机可能几小时后才醒，一次性下发会被错过。
                safeOff: machine.safeOffAt &&
                    (Date.now() - Number(machine.safeOffAt)) < (10 * 60 * 1000 + (Number(machine.sleepSec) || 0) * 1000)
                    ? 1 : 0,
                // 语音词表：全局一份，admin 页可编辑；识别词 → 动作，同时是 EI 标签集。
                kwsVer: kwsDataset.readWords().ver,
                kwsWords: kwsDataset.readWords().words,
                // AI 智能应答：设备听到 seq 变化就取新清单逐句播放（字符串 "sid|seq|text^url~..."）。
                // 只有开启智能应答且该设备有应答时才有值，否则空串。
                aiReply: aiReply.replyFor(machine.id),
                aiRemoteTest: aiReply.remoteTestFor(machine.id),
                // oled-9.79：回声消除远程拨打测试 token（48 字符，一次性领取）
                callTest: espCall.callTestFor(machine.id),
                // oled-9.90：全双工对讲 token（48 字符，一次性领取）
                callTalk: espTalk.talkFor(machine.id),
                // oled-12.05：控制 WebSocket 握手令牌（HMAC 滚动签发，随心跳下发）
                wsAuth: /^esp/i.test(String(machine.id || ''))
                    ? (app.locals.espControl?.issueToken?.(machine.id) || '') : '',
        };
        return opts.lean ? { config: cfgOut } : { machine, config: cfgOut };
    }

    // ws 通道专用：设备上报 / 保活不再走 HTTP 心跳，直接操作设备表。
    // lastSeen 写盘节流：machines.json 是全量写，客户端 25s 一次 ping 若每次都
    // 落盘代价过高；60s 仍远小于 90s 的在线判定阈值。
    const TOUCH_THROTTLE_MS = 60 * 1000;
    const lastTouchAt = new Map();
    // 连接时间同样节流：重连风暴时每次握手都全量写 machines.json 不划算，
    // 分钟级精度对后台「x 分钟前」展示已经足够。
    const lastConnectAt = new Map();

    /**
     * 设备主键精确匹配。
     *
     * 不能再用后缀匹配：同一台物理设备上的中控（`android_<hex>`）与电视
     * （裸 `<hex>`）会因此被并成一条记录，`commApp/commAccount` 被双方互相
     * 覆盖，家长端也就无法区分中控和电视。
     */
    function findMachineKey(machines, id) {
        if (!id) return null;
        return machines[id] ? id : null;
    }

    /** ws 连接 / ping 保活：仅刷新 lastSeen。 */
    function touchDevice(deviceId) {
        const id = safeDeviceId(deviceId);
        if (!id) return;
        const machines = readMachines();
        const key = findMachineKey(machines, id);
        if (!key) return;
        const now = nowMs();
        // 按设备表主键节流：同一设备无论用哪种 id 形式上报都只算一次。
        if (now - (lastTouchAt.get(key) || 0) < TOUCH_THROTTLE_MS) return;
        lastTouchAt.set(key, now);
        machines[key].lastSeen = now;
        saveMachines(machines);
    }

    /** ws report 帧：更新设备上报字段（已知家庭 / 当前家庭 / HA 连接状态）。 */
    function updateDeviceReport(deviceId, report) {
        const id = safeDeviceId(deviceId);
        if (!id) return null;
        const body = report && typeof report === 'object' ? report : {};
        const machines = readMachines();
        const key = findMachineKey(machines, id);
        if (!key) return null;
        const machine = machines[key];
        const now = nowMs();
        if (Array.isArray(body.knownHomes)) {
            machine.knownHomes = body.knownHomes
                .filter((home) => typeof home === 'string' && home.trim())
                .map((home) => home.trim().slice(0, MAX_HOME_NAME))
                .slice(0, MAX_HOMES);
        }
        if (typeof body.currentHome === 'string') {
            machine.currentHome = body.currentHome.trim().slice(0, MAX_HOME_NAME);
        }
        if (typeof body.haConnected === 'boolean') {
            machine.haConnected = body.haConnected;
        }
        if (typeof body.appVersion === 'string' && body.appVersion.trim()) {
            machine.appVersion = body.appVersion.trim().slice(0, 32);
        }
        machine.lastSeen = now;
        lastTouchAt.set(key, now);
        machines[key] = normalizeMachine(key, machine);
        saveMachines(machines);
        return machines[key];
    }

    /** 按 deviceId 取生效配置（供 ws 下发；未注册返回 null）。 */
    function configFor(deviceId) {
        const id = safeDeviceId(deviceId);
        if (!id) return null;
        const machines = readMachines();
        const key = findMachineKey(machines, id);
        if (!key) return null;
        return { deviceId: key, ...deviceConfigResponse(machines[key]) };
    }

    /** 配置变更后向在线设备推送最新生效配置（离线设备下次连接时由注册/拉取自愈）。 */
    function pushConfigToMachine(machine, extra = {}) {
        if (!machine) return 0;
        const usersByName = new Map(listUsers().map((user) => [user.name, user]));
        const config = resolveMachineConfig(machine, usersByName);
        const layout = readLayouts()[config.layoutKey] || null;
        const sent = pushDeviceConfig(machine.id, {
            t: 'config',
            deviceId: machine.id,
            config: { ...config, layoutUpdatedAt: layout ? layout.updatedAt : 0 },
            ...extra,
        });
        return sent || 0;
    }

    /** 布局变更：只推布局归属（layoutKey）为该标识的设备。 */
    function pushConfigForLayout(key, extra = {}) {
        const machines = readMachines();
        const usersByName = new Map(listUsers().map((user) => [user.name, user]));
        for (const machine of Object.values(machines)) {
            if (resolveMachineConfig(machine, usersByName).layoutKey !== key) continue;
            pushConfigToMachine(machine, extra);
        }
    }

    /** 设备类型字典变更：给所有在线 home 推一次 config 帧（含新的 deviceTypesUpdatedAt）。
     *  parent（家长端）不用卡片布局，跳过。config 帧只带版本号，App 收到后自行重拉字典。 */
    function pushConfigForDeviceTypes(extra = {}) {
        const machines = readMachines();
        let sent = 0;
        for (const machine of Object.values(machines)) {
            if (machineKind(machine) === 'parent') continue;
            sent += pushConfigToMachine(machine, extra) || 0;
        }
        return sent;
    }

    /**
     * 语音留言未读数变化会改变虚拟实体 attrs（卡片角标），但字典内容没变。
     * 仅递增字典版本号并推 config 帧，让在线中控端重拉字典刷新角标，
     * 无需重启 App；离线中控端下次心跳看到更新的 deviceTypesUpdatedAt 也会重拉。
     */
    function notifyInboxChanged(id) {
        if (!deviceTypeService) return 0;
        deviceTypeService.touch();
        const unread = espInboxUnreadCount(id);
        const sent = pushConfigForDeviceTypes({ reason: 'inbox', deviceId: id, unread });
        // oled-12.05：ESP 主机经控制 WS 立刻收到未读数变化（心跳仍作补偿）；设备只在未读增加时提示。
        app.locals.espControl?.push(id, 'inbox', { unread });
        console.log(`[esp] 留言未读数变更 ${id} -> ${unread}，config 推送 ${sent} 台`);
        return sent;
    }

    app.post('/api/device/register', (req, res) => {
        try {
            const machine = upsertMachine(req, req.body || {});
            return jsonOk(res, deviceConfigResponse(machine, { lean: true }), '设备已注册');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });
    // 极轻量保活：主机每 25 秒打一次，让经隧道的 TCP 连接不因空闲被代理掐掉，
    // 这样按键/中继请求能复用热连接（省掉跨城市的三次握手）。
    app.get('/api/device/ping', (req, res) => {
        res.set('Cache-Control', 'no-store');
        return jsonOk(res, { t: Date.now() }, 'pong');
    });
    app.post('/api/device/heartbeat', (req, res) => {
        try {
            const machine = upsertMachine(req, req.body || {});
            return jsonOk(res, deviceConfigResponse(machine, { lean: true }), '心跳已记录');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /**
     * 设备自助设置本机备注名：TV / 中控用 ptools 登录 cookie 鉴权，
     * 按「通信账号」定位自己那台 machine，只写 `name`（空串 = 清除）。
     *
     * 与后台 `PUT /api/admin/machines/:id` 的区别：这里无需管理员会话，
     * 设备改不了 kind / owner / 绑定关系；且只认 `commAccount`，无法越权改别台。
     * 不改 deviceId / commAccount（上传通道名保持不变）。
     */
    app.post('/api/account/machine_name', (req, res) => {
        try {
            const username = String((req.cookies && req.cookies.username) || '').trim();
            if (!username) return jsonFail(res, '未登录', definds.code.UNLOGIN);
            if (typeof req.body?.name !== 'string') return jsonFail(res, '名称格式错误');
            const name = req.body.name.trim().slice(0, MAX_MACHINE_NAME);

            const machines = readMachines();
            const key = Object.keys(machines).find((k) => machines[k].commAccount === username);
            if (!key) return jsonFail(res, '未找到本机设备记录', 404, 404);
            // admin 账号可代管任意设备（用 body.deviceId 指定）；设备本人只认自己的 commAccount。
            const targetKey = username === ADMIN_USERNAME && typeof req.body.deviceId === 'string'
                ? (findMachineKey(machines, req.body.deviceId) || key)
                : key;
            const machine = machines[targetKey];
            machine.name = name;
            machines[targetKey] = normalizeMachine(targetKey, machine);
            saveMachines(machines);
            return jsonOk(res, {
                deviceId: targetKey,
                name: machines[targetKey].name,
                nameSet: machines[targetKey].nameSet,
            }, '设备名称已保存');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    // ------------------------------------------------------------ ESP 小屏控制
    //
    // 一页 = 一台被控设备：屏幕四行文本 + 一组按键。设备端只认「当前页」，
    // 后台配置决定每页显示什么、每个槽位按下做什么；物理 GPIO 在设备本地
    // 设置页分配，不在服务端配置里。

    /** 取设备记录并校验存在；无效时已写响应，返回 null。 */
    function espMachineOrFail(req, res, id) {
        if (!id) {
            jsonFail(res, 'deviceId 无效');
            return null;
        }
        const machine = readMachines()[id];
        if (!machine) {
            jsonFail(res, '设备未注册', definds.code.FAILED, 404);
            return null;
        }
        return machine;
    }

    /** 页码收敛：越界落在本次配置的页数内（设备本地缓存过期时也能返回有效页）。 */
    function clampEspPage(value, total) {
        const page = Number(value);
        if (!Number.isInteger(page) || page < 1) return 1;
        return page > total ? total : page;
    }

    /**
     * 屏幕底部按键提示：`1:空调开关  2:客厅灯`（一页最多 8 个）。
     *
     * 槽位号与名称之间用中文冒号，按键之间用两个空格分隔——直接拼接
     * `1空调开关2客厅灯` 在 128px 屏上完全分不清哪里是一个按键。
     * 槽位配了显示名（如「蓝色按钮」）时用名字代替数字。
     * 这里用**完整名称**，超出一行时由固件按自己的节拍走马灯滚动。
     */
    function espKeyHints(buttons, slotNames, rfKeys) {
        const names = slotNames || {};
        const rfName = new Map((rfKeys || []).map((item) => [item.id, item.name]));
        // 数字槽位按编号排在前面；433 遥控键跟在后面（保持设备里登记的顺序）。
        const order = (slot) => (typeof slot === 'string' ? MAX_ESP_BUTTONS + 1 : Number(slot) || 0);
        return buttons
            .filter((item) => (typeof item.slot === 'string' ? !!item.slot : Number(item.slot) >= 1))
            .sort((a, b) => order(a.slot) - order(b.slot))
            .map((item) => {
                const label = typeof item.slot === 'string'
                    ? (rfName.get(item.slot) || item.slot)
                    : (names[String(item.slot)] || item.slot);
                return `${label}:${(item.name || item.label || '').trim()}`;
            })
            .join('  ');
    }

    /**
     * 空白行清洗：只由占位符 `--`、分隔符 `·` 和空白组成的行视为「没有值」。
     *
     * 设备类型字典在实体缺状态时会产出 `--` / `-- · --`，直接下发会让
     * 128×64 屏幕多出一行噪音；这里统一置空，固件遇到空串就不绘制。
     */
    function cleanEspDisplayLine(value) {
        const text = String(value == null ? '' : value).trim();
        if (!text) return '';
        return text.replace(/--/g, '').replace(/·/g, '').trim() ? text : '';
    }

    // 自定义模板里可直接写实体 id 或属性：
    // `卧室灯{switch.bedroom_light}`、`当前{climate.bed.current_temperature}`。
    const ESP_TPL_TOKEN_RE = /\{([a-z][a-z0-9_]*\.[a-z0-9_]+)(?:\.([a-z0-9_]+))?\}/gi;
    // 动作封装 token：`{@w:<deviceId>.<wrapperId>}`，由 admin 点选生成、用户不手写。
    // `@` 开头与实体令牌、sys 令牌的正则都不冲突，单独解析，不动现有规则。
    const ESP_WRAPPER_TOKEN_RE = /\{@w:([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_]+)\}/g;
    // 这些 sys 变量由固件在绘制时取本机实时值，服务端不下发、原样保留 token。
    const ESP_FIRMWARE_SYS_KEYS = new Set([
        'sys.online', 'sys.wifi', 'sys.rssi', 'sys.present', 'sys.occupied',
        'sys.ip', 'sys.page', 'sys.total', 'sys.pageof', 'sys.batt', 'sys.volt',
        // 来电页/拨号页的实时值由固件本地替换（来电号码/昵称/剩余秒数、拨号输入/状态）。
        'sys.call.number', 'sys.call.name', 'sys.call.input', 'sys.call.left', 'sys.call.status',
    ]);

    /** 特殊页默认模板：后台没配来电页/拨号页时的兜底（按钮槽位 1..8）。 */
    function defaultEspSpecialPage(kind) {
        const raw = kind === 'incoming'
            ? {
                id: 'incoming', name: '来电', special: 'incoming',
                buttons: [
                    { id: 'inc_answer', name: '接听', slot: 1, kind: 'talk', action: 'answer' },
                    { id: 'inc_hangup', name: '挂断', slot: 2, kind: 'talk', action: 'hangup' },
                ],
            }
            : {
                id: 'dial', name: '拨号', special: 'dial',
                buttons: [
                    ...['1', '2', '3', '4', '5', '6'].map((d, i) => ({
                        id: 'dial_' + d, name: '数字' + d, slot: i + 1, kind: 'talk', action: d,
                    })),
                    { id: 'dial_back', name: '删除', slot: 7, kind: 'talk', action: 'backspace' },
                    { id: 'dial_ok', name: '确定拨号', slot: 8, kind: 'talk', action: 'confirm' },
                ],
            };
        return normalizeEspPage(raw, 0, new Set());
    }
    /** 取某台设备的特殊页：优先后台配置，没有则用默认兜底页。 */
    function espSpecialPageOf(machine, kind) {
        if (kind !== 'incoming' && kind !== 'dial') return null;
        const all = (machine && machine.espPages) || [];
        return all.find((p) => p.special === kind) || defaultEspSpecialPage(kind);
    }

    /**
     * 抽出模板里的实体令牌（含可选第三段属性），供取状态与渲染共用。
     * key 与 `{token}` 原文一致，renderEspTemplate 直接查 ctx.entities[key]。
     * 与前端 11-esp.js 的 espTemplateTokens 同构。
     */
    function parseEspTemplateTokens(text) {
        const out = [];
        ESP_TPL_TOKEN_RE.lastIndex = 0;
        let m;
        while ((m = ESP_TPL_TOKEN_RE.exec(String(text || '')))) {
            // sys.* 是内置变量，不是 HA 实体：从 HA 取数集合里排除，避免被当实体查成空。
            if (m[1].toLowerCase() === 'sys' || m[1].toLowerCase().startsWith('sys.')) continue;
            const attr = m[2] || 'state';
            out.push({ baseId: m[1], attr, key: attr === 'state' ? m[1] : `${m[1]}.${attr}` });
        }
        return out;
    }

    /** 抽出模板里的动作封装令牌，供服务端查封装定义并解析成显示值。 */
    function parseEspWrapperTokens(text) {
        const out = [];
        ESP_WRAPPER_TOKEN_RE.lastIndex = 0;
        let m;
        while ((m = ESP_WRAPPER_TOKEN_RE.exec(String(text || '')))) {
            out.push({ deviceId: m[1], wrapperId: m[2], key: `@w:${m[1]}.${m[2]}` });
        }
        return out;
    }

    /**
     * 用封装里的 feature 在设备实体组内匹配实体。
     * 精确后缀优先，其次子串；命中多个时取第一个（首版假设 T3）。
     */
    function matchWrapperEntity(entities, wrapper) {
        const scoped = (entities || []).filter((e) => e && e.id
            && (!wrapper.domain || String(e.domain || '').toLowerCase() === wrapper.domain));
        const feature = String(wrapper.feature || '').toLowerCase();
        if (!feature) return [];
        const exact = scoped.filter((e) => String(e.id).toLowerCase().endsWith(feature));
        return exact.length ? exact : scoped.filter((e) => String(e.id).toLowerCase().includes(feature));
    }

    /**
     * 封装令牌 → 显示值（纯函数，便于单测）。
     * 查不到设备/类型/封装/实体，或动作类误入模板，都记 problem 并保留原 token。
     */
    function resolveEspWrapperValues({ tokens, deviceEntities, typeOf, types, globalMap, entityMap }) {
        const values = {};
        const problems = [];
        const typeMap = new Map((types || []).map((t) => [t.key, t]));
        for (const token of tokens || []) {
            const entities = deviceEntities && deviceEntities[token.deviceId];
            if (!entities || !entities.length) {
                problems.push({ key: token.key, reason: 'device' });
                continue;
            }
            const typeKey = typeof typeOf === 'function' ? typeOf(token.deviceId) : '';
            const type = typeMap.get(typeKey);
            const wrapper = ((type && type.wrappers) || []).find((w) => w.id === token.wrapperId && w.enabled !== false);
            if (!wrapper) {
                problems.push({ key: token.key, reason: typeKey ? 'wrapper' : 'type' });
                continue;
            }
            if (wrapper.class === 'action') {
                problems.push({ key: token.key, reason: 'action-in-template' });
                continue;
            }
            const entity = matchWrapperEntity(entities, wrapper)[0];
            if (!entity) {
                problems.push({ key: token.key, reason: 'entity' });
                continue;
            }
            let value;
            if (wrapper.class === 'state') {
                value = entity.state;
            } else {
                const attr = String(wrapper.op || '').slice(5);
                const attrs = entity.attributes || {};
                value = attrs[attr] != null && attrs[attr] !== '' ? attrs[attr] : entity.state;
            }
            value = value == null ? '' : String(value);
            const own = entityMap && entityMap.get(entity.id);
            if (own && own.has(value)) value = own.get(value);
            else if (globalMap && globalMap.has(value)) value = globalMap.get(value);
            values[token.key] = value;
        }
        return { values, problems };
    }

    /** 抽出模板里用到的系统变量全名（sys.time / sys.weather.gz / image …），供按需取数。 */
    function parseEspSysTokens(text) {
        const out = new Set();
        const re = /\{([a-zA-Z][a-zA-Z0-9_.]*)\}/g;
        let m;
        while ((m = re.exec(String(text || ''))) !== null) {
            const key = m[1];
            if (key === 'image' || key.toLowerCase().startsWith('sys.')) out.add(key);
        }
        return out;
    }

    /** 值替换：`on=开启, off=关闭`（逗号 / 分号 / 换行分隔）。 */
    function parseEspValueMap(text) {
        const map = new Map();
        for (const line of String(text || '').split(/[\n,;，；]+/)) {
            const m = line.match(/^\s*([^=:：]+?)\s*[=:：]\s*(.*?)\s*$/);
            if (!m || !m[1]) continue;
            map.set(m[1], m[2]);
        }
        return map;
    }

    /** 按实体的值替换：`entity_id: on=有人, off=无人`（一行一个实体）。 */
    function parseEspEntityValueMap(text) {
        const map = new Map();
        for (const line of String(text || '').split('\n')) {
            const idx = line.search(/[:：]/);
            if (idx <= 0) continue;
            const entityId = line.slice(0, idx).trim();
            if (!ESP_VALUE_TARGET_RE.test(entityId)) continue;
            const rules = parseEspValueMap(line.slice(idx + 1));
            if (rules.size) map.set(entityId, rules);
        }
        return map;
    }

    /**
     * 把 HA 状态里的 state 按值替换表翻译。
     *
     * 优先用该实体自己的替换表，没有命中再落到页面级兜底表；
     * 只动 state，温度等属性原样保留。
     */
    function mapEspStates(states, globalMap, entityMap) {
        const out = {};
        for (const [id, state] of Object.entries(states || {})) {
            if (!state || typeof state !== 'object') continue;
            const next = Object.assign({}, state);
            const raw = next.state == null ? '' : String(next.state);
            const own = entityMap && entityMap.get(id);
            if (own && own.has(raw)) next.state = own.get(raw);
            else if (globalMap.has(raw)) next.state = globalMap.get(raw);
            out[id] = next;
        }
        return out;
    }

    /** 取实体的显示值：优先指定属性，缺失时回落 state，都没有返回空串。 */
    function espStateValue(stateObj, attr) {
        if (!stateObj || typeof stateObj !== 'object') return '';
        const attrs = stateObj.attributes || {};
        if (attr && attrs[attr] != null && attrs[attr] !== '') return String(attrs[attr]);
        if (stateObj.state != null && stateObj.state !== '') return String(stateObj.state);
        return '';
    }

    /**
     * 渲染页面自定义模板。
     *
     * 占位符：
     * - `{main}` / `{s1}` / `{s2}`：三个绑定实体的值；
     * - `{title}` / `{名称}`：页面名；
     * - `{domain.entity_id}`：任意实体当前 state（可放多个）。
     * - `{domain.entity_id.attr}`：该实体的指定属性（如 temperature/current_temperature），
     *   属性缺失时回落 state；同名属性不存在时不影响其它占位符。
     * 缺值替换为空串，不留下 `--`。
     */
    function renderEspTemplate(tpl, ctx) {
        return String(tpl || '')
            .replace(/\{([^{}]+)\}/g, (all, rawKey) => {
                const key = rawKey.trim();
                if (key === 'main') return ctx.main;
                if (key === 's1') return ctx.s1;
                if (key === 's2') return ctx.s2;
                if (key === 'title' || key === '名称') return ctx.title;
                // 系统变量：从 ctx.sys 字典取（时间/农历/天气/图片由服务端算好）。
                // 本机类变量（online/wifi/rssi/present/occupied/ip/page/total/pageOf）
                // 由固件绘制时替换，服务端原样保留 token 交给固件识别。
                const lowerKey = key.toLowerCase();
                if (lowerKey.startsWith('sys.') || key === 'image') {
                    // 图片由独立 IMG 行下发点阵，不占文本行：正文 {image} 必须渲染为空，
                    // 否则 base64 数据会被 DISPLAY 行当文字画到屏幕上（真机乱码）。
                    if (key === 'image') return '';
                    if (ctx.sys && Object.prototype.hasOwnProperty.call(ctx.sys, key)) return ctx.sys[key];
                    // 未定义变量整段省略（拍板项 2）；本机类留给固件。
                    return ESP_FIRMWARE_SYS_KEYS.has(lowerKey) ? `{${key}}` : '';
                }
                // 封装令牌查不到定义时保留原文（预览里标黄、真机上可见），
                // 不静默显示空——和城市 id 失效同款处理。
                if (key.startsWith('@w:')) {
                    return Object.prototype.hasOwnProperty.call(ctx.entities, key) ? ctx.entities[key] : `{${key}}`;
                }
                return ctx.entities[key] || '';
            })
            .replace(/[ \t]+/g, ' ')
            .replace(/--/g, '')
            .trim();
    }

    /**
     * 屏幕实时变量：{sys.play} / {sys.playType} / {sys.playName} / {sys.vol}。
     * 播放来自 music 播放会话（与语音问答同一份事实），音量来自心跳上报的 ampVolume。
     * 只读快照，不推进队列；未播放时状态给「未播放」，类型与名称留空。
     */
    function espLiveSysValues(deviceId) {
        const values = { 'sys.play': '未播放', 'sys.playType': '', 'sys.playName': '', 'sys.vol': '' };
        try {
            const np = typeof music.nowPlaying === 'function' ? music.nowPlaying(deviceId) : null;
            if (np) {
                values['sys.play'] = np.paused ? '已暂停' : '播放中';
                values['sys.playType'] = np.kind === 'radio' ? '电台' : '音乐';
                values['sys.playName'] = np.title || '';
            }
        } catch (_) { /* 播放会话读不到时按未播放处理，不让屏幕整页失败 */ }
        const machine = readMachines()[deviceId];
        const volRaw = machine && machine.espVolNow;
        if (volRaw !== null && volRaw !== undefined && volRaw !== '' && Number.isFinite(Number(volRaw))) {
            values['sys.vol'] = String(Math.max(0, Math.min(100, Math.round(Number(volRaw)))));
        }
        // 手写模板大小写可能不一致（{sys.playtype}），补一份小写别名。
        values['sys.playtype'] = values['sys.playType'];
        values['sys.playname'] = values['sys.playName'];
        return values;
    }

    app.get('/api/device/esp/actions', async (req, res) => {
        const id = safeDeviceId(req.query.deviceId);
        const machine = espMachineOrFail(req, res, id);
        if (!machine) return undefined;
        const allPages = machine.espPages || [];
        const pages = allPages.filter((p) => !p.special);
        const specialReq = String(req.query.special || '').trim();
        const pageReqText = String(req.query.page == null ? '' : req.query.page).trim();
        const specialKind = specialReq === 'incoming' || specialReq === 'dial' ? specialReq
            : (pageReqText === 'incoming' || pageReqText === 'dial' ? pageReqText : '');
        const pageTotal = Math.max(1, pages.length);
        const page = specialKind ? 0 : clampEspPage(req.query.page, pageTotal);
        const pageObj = specialKind ? espSpecialPageOf(machine, specialKind) : (pages[page - 1] || null);
        const actions = pageObj ? pageObj.buttons.filter((item) => item.enabled) : [];

        // 按页内模板里写的实体读 HA 状态，解析屏幕四行文本。
        // 内容完全由模板决定，无设备类型字典兜底；固件只收纯文本。
        let display = {
            title: pageObj ? pageObj.name : (machine.name || ''),
            main: pageObj ? '' : '未配置',
            sub: pageObj ? '' : '请在 Admin「ESP 设备分类」添加页面',
            keys: espKeyHints(actions, machine.espSlotNames, machine.espRfKeys),
            homeLabel: '当前状态',
        };
        // 「显示图片」勾选后整页只出点阵图：标题/正文/按键提示全部清空。
        // 老配置没有 enabled 字段时，模板只写 {image} 仍按纯图片页兼容。
        let showImageOnly = false;
        // 封装令牌解析诊断：只随 JSON 响应下发给后台预览，不进固件的 text 行。
        let wrapperProblems = [];
        // 显示开关在 if(pageObj) 外也要用（ROWS 行组装），缺省按显示处理。
        const showTitle = !pageObj || pageObj.showTitle !== false;
        const showKeys = !pageObj || pageObj.showKeys !== false;
        const line3On = !showTitle || !showKeys;
        const line4On = !showTitle && !showKeys;
        if (pageObj) {
            const tplMain = pageObj.tplMain || '';
            const tplSub = pageObj.tplSub || '';
            // 行3/行4 只有对应开关关掉（让出屏幕行）时才参与取数与下发，
            // 避免「编辑了但真机看不到」以及无谓的 HA 状态查询。
            const tplLine3 = line3On ? (pageObj.tplLine3 || '') : '';
            const tplLine4 = line4On ? (pageObj.tplLine4 || '') : '';
            // 主/副状态模板 + 已开放的行3/行4，供令牌解析与实体收集共用。
            const tplAll = `${tplMain} ${tplSub} ${tplLine3} ${tplLine4}`;
            // 模板里可直接写 {switch.xxx} / {climate.xxx.temperature}，这些实体也要一起取状态。
            const tplTokens = parseEspTemplateTokens(tplAll);
            const tplEntityIds = tplTokens.map((token) => token.baseId);
            // 三段式遥控标签 `{remote.xxx.channel}`：把基础实体 id 也纳入取状态，
            // 但主正则只匹配两段，这里单独收集（去重在下面统一做）。
            REMOTE_TPL_TOKEN_RE.lastIndex = 0;
            let remoteMatch;
            while ((remoteMatch = REMOTE_TPL_TOKEN_RE.exec(tplAll))) {
                if (REMOTE_STATE_FIELDS.includes(remoteMatch[2])) {
                    tplEntityIds.push(`remote.${remoteMatch[1]}`);
                }
            }
            // 屏幕内容只认页内模板里写的实体；无设备类型字典兜底。
            const entityIds = [...new Set(tplEntityIds.filter(Boolean))];
            const remoteIds = entityIds.filter((eid) => eid.startsWith('remote.'));
            const haIds = entityIds.filter((eid) => !eid.startsWith('remote.'));

            // ctx 构造不再被 entityIds.length 包裹：纯 sys 变量页（无 HA 实体）也要渲染。
            const ctx = {
                title: pageObj.name,
                entities: {},
                sys: {},
            };
            // 值替换（全局 + 按实体）对字典、自定义模板与遥控语义字段同时生效。
            const globalMap = parseEspValueMap(pageObj.valueMap);
            const entityMap = parseEspEntityValueMap(pageObj.entityValueMap);

            // ---- 系统变量（按需取数）----
            const sysTokens = parseEspSysTokens(tplAll);
            // 显示图片开关优先于模板；旧配置按「模板只有 {image}」兼容。
            // 混编页（不勾选、模板里图 + 文字）不受影响，文字照常显示。
            const legacyImageOnly = sysTokens.has('image')
                && !tplAll.replace(/\{image\}/g, ' ').trim();
            showImageOnly = !!(pageObj.image && pageObj.image.enabled && pageObj.image.data)
                || legacyImageOnly;
            if (sysTokens.size) {
                // 时间：按设备时区算好字符串；设备本地再按 millis 走秒。
                // espTimezone 是相对 UTC 的分钟偏移；缺省按东八区 +480。
                const tzRaw = Number(machine.espTimezone);
                const tzOffsetMin = Number.isFinite(tzRaw) ? tzRaw : 480;
                const now = new Date(Date.now() + tzOffsetMin * 60000);
                const pad2 = (n) => String(n).padStart(2, '0');
                const hhmm = `${pad2(now.getUTCHours())}:${pad2(now.getUTCMinutes())}`;
                const hhmmss = `${hhmm}:${pad2(now.getUTCSeconds())}`;
                const weekCn = ['日', '一', '二', '三', '四', '五', '六'][now.getUTCDay()];
                const mmdd = `${pad2(now.getUTCMonth() + 1)}-${pad2(now.getUTCDate())}`;
                ctx.sys['sys.time'] = hhmm;
                ctx.sys['sys.timeSec'] = hhmmss;
                ctx.sys['sys.date'] = `${mmdd} 周${weekCn}`;
                ctx.sys['sys.lunar'] = lunarText(now);

                // 天气：只对模板引用到的 id 取数。
                const weatherIds = [...sysTokens]
                    .filter((k) => k.startsWith('sys.weather.'))
                    .map((k) => k.slice('sys.weather.'.length));
                if (weatherIds.length) {
                    try {
                        const built = await espSys.buildWeatherDict(weatherIds);
                        for (const [wid, value] of Object.entries(built.dict)) {
                            ctx.sys[`sys.weather.${wid}`] = value;
                        }
                    } catch (error) {
                        console.warn(`[esp] ${id} 天气取数降级:`, error.message);
                    }
                }
                // 图片不进文本 ctx：点阵走独立 IMG 行下发，{image} 在正文里恒为空串。
                // 播放/音量：只对模板引用到的变量取数，避免每页都去查会话与心跳。
                // 注意 sys.vol 与固件的电池电压 sys.volt 只差一个字母，必须精确匹配。
                if ([...sysTokens].some((k) => {
                    const key = k.toLowerCase();
                    return key.startsWith('sys.play') || key === 'sys.vol';
                })) {
                    Object.assign(ctx.sys, espLiveSysValues(id));
                }
            }

            if (haIds.length) {
                try {
                    const rawStates = await haCatalogService.getStates(haIds);
                    const states = mapEspStates(rawStates, globalMap, entityMap);
                    for (const token of tplTokens) {
                        if (remoteIds.includes(token.baseId) || token.baseId.startsWith('remote.')) continue;
                        let value = espStateValue(states[token.baseId], token.attr);
                        // 属性也走值替换，与前端 espEntityValue 同构；
                        // state 已在 mapEspStates 里翻译过，避免二次替换。
                        if (token.attr !== 'state') {
                            const own = entityMap.get(token.baseId);
                            if (own && own.has(value)) value = own.get(value);
                            else if (globalMap.has(value)) value = globalMap.get(value);
                        }
                        ctx.entities[token.key] = value;
                    }
                } catch (error) {
                    // 读 HA 失败不挡按键：显示层降级，按键白名单照常下发。
                    console.warn(`[esp] ${id} 第 ${page} 页解析显示文本失败，降级:`, error.message);
                }
            }
            if (remoteIds.length) {
                const machines = readMachines();
                const byEntity = new Map();
                for (const item of Object.values(machines)) {
                    if (item.kind !== 'home' && item.kind !== 'tv') continue;
                    byEntity.set(remoteEntityId(item.id), item);
                }
                for (const entityId of remoteIds) {
                    const target = byEntity.get(entityId);
                    const fields = target
                        ? remoteStateFields(remoteStateOf(target.commAccount || ''))
                        : null;
                    // 整体摘要 `{remote.xxx}`（兼容旧模板）。
                    ctx.entities[entityId] = fields ? fields.text : '';
                    // 语义字段 `{remote.xxx.page/channel/volume/sleep/sleepLeft}`。
                    for (const key of REMOTE_STATE_FIELDS) {
                        const tokenKey = `${entityId}.${key}`;
                        let value = fields ? (fields[key] || '') : '';
                        // 遥控字段是「开启/关闭」这类中文值，按实体替换优先，
                        // 再接页面级兜底；与 HA 属性的替换链路一致。
                        const own = entityMap.get(tokenKey);
                        if (own && own.has(value)) value = own.get(value);
                        else if (globalMap.has(value)) value = globalMap.get(value);
                        ctx.entities[tokenKey] = value;
                    }
                }
            }
            // ---- 动作封装令牌：查封装定义 → 设备实体组 → feature 命中 → 取 state/attr ----
            // 只对模板里实际出现的设备做分类，避免每次取数都遍历整个 HA 目录。
            const wrapperTokens = parseEspWrapperTokens(tplAll);
            if (wrapperTokens.length) {
                let wrapperCatalog = null;
                try {
                    wrapperCatalog = await haCatalogService.getCatalog();
                } catch (error) {
                    console.warn(`[esp] ${id} 封装取 HA 目录失败，令牌将保留原文:`, error.message);
                }
                const deviceEntities = {};
                for (const e of ((wrapperCatalog && wrapperCatalog.entities) || [])) {
                    const devKey = e.deviceId || `entity:${e.id}`;
                    (deviceEntities[devKey] || (deviceEntities[devKey] = [])).push({
                        id: e.id,
                        domain: e.domain,
                        name: e.name,
                        state: e.state,
                        attributes: e.attributes || {},
                    });
                }
                const types = deviceTypeService.list();
                const classified = {};
                for (const deviceId of new Set(wrapperTokens.map((t) => t.deviceId))) {
                    const entities = deviceEntities[deviceId];
                    if (!entities || !entities.length) continue;
                    const hit = deviceTypes.classify(entities, types);
                    if (hit) classified[deviceId] = hit.key;
                }
                const resolved = resolveEspWrapperValues({
                    tokens: wrapperTokens,
                    deviceEntities,
                    typeOf: (deviceId) => classified[deviceId],
                    types,
                    globalMap,
                    entityMap,
                });
                Object.assign(ctx.entities, resolved.values);
                wrapperProblems = resolved.problems;
                if (wrapperProblems.length) {
                    console.warn(`[esp] ${id} 封装未解析:`, wrapperProblems);
                }
            }
            // 屏幕内容完全来自页内模板：填了才显示，留空就是空行（无字典兜底）。
            if (tplMain) display.main = renderEspTemplate(tplMain, ctx);
            if (tplSub) display.sub = renderEspTemplate(tplSub, ctx);
            if (tplLine3) display.line3 = renderEspTemplate(tplLine3, ctx);
            if (tplLine4) display.line4 = renderEspTemplate(tplLine4, ctx);
        }
        // 特殊页没配模板时给默认行（{sys.call.*} 由固件绘制时替换为实时号码/昵称/输入/倒计时）。
        if (specialKind && pageObj) {
            if (!pageObj.tplMain) display.main = specialKind === 'incoming' ? '{sys.call.name}' : '已输入 {sys.call.input}';
            if (!pageObj.tplSub) display.sub = specialKind === 'incoming' ? '号码 {sys.call.number}' : '{sys.call.status}';
            if (specialKind === 'incoming' && !pageObj.tplLine3 && line3On) display.line3 = '{sys.call.left}秒后超时';
        }
        // 没有值就留空：`--` / `-- · --` 只在后台预览里提示「未绑定」，
        // 不上屏，避免 128×64 上多出两行噪音。
        display.main = cleanEspDisplayLine(display.main);
        display.sub = cleanEspDisplayLine(display.sub);
        display.line3 = cleanEspDisplayLine(display.line3);
        display.line4 = cleanEspDisplayLine(display.line4);
        // 显示开关关掉的行直接置空，固件按「空行不绘制 + 后续行上移」处理。
        if (pageObj && pageObj.showTitle === false) display.title = '';
        if (pageObj && pageObj.showKeys === false) display.keys = '';
        if (showImageOnly) {
            // 纯图片页不叠任何文字：标题、所有内容行、按键提示都留空。
            display.title = '';
            display.main = '';
            display.sub = '';
            display.line3 = '';
            display.line4 = '';
            display.keys = '';
        }

        // 固件没接 JSON 库，`format=text` 给：
        // PAGE|当前页|总页数|循环|空闲秒 → SCREEN|熄屏秒
        // → DISPLAY|标题|主状态|副状态|按键提示
        // → 每行一个按键 slot|名称|名称|entityId|action|id
        //   （第 2 段保留旧固件的 label 字段，值与完整名称一致）。
        if (String(req.query.format || '') === 'text') {
            const pageLine = specialKind
                ? ['PAGE', 0, 0, '1', '0'].join('|')
                : ['PAGE', page, pageTotal, pageObj && pageObj.loop === false ? '0' : '1', (pageObj && pageObj.idle) || 0].join('|');
            // 熄屏秒数（设备级）：固件据此在人离开后熄屏，0 = 常亮。
            const screenLine = ['SCREEN', normalizeEspScreen(machine.espScreen).onSeconds].join('|');
            // 每页状态栏配置（v0.5）：enabled/showPage/showTime/showWifiIcon/showRssi/showIp/showBatt/showVolt → 0/1。
            // 固件按此绘制顶部状态栏；enabled=0 时内容区上移重排。
            const sb = normalizeEspStatusBar(pageObj && pageObj.statusBar);
            const barLine = ['BAR', sb.enabled ? 1 : 0, sb.showPage ? 1 : 0, sb.showTime ? 1 : 0,
                sb.showWifiIcon ? 1 : 0, sb.showRssi ? 1 : 0, sb.showIp ? 1 : 0,
                sb.showBatt ? 1 : 0, sb.showVolt ? 1 : 0].join('|');
            // 状态栏时间（HH:MM）：服务端按设备时区算好；设备无需 RTC/NTP。
            const tzRawText = Number(machine.espTimezone);
            const tzMinText = Number.isFinite(tzRawText) ? tzRawText : 480;
            const nowText = new Date(Date.now() + tzMinText * 60000);
            const p2 = (n) => String(n).padStart(2, '0');
            const timeLine = ['TIME', `${p2(nowText.getUTCHours())}:${p2(nowText.getUTCMinutes())}`].join('|');
            // DISPLAY 保留老四段（老固件只读前 4 段，行为不变），末尾追加行3/行4 供测试与新客户端核对。
            const displayLine = ['DISPLAY', display.title, display.main, display.sub, display.keys,
                display.line3 || '', display.line4 || ''].join('|');
            // ROWS 是 v4.2 起真正绘制的四行：按显示开关把「让位」出来的内容行排进去。
            // 老固件不认这一行会跳过，继续按 DISPLAY 画，OTA 后由新固件接管。
            // 空行不占位：隐藏标题/按键或模板留空时，后续内容整体向上收拢。
            const allRows = [];
            if (showTitle) allRows.push(display.title);
            allRows.push(display.main, display.sub);
            if (line3On) allRows.push(display.line3 || '');
            if (line4On) allRows.push(display.line4 || '');
            if (showKeys) allRows.push(display.keys);
            const rows = allRows.filter((text) => String(text || '').trim() !== '').slice(0, 4);
            const rowsLine = ['ROWS', ...rows].join('|');
            // 只下发物理槽位；433 遥控键（slot 为 rfN）由 /esp/rf 触发，固件不需要。
            const lines = actions
                .filter((item) => typeof item.slot === 'number' && item.slot >= 1)
                .map((item) => [item.slot, item.label, item.name, item.entityId,
                    item.kind === 'talk' ? espTalkActionText(item.action)
                        : (item.action + (item.param ? `(${item.param})` : '')), item.id].join('|'));
            // 三手势：G|slot|单击|双击|长按|单击动作|双击动作|长按动作（各 0/1）。
            // 动作段只用于固件判断本地翻页/录音，实体动作仍由 /esp/press 按 gesture 解析。
            // 老固件按 fieldAt(0).toInt() 解析，'G' → 0，直接跳过这一行。
            const gestureText = (g) => {
                if (!g || !g.action) return '';
                const act = g.kind === 'talk' ? espTalkActionText(g.action)
                    : `${g.action}${g.param ? `(${g.param})` : ''}`;
                return act.replace(/[|\r\n]/g, ' ');
            };
            const gestureLine = (g) => (g && g.on === true ? 1 : 0);
            const gestureLines = actions
                .filter((item) => typeof item.slot === 'number' && item.slot >= 1)
                .map((item) => {
                    const gs = item.gestures || {};
                    return ['G', item.slot, gestureLine(gs.single), gestureLine(gs.double), gestureLine(gs.long),
                        gestureText(gs.single), gestureText(gs.double), gestureText(gs.long)].join('|');
                });
            // 433 遥控键的三手势：遥控键是设备级实体，编码 → 当前页绑定的按键。
            // RG|编码|名称|单击|双击|长按|单击动作|双击动作|长按动作
            // 固件按当前页缓存，按点击节奏判断单击/双击/长按后再带 gesture 上报。
            const rfById = new Map((machine.espRfKeys || []).map((key) => [key.id, key]));
            const rfGestureLines = [];
            for (const item of actions) {
                if (typeof item.slot !== 'string') continue;
                const key = rfById.get(item.slot);
                if (!key) continue;
                const gs = item.gestures || {};
                const name = String(key.name || '').replace(/[|\r\n]/g, ' ').slice(0, 20);
                for (const code of key.codes) {
                    rfGestureLines.push(['RG', code, name,
                        gestureLine(gs.single), gestureLine(gs.double), gestureLine(gs.long),
                        gestureText(gs.single), gestureText(gs.double), gestureText(gs.long)].join('|'));
                }
            }
            // 图片（v0.5）：页面配了 {image} 且有数据时下发一行 IMG|id|base64|invert。
            // 第 4 段是新增的反色位；老固件只读前 3 段，仍按原样显示，兼容。
            const extra = [];
            if (pageObj && pageObj.image && pageObj.image.data
                && (pageObj.image.enabled === true
                    || /\{image\}/.test(`${pageObj.tplMain || ''} ${pageObj.tplSub || ''}`))) {
                extra.push(['IMG', pageObj.id,
                    String(pageObj.image.data).replace(/[|\r\n]/g, ''),
                    pageObj.image.invert ? 1 : 0].join('|'));
            }
            return res.type('text/plain; charset=utf-8').send(
                [pageLine, screenLine, barLine, timeLine, displayLine, rowsLine]
                    .concat(extra, gestureLines, rfGestureLines, lines).join('\n'));
        }
        return jsonOk(res, { deviceId: id, page, pageTotal, special: specialKind, actions, display, wrapperProblems });
    });

    // ------------------------------------------------------------ ESP 长按录音
    //
    // 设备在录音键上松开手指后，把 16kHz/16bit/单声道 WAV 作为原始请求体 POST 上来；
    // 后台「ESP 设备分类」页可试听。每台设备只保留最近 20 条，避免占满磁盘。
    const espAudioDir = path.join(datasDir, 'esp_audio');
    fs.mkdirSync(espAudioDir, { recursive: true });
    // oled-7.45：录音/留言/队列新文件统一 .mp3；正则兼容存量 .wav（固件按魔数播放）。
    const ESP_AUDIO_FILE_RE = /^[A-Za-z0-9_-]+_\d{10,16}_\d{1,2}\.(wav|mp3)$/;
    const ESP_AUDIO_MAX_BYTES = 2 * 1024 * 1024;
    const ESP_AUDIO_KEEP = 20;

    // 录音与语音文件都存到 yuntu（公网直连，设备下载比隧道快一个量级）。
    // 本地只作转发失败时的兜底：成功即删本地文件，列表优先查 yuntu。
    const espAudioIndexFile = path.join(espAudioDir, 'index.json');

    function readYuntuConfig() {
        const cfg = readJson(path.join(datasDir, 'forward_config.json'), {}) || {};
        return {
            // enabled：普通上传镜像转发总开关（原有行为）。
            enabled: cfg.enabled !== false,
            // espAudioEnabled：仅控制设备录音 / 语音播放文件要不要存 yuntu，
            // 与总开关解耦——关掉它不影响原有上传转发。
            audioEnabled: cfg.espAudioEnabled !== false,
            baseUrl: String(cfg.baseUrl || '').replace(/\/+$/, ''),
            serviceToken: String(cfg.serviceToken || ''),
        };
    }

    function readAudioIndex() {
        const raw = readJson(espAudioIndexFile, {});
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    }

    function writeAudioIndex(map) {
        const keys = Object.keys(map)
            .sort((a, b) => (Number(map[b].ts) || 0) - (Number(map[a].ts) || 0))
            .slice(0, 200);
        const out = {};
        for (const key of keys) out[key] = map[key];
        writeJson(espAudioIndexFile, out);
    }

    // 录音软删除：yuntu 上的文件不一定能立刻删（也可能被别的列表引用），
    // 用墓碑记录 `${safeId}/${name}` 把它从所有列表里过滤掉即可。
    const espAudioDeletedFile = path.join(espAudioDir, 'deleted.json');

    function readAudioDeleted() {
        const raw = readJson(espAudioDeletedFile, {});
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    }

    function writeAudioDeleted(map) {
        const keys = Object.keys(map)
            .sort((a, b) => (Number(map[b]) || 0) - (Number(map[a]) || 0))
            .slice(0, 500);
        const out = {};
        for (const key of keys) out[key] = map[key];
        writeJson(espAudioDeletedFile, out);
    }

    function isAudioDeleted(safeId, name) {
        return Boolean(readAudioDeleted()[`${safeId}/${name}`]);
    }

    /** 时长毫秒：优先用入库时记录的 durationMs（MP3 精确），否则按 WAV 长度估算。 */
    function storedMsOrWav(item, rate) {
        if (item && Number(item.durationMs) > 0) return Number(item.durationMs);
        const bytesPerSec = (Number(rate || (item && item.rate)) || 16000) * 2;
        return Math.max(0, Math.round(((Number(item && item.size) || 0) - 44) * 1000 / bytesPerSec));
    }
    /** WAV 按长度估算（设备录音 16k mono 无 durationMs 字段时用）。 */
    function audioMsFromSize(size, rate) {
        const bytesPerSec = (Number(rate) || 16000) * 2;
        return Math.max(0, Math.round(((Number(size) || 0) - 44) * 1000 / bytesPerSec));
    }
    /** 从 WAV 头读真实采样率/声道数/位深按真实通道数算时长，兼容双声道。 */
    function wavMsFromHeader(head, size) {
        if (!head || head.length < 44) return 0;
        if (head.slice(0, 4).toString('ascii') !== 'RIFF'
            || head.slice(8, 12).toString('ascii') !== 'WAVE') return 0;
        const channels = head.readUInt16LE(22);
        const rate = head.readUInt32LE(24);
        const bits = head.readUInt16LE(34);
        if (!channels || !rate || !bits) return 0;
        const bytesPerSec = rate * channels * (bits / 8);
        return Math.max(0, Math.round(((Number(size) || 0) - 44) * 1000 / bytesPerSec));
    }
    /**
     * 录音真实时长：优先用上传时固件带上来的墙钟 ms（存进索引）；
     * 否则读本地 WAV 头按真实通道数算；两者都没有再退回单声道估算。
     */
    function audioMsFor(safeId, name, size, localPath) {
        const hit = readAudioIndex()[`${safeId}/${name}`];
        if (hit && Number(hit.ms) > 0) return Number(hit.ms);
        if (localPath) {
            try {
                const fd = fs.openSync(localPath, 'r');
                const head = Buffer.alloc(44);
                fs.readSync(fd, head, 0, 44, 0);
                fs.closeSync(fd);
                const wavMs = wavMsFromHeader(head, size);
                if (wavMs > 0) return wavMs;
            } catch (_) { /* 读不到头就退回估算 */ }
        }
        return audioMsFromSize(size);
    }

    /** 给 yuntu 文件签一个 7 天有效的免登录下载链接（HMAC 与服务端一致）。 */
    function yuntuAudioUrl(fileId) {
        const { enabled, audioEnabled, baseUrl, serviceToken } = readYuntuConfig();
        if (!enabled || !audioEnabled || !baseUrl || !serviceToken || !fileId) return '';
        const exp = nowMs() + 7 * 24 * 3600 * 1000;
        const sig = crypto.createHmac('sha256', serviceToken)
            .update(`${fileId}.${exp}`).digest('hex').slice(0, 32);
        return `${baseUrl}/api/files/${encodeURIComponent(fileId)}/audio?exp=${exp}&sig=${sig}`;
    }

    // 只按 originPath 前缀查：originServer 是转发方主机名，不同机器不一样，不能用来过滤。
    async function yuntuListAudio(prefix, limit) {
        const { enabled, audioEnabled, baseUrl, serviceToken } = readYuntuConfig();
        if (!enabled || !audioEnabled || !baseUrl || !serviceToken) throw new Error('yuntu 未启用');
        const url = `${baseUrl}/api/files/list?prefix=${encodeURIComponent(prefix)}&limit=${limit}`;
        const resp = await fetch(url, {
            headers: { 'x-service-token': serviceToken },
            signal: AbortSignal.timeout(8000),
        });
        const body = await resp.json().catch(() => null);
        if (!resp.ok || !body || Number(body.code) !== 0) throw new Error(`yuntu list ${resp.status}`);
        return body.data && Array.isArray(body.data.items) ? body.data.items : [];
    }

    /** 录音文件名 → yuntu 文件 id：先查本地索引，再按设备前缀列一次。 */
    async function findRecordingId(safeId, name) {
        const index = readAudioIndex();
        const hit = index[`${safeId}/${name}`];
        if (hit && hit.id) return hit.id;
        try {
            const items = await yuntuListAudio(`esp_audio/${safeId}/`, ESP_AUDIO_KEEP);
            const found = items.find((item) => String(item.name || '') === name);
            if (found) {
                index[`${safeId}/${name}`] = { id: found.id, ts: nowMs() };
                writeAudioIndex(index);
                return found.id;
            }
        } catch (_) { /* 交给本地兜底 */ }
        return '';
    }

    // ===== oled-talk 局域网语音面板：配对 token + 音乐命令 + 短链跳转 =====
    // token 用会话密钥对 deviceId 做 HMAC，确定性、无需落库；扫描二维码后随 /talk 页下发。
    // 安全边界是局域网可达 + token 防猜，不引入 admin 登录。
    const talkToken = require('./talk_token');
    const talkTokenFor = id => talkToken.tokenFor(secret, id);
    const talkTokenOk = (id, tok) => talkToken.tokenOk(secret, id, tok);
    // oled-9.23：现场 8 位数字短码配对（替代扫码），绑定 cookie 30 天滑动续期。
    const talkPair = require('./talk_pair');
    const TALK_BIND_COOKIE = 'pk_talk_bind';
    function talkBindCookieOptions() {
        return {
            maxAge: talkPair.BIND_TTL_MS,
            httpOnly: true,
            secure: true,       // 生产全站 HTTPS（nginx 反代），仅 HTTPS 传输
            sameSite: 'lax',
            path: '/',
        };
    }
    // 读请求里的绑定 cookie，校验签名，返回已绑定的设备列表（多设备）或空数组。
    function talkBindDevices(req) {
        const tok = req.cookies && req.cookies[TALK_BIND_COOKIE];
        const v = talkPair.verifyBindings(secret, tok);
        return v ? v.deviceIds : [];
    }
    // 向后兼容：返回第一个设备（老逻辑仍按单设备读）。
    function talkBindDevice(req) {
        const ids = talkBindDevices(req);
        return ids.length ? ids[0] : null;
    }
    // 固件 /talk/command 转发的音乐控制：置 pausePending/resumePending，走现有闭环。
    app.get('/api/device/esp/music/command', (req, res) => {
        const id = safeDeviceId(req.query.deviceId);
        const opRaw = String(req.query.op || '');
        const token = String(req.query.token || '');
        if (!id || !talkTokenOk(id, token)) return jsonFail(res, '配对无效，请重新扫码');
        if (!['pause', 'resume', 'stop', 'playpause'].includes(opRaw)) return jsonFail(res, '不支持的操作');
        const machine = readMachines()[id];
        if (!machine) return jsonFail(res, '设备不存在');
        let op = opRaw;
        if (op === 'playpause') {
            // 由服务端当前暂停态决定方向，固件无需维护状态。
            const cur = music.current(id);
            op = cur && cur.paused ? 'resume' : 'pause';
        }
        try {
            music.execute(id, { op }, 'button');   // button=设备本机面板，绕过语音授权
            return jsonOk(res, { op });
        } catch (e) {
            return jsonFail(res, e && e.message ? e.message : '执行失败');
        }
    });
    // 固定短链：扫描后 302 到 HTTPS 域名的 /talk 页（安全上下文，手机录音才可用）。
    // 音频/命令经同源 HTTPS 后端中转，设备靠 music/pending 搭车唤醒取应答——不再依赖设备局域网 IP。
    // token 随 URL 带到页面，页面调 /api/device/esp/* 时回传校验。
    app.get('/j/:deviceId', (req, res) => {
        const id = safeDeviceId(req.params.deviceId);
        const machine = id && readMachines()[id];
        if (!machine) return res.status(404).type('text/plain').send('设备不存在或已离线');
        const token = talkTokenFor(id);
        res.redirect(302, '/talk?deviceId=' + encodeURIComponent(id) + '&token=' + encodeURIComponent(token));
    });
    // 每台设备专属配对短链：扫开落到 /pair?d=<deviceId>（新链路，带设备号）。
    // 首次需输设备屏幕 8 位码；已绑过则免输直接进 talk?d=<deviceId>。
    app.get('/p/:deviceId', (req, res) => {
        const id = safeDeviceId(req.params.deviceId);
        const machine = id && readMachines()[id];
        if (!machine) return res.status(404).type('text/plain').send('设备不存在或已离线');
        res.redirect(302, '/pair?d=' + encodeURIComponent(id));
    });
    // 后台生成二维码用：返回每台专属配对短链（不含 IP，稳定）。需登录后取。
    app.get('/api/admin/talk/qrcode/:deviceId', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.deviceId);
        if (!id || !readMachines()[id]) return jsonFail(res, '设备不存在');
        const host = req.get('host') || '';
        const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0];
        return jsonOk(res, { url: proto + '://' + host + '/p/' + id, deviceId: id });
    });

    // ---- oled-9.23 现场配对：8 位数字码 → 30 天绑定 cookie ----
    // 手机打开 /pair 输码；校验成功写 HttpOnly+Secure cookie，之后 /talk 免输。
    app.post('/api/talk/pair', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const ip = req.ip || (req.connection && req.connection.remoteAddress) || '';
        if (talkPair.isBlocked(ip)) {
            return jsonFail(res, '输错次数过多，请 10 分钟后再试', definds.code.FAILED, 429);
        }
        const code = String((req.body && req.body.code) || '');
        const result = talkPair.consumeCode(code);
        if (!result.ok) {
            talkPair.noteWrong(ip);
            const msg = result.reason === 'expired' ? '配对码已过期，请重新按设备按键' : '配对码不正确，请重新输入';
            return jsonFail(res, msg, definds.code.FAILED, 400);
        }
        talkPair.clearWrong(ip);
        // 多设备：把本次配对的设备追加进已有列表（去重），不覆盖之前绑定的设备。
        const existing = talkBindDevices(req);
        const ids = existing.indexOf(result.deviceId) === -1
            ? existing.concat([result.deviceId]) : existing;
        const exp = nowMs() + talkPair.BIND_TTL_MS;
        const token = talkPair.signBindings(secret, ids, exp);
        res.cookie(TALK_BIND_COOKIE, token, talkBindCookieOptions());
        console.log(`[talk-pair] 配对成功 deviceId=${result.deviceId} 已绑设备数=${ids.length} from ${ip}`);
        return jsonOk(res, { deviceId: result.deviceId, deviceIds: ids }, '配对成功');
    });

    // 页面读当前浏览器绑定状态：/pair 与 /talk 据此决定是否要输码。
    // ?d=<deviceId> 时判断「这台设备是否已绑」（每台首次输码、之后免输）；
    // 不传 d 时保持老行为：有任意绑定即 bound，deviceId=列表第一个（兼容旧 /talk 页）。
    app.get('/api/talk/session', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const ids = talkBindDevices(req);
        const want = safeDeviceId(req.query.d);
        if (!ids.length) return jsonOk(res, { bound: false, deviceIds: [] });
        const bound = want ? ids.indexOf(want) !== -1 : true;
        // 滑动续期：只要能用就续 30 天（每次读 session 都重签整个列表）。
        const exp = nowMs() + talkPair.BIND_TTL_MS;
        res.cookie(TALK_BIND_COOKIE, talkPair.signBindings(secret, ids, exp), talkBindCookieOptions());
        return jsonOk(res, {
            bound,
            deviceId: want || ids[0],
            deviceIds: ids,
        });
    });

    // 手机语音面板读「最近问答」：受绑定 cookie 保护，只能读自己绑定的设备。
    // 前端发送后按 sid 轮询，命中这次的问答就显示「识别文字 + 回复内容」；
    // 进页面也拉一次渲染最近列表。只回精简字段，绝不泄露 llmReq/answerRaw/diagnostic 等内部数据。
    app.get('/api/talk/history', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const ids = talkBindDevices(req);
        const want = safeDeviceId(req.query.d || req.query.deviceId);
        const tokenOk = want && talkTokenOk(want, String(req.query.token || ''));
        if (!want || (ids.indexOf(want) === -1 && !tokenOk)) {
            return jsonOk(res, { items: [] });
        }
        const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 8));
        let list = aiReply.readHistory();
        list = list.filter(h => h && h.deviceId === want);
        return jsonOk(res, {
            items: list.slice(0, limit).map(h => ({
                sid: h.sid,
                ts: h.ts,
                question: h.question || '',
                answer: h.answer || '',
                fallback: !!h.fallback,
                error: h.error || '',
            })),
        });
    });

    // 解绑：清 cookie（换设备/隐私），不碰短码。
    app.post('/api/talk/unbind', (req, res) => {
        res.clearCookie(TALK_BIND_COOKIE, { path: '/' });
        return jsonOk(res, { ok: true }, '已解绑');
    });

    app.post('/api/device/esp/audio',
        express.raw({ type: ['audio/wav', 'application/octet-stream'], limit: '2mb' }),
        async (req, res) => {
            const id = safeDeviceId(req.query.deviceId);
            const machine = espMachineOrFail(req, res, id);
            if (!machine) return undefined;
            const buf = Buffer.isBuffer(req.body) ? req.body : null;
            if (!buf || buf.length < 200) return jsonFail(res, '录音数据为空或过短');
            if (buf.length > ESP_AUDIO_MAX_BYTES) return jsonFail(res, '录音文件过大');
            if (buf.slice(0, 4).toString('ascii') !== 'RIFF'
                || buf.slice(8, 12).toString('ascii') !== 'WAVE') {
                return jsonFail(res, '不是合法的 WAV 数据');
            }
            // AI 智能应答提问：不进留言列表、不转发镜像，直接交给异步编排。
            // 设备提问时带 purpose=ai&sid=<递增会话号>；应答走心跳 aiReply 字段回传，
            // sid 由设备生成，中断后换新 sid，迟到的旧应答被设备丢弃。
            if (String(req.query.purpose || '') === 'ai') {
                const sid = Math.min(4294967295, Math.max(0, Number(req.query.sid) || 0));
                const src = String(req.query.src || '');
                // src=web：HTTPS 网页远程提问，必须验证绑定，否则任何人猜到 deviceId 就能让设备说话。
                // 新链路用 30 天绑定 cookie（deviceId 必须匹配）；老二维码短链 token 仍兼容。
                if (src === 'web') {
                    const boundIds = talkBindDevices(req);
                    const cookieOk = boundIds.indexOf(id) !== -1;
                    const tokenOk = talkTokenOk(id, String(req.query.token || ''));
                    if (!cookieOk && !tokenOk) {
                        return jsonFail(res, '配对无效，请重新输入配对码', definds.code.FAILED, 403);
                    }
                    // 有绑定即续期（音频上传也是一次「用」，滑动续 30 天，重签整个列表）。
                    if (cookieOk) {
                        const exp = nowMs() + talkPair.BIND_TTL_MS;
                        res.cookie(TALK_BIND_COOKIE, talkPair.signBindings(secret, boundIds, exp), talkBindCookieOptions());
                    }
                }
                // src=web：挂唤醒标记让设备搭车 music/pending 进入思考态。
                aiReply.handleAiUpload(buf, id, sid, src);
                return jsonOk(res, { accepted: true, sid }, '问题已收到');
            }
            const slot = Math.min(MAX_ESP_BUTTONS, Math.max(0, Number(req.query.slot) || 0));
            const ms = Math.min(60000, Math.max(0, Number(req.query.ms) || 0));
            const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
            const name = `${safeId}_${Date.now()}_${slot}.wav`;
            try {
                fs.writeFileSync(path.join(espAudioDir, name), buf);
            } catch (error) {
                console.error('[esp] 录音写入失败:', error.message);
                return jsonFail(res, '录音保存失败');
            }
            // 只保留本设备最近 N 条；清理失败不影响本次上传。
            try {
                const files = fs.readdirSync(espAudioDir)
                    .filter((n) => n.startsWith(`${safeId}_`) && ESP_AUDIO_FILE_RE.test(n))
                    .map((n) => ({ n, t: Number(n.slice(safeId.length + 1).split('_')[0]) || 0 }))
                    .sort((a, b) => b.t - a.t);
                for (const item of files.slice(ESP_AUDIO_KEEP)) {
                    fs.unlinkSync(path.join(espAudioDir, item.n));
                }
            } catch (_) { /* 忽略清理错误 */ }
            // oled-9.39：把固件上传时带上的真实墙钟时长写进索引，列表直接显示，
            // 不再按单声道从文件大小反推（双声道会被算成 2 倍）。转发成功时保留该字段。
            {
                const index = readAudioIndex();
                const prev = index[`${safeId}/${name}`] || {};
                index[`${safeId}/${name}`] = Object.assign(prev, { ms, ts: nowMs() });
                writeAudioIndex(index);
            }
            // 录音只落 aliyun 本地（datas/esp_audio/），不做任何 yuntu 镜像。
            console.log(`[esp] ${id} 录音已上传：${name}（${buf.length} 字节 / ${ms}ms）`);
            // 企业微信推送：固定用已备案 HTTPS 域名的留言页短链，绝不依赖请求 Host（避免 127.0.0.1）。
            if (wecomPush && wecomPush.hasTarget && wecomPush.hasTarget(id)) {
                const machine = readMachines()[id];
                const code = wecomPush.codeForDevice(id);
                const pageUrl = code
                    ? `${process.env.WECOM_PUBLIC_BASE || 'https://www.potatokid.cn'}/m/${code}`
                    : '';
                Promise.resolve(wecomPush.notifyRecording({
                    deviceId: id,
                    ms,
                    pageUrl,
                    name: (machine && (machine.displayName || machine.name)) || id,
                })).catch((err) => console.warn('[wecom] 推送异常:', err.message));
            }
            return jsonOk(res, { name, size: buf.length, ms }, '录音已收到');
        });

    // 录音列表：优先从 yuntu 取（带 7 天签名直链），取不到再回落到本地兜底目录。
    app.get('/api/admin/machines/:id/esp/audio', requireAdmin, async (req, res) => {
        const id = safeDeviceId(req.params.id);
        const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
        const deleted = readAudioDeleted();
        const localFiles = () => {
            let names = [];
            try { names = fs.readdirSync(espAudioDir); } catch (_) { names = []; }
            return names
                .filter((n) => n.startsWith(`${safeId}_`) && ESP_AUDIO_FILE_RE.test(n)
                    && !deleted[`${safeId}/${n}`])
                .map((n) => {
                    const rest = n.slice(safeId.length + 1, -4);
                    const [ts, slot] = rest.split('_');
                    let size = 0;
                    try { size = fs.statSync(path.join(espAudioDir, n)).size; } catch (_) { /* 已删除 */ }
                    return {
                        name: n,
                        ts: Number(ts) || 0,
                        slot: Number(slot) || 0,
                        size,
                        ms: audioMsFor(safeId, n, size, path.join(espAudioDir, n)),
                        url: `/api/admin/esp/audio/${encodeURIComponent(n)}`,
                    };
                })
                .sort((a, b) => b.ts - a.ts)
                .slice(0, ESP_AUDIO_KEEP);
        };
        let files = [];
        try {
            const items = await yuntuListAudio(`esp_audio/${safeId}/`, ESP_AUDIO_KEEP);
            files = items
                .map((item) => {
                    const name = String(item.name || '');
                    if (!ESP_AUDIO_FILE_RE.test(name)) return null;
                    if (deleted[`${safeId}/${name}`]) return null;
                    const rest = name.slice(safeId.length + 1, -4);
                    const [ts, slot] = rest.split('_');
                    const size = Number(item.size) || 0;
                    return {
                        name,
                        ts: Number(ts) || Date.parse(item.createdAt) || 0,
                        slot: Number(slot) || 0,
                        size,
                        ms: audioMsFor(safeId, name, size),
                        url: yuntuAudioUrl(item.id),
                        remote: true,
                    };
                })
                .filter(Boolean)
                .sort((a, b) => b.ts - a.ts)
                .slice(0, ESP_AUDIO_KEEP);
        } catch (error) {
            console.warn('[esp] 读取 yuntu 录音列表失败，回落本地:', error.message);
        }
        if (!files.length) files = localFiles();
        return jsonOk(res, { deviceId: id, files });
    });

    // 后台：删除一条录音（软删除墓碑 + 删本地副本）。yuntu 文件不主动删，
    // 由墓碑从所有列表过滤，避免误删别的索引仍在引用的同一对象。
    app.delete('/api/admin/machines/:id/esp/audio/:name', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        const name = String(req.params.name || '');
        if (!id || !ESP_AUDIO_FILE_RE.test(name)) return jsonFail(res, '录音文件名无效');
        const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
        if (!name.startsWith(`${safeId}_`)) return jsonFail(res, '录音不属于该设备');
        const deleted = readAudioDeleted();
        deleted[`${safeId}/${name}`] = nowMs();
        writeAudioDeleted(deleted);
        try { fs.unlinkSync(path.join(espAudioDir, name)); } catch (_) { /* 可能已转发到 yuntu */ }
        return jsonOk(res, { name }, '已删除');
    });

    // 设备侧：本机录音列表（文本行 name|ts|ms|size|url），供设备上「录音列表」按键浏览/回放。
    app.get('/api/device/esp/audio/list', async (req, res) => {
        const id = safeDeviceId(req.query.deviceId);
        const machine = espMachineOrFail(req, res, id);
        if (!machine) return undefined;
        const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
        const deleted = readAudioDeleted();
        let files = [];
        try {
            const items = await yuntuListAudio(`esp_audio/${safeId}/`, ESP_AUDIO_KEEP);
            files = items
                .map((item) => {
                    const name = String(item.name || '');
                    if (!ESP_AUDIO_FILE_RE.test(name)) return null;
                    if (deleted[`${safeId}/${name}`]) return null;
                    const size = Number(item.size) || 0;
                    return {
                        name,
                        ts: Number(name.slice(safeId.length + 1).split('_')[0]) || Date.parse(item.createdAt) || 0,
                        ms: audioMsFor(safeId, name, size),
                        size,
                        url: yuntuAudioUrl(item.id) || `/api/device/esp/audio/file?deviceId=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}`,
                    };
                })
                .filter(Boolean);
        } catch (_) { /* 回落本地 */ }
        if (!files.length) {
            let names = [];
            try { names = fs.readdirSync(espAudioDir); } catch (_) { names = []; }
            files = names
                .filter((n) => n.startsWith(`${safeId}_`) && ESP_AUDIO_FILE_RE.test(n)
                    && !deleted[`${safeId}/${n}`])
                .map((n) => {
                    let size = 0;
                    try { size = fs.statSync(path.join(espAudioDir, n)).size; } catch (_) { /* 已删除 */ }
                    return {
                        name: n,
                        ts: Number(n.slice(safeId.length + 1).split('_')[0]) || 0,
                        ms: audioMsFor(safeId, n, size, path.join(espAudioDir, n)),
                        size,
                        url: `/api/device/esp/audio/file?deviceId=${encodeURIComponent(id)}&name=${encodeURIComponent(n)}`,
                    };
                });
        }
        files.sort((a, b) => b.ts - a.ts);
        files = files.slice(0, 10);
        if (String(req.query.format || '') === 'text') {
            const lines = files.map((f) => [f.name, f.ts, f.ms, f.size, f.url].join('|'));
            return res.type('text/plain; charset=utf-8').send(lines.length ? `${lines.join('\n')}\n` : '');
        }
        return jsonOk(res, { files });
    });

    // 设备侧：下载本机录音（仅允许该设备自己的文件名）。
    app.get('/api/device/esp/audio/file', (req, res) => {
        const id = safeDeviceId(req.query.deviceId);
        const name = String(req.query.name || '');
        const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
        if (!id || !ESP_AUDIO_FILE_RE.test(name) || !name.startsWith(`${safeId}_`)) {
            return res.status(404).end();
        }
        // 微信推送链接带 7 天 HMAC 签名；设备原请求不带 exp/sig，行为保持不变。
        const exp = Number(req.query.exp) || 0;
        const sig = String(req.query.sig || '');
        if (exp || sig) {
            const expected = crypto.createHmac('sha256', secret)
                .update(`${id}.${name}.${exp}`).digest('hex').slice(0, 32);
            const a = Buffer.from(sig), b = Buffer.from(expected);
            if (!exp || exp < Date.now() || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
                return res.status(403).end();
            }
        }
        const file = path.join(espAudioDir, name);
        if (!fs.existsSync(file)) return res.status(404).end();
        res.setHeader('Cache-Control', 'no-store');
        setAudioContentType(res, file);
        return res.sendFile(file);
    });


    // 试听：<audio> 同源请求会自动带上后台会话 cookie，直接用 requireAdmin 保护。
    app.get('/api/admin/esp/audio/:name', requireAdmin, (req, res) => {
        const name = String(req.params.name || '');
        if (!ESP_AUDIO_FILE_RE.test(name)) return res.status(404).end();
        const file = path.join(espAudioDir, name);
        if (!fs.existsSync(file)) return res.status(404).end();
        res.setHeader('Cache-Control', 'no-store');
        setAudioContentType(res, file);
        return res.sendFile(file);
    });

    // ------------------------------------------------------------ ESP 语音播放
    //
    // 后台把一段 PCM WAV（上传，或直接复用刚录的音）排进该设备的播放队列；
    // 设备每 5 秒问一次，取到任务后下载播放，播完回报 done。队列与文件都在 datas/esp_speech。
    const espSpeechDir = path.join(datasDir, 'esp_speech');
    fs.mkdirSync(espSpeechDir, { recursive: true });
    const espSpeechJobsFile = path.join(espSpeechDir, 'jobs.json');
    const ESP_SPEECH_KEEP = 5;                 // 每台设备最多排队条数
    const ESP_SPEECH_TTL_MS = 10 * 60 * 1000;  // 没被取走就过期，避免设备离线时无限堆积
    const ESP_SPEECH_FILE_RE = /^speech_[a-f0-9]{12}\.(wav|mp3)$/;

    /** 生成一段 PCM WAV 测试音（16kHz 单声道 16bit），用来排查接线。 */
    function makeToneWav(ms, hz, volume) {
        const rate = 16000;
        const samples = Math.max(1, Math.round(rate * ms / 1000));
        const dataSize = samples * 2;
        const buf = Buffer.alloc(44 + dataSize);
        buf.write('RIFF', 0, 'ascii');
        buf.writeUInt32LE(36 + dataSize, 4);
        buf.write('WAVE', 8, 'ascii');
        buf.write('fmt ', 12, 'ascii');
        buf.writeUInt32LE(16, 16);
        buf.writeUInt16LE(1, 20);
        buf.writeUInt16LE(1, 22);
        buf.writeUInt32LE(rate, 24);
        buf.writeUInt32LE(rate * 2, 28);
        buf.writeUInt16LE(2, 32);
        buf.writeUInt16LE(16, 34);
        buf.write('data', 36, 'ascii');
        buf.writeUInt32LE(dataSize, 40);
        const amp = Math.round(32767 * Math.max(0.05, Math.min(1, volume || 0.3)));
        const fade = rate * 0.02;
        for (let i = 0; i < samples; i++) {
            const edge = Math.min(i, samples - 1 - i) / fade;
            const gain = Math.min(1, Math.max(0, edge));
            buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * hz * i / rate) * amp * gain), 44 + i * 2);
        }
        return buf;
    }

    function readSpeechJobs() {
        const raw = readJson(espSpeechJobsFile, {});
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    }

    function writeSpeechJobs(jobs) {
        writeJson(espSpeechJobsFile, jobs);
    }

    /** 从队列移除一条任务并删文件；返回被移除的任务。 */
    function dropSpeechJob(jobs, deviceId, jobId) {
        const list = Array.isArray(jobs[deviceId]) ? jobs[deviceId] : [];
        const job = list.find((item) => item.id === jobId) || null;
        if (job && ESP_SPEECH_FILE_RE.test(job.file)) {
            try {
                fs.rmSync(path.join(espSpeechDir, job.file), { force: true });
            } catch (_) { /* 忽略删除失败 */ }
        }
        jobs[deviceId] = list.filter((item) => item.id !== jobId);
        if (!jobs[deviceId].length) delete jobs[deviceId];
        return job;
    }

    // 后台：上传任意音频（mp3/m4a/flac/ogg/MIDI…）自动转成 PCM16 WAV 后写成一条「新留言」
    // 进持久收件箱，设备心跳后按留言机制播放（不会重复播）。
    // ?rec=<录音文件名> / ?inbox=<留言 id> / ?tone=1 仍是原来的即时播放队列（重播用）。
    // oled-7.45：上传统一转 MP3（96kbps/44.1kHz/mono），?rate/?ch 参数保留兼容但后端忽略。
    app.post('/api/admin/machines/:id/esp/speech', requireAdmin,
        express.raw({ type: ['audio/wav', 'audio/*', 'application/octet-stream'], limit: '100mb' }),
        async (req, res) => {
            const id = safeDeviceId(req.params.id);
            if (!id) return jsonFail(res, '设备 id 无效');
            const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
            const jobs = readSpeechJobs();
            // 顺手清掉过期的旧任务。
            for (const key of Object.keys(jobs)) {
                for (const job of [...(jobs[key] || [])]) {
                    if (nowMs() - (Number(job.createdAt) || 0) > ESP_SPEECH_TTL_MS) {
                        dropSpeechJob(jobs, key, job.id);
                    }
                }
            }
            const recName = String(req.query.rec || '');
            const inboxId = String(req.query.inbox || '');
            let skipTranscode = false;
            let buf = Buffer.isBuffer(req.body) ? req.body : null;
            let label = String(req.query.name || '').trim().replace(/[|\r\n]/g, ' ').slice(0, 40) || '语音';
            let fileUrl = '';
            if (String(req.query.tone || '') === '1') {
                buf = makeToneWav(1200, 880, 0.45);
                label = '测试音';
            } else if (recName) {
                if (!ESP_AUDIO_FILE_RE.test(recName)) return jsonFail(res, '录音文件名无效');
                // 录音本身已在 yuntu：直接签直链，不再本地存一份。
                const recId = await findRecordingId(safeId, recName);
                if (recId) fileUrl = yuntuAudioUrl(recId);
                if (!fileUrl) {
                    const src = path.join(espAudioDir, recName);
                    if (!fs.existsSync(src)) return jsonFail(res, '录音已不存在');
                    buf = fs.readFileSync(src);
                }
                label = '录音回放';
            } else if (inboxId) {
                if (!/^[a-f0-9]{12}$/.test(inboxId)) return jsonFail(res, '留言 id 无效');
                const item = espInboxListFor(id).find((it) => it.id === inboxId);
                if (!item) return jsonFail(res, '留言不存在');
                if (item.fileUrl) fileUrl = item.fileUrl;
                else {
                    if (!ESP_INBOX_FILE_RE.test(item.file || '')) return jsonFail(res, '留言文件无效');
                    const src = path.join(espInboxDir, item.file);
                    if (!fs.existsSync(src)) return jsonFail(res, '留言文件不存在');
                    buf = fs.readFileSync(src);
                }
                label = String(item.name || '留言回放').slice(0, 40);
                skipTranscode = true; // 收件箱里已经是固件可播的 PCM16 WAV
            }
            let audioInfo = null;
            if (!fileUrl && !skipTranscode) {
                if (!buf || buf.length < 20) return jsonFail(res, '音频数据为空或过短');
                // MIDI 文件本身可以很小（几十字节的短曲），不要用 WAV 的最小长度误拒。
                const midiUpload = buf.toString('ascii', 0, 4) === 'MThd' || /\.(mid|midi)$/i.test(label);
                if (!midiUpload && buf.length < 200) return jsonFail(res, '音频数据为空或过短');
                if (buf.length > 100 * 1024 * 1024) return jsonFail(res, '音频文件过大（上限 100MB）');
                try {
                    audioInfo = await prepareEspAudio(buf, {
                        name: label,
                        rate: String(req.query.rate || '44100'),
                        channels: String(req.query.ch || '1'),
                    });
                    buf = audioInfo.buf;
                    if (audioInfo.via !== 'passthrough') {
                        console.log(`[esp] 音频转码 ${label || '上传'} → ${audioInfo.rate}Hz/${audioInfo.channels}ch via ${audioInfo.via}`);
                    }
                } catch (error) {
                    return jsonFail(res, `音频处理失败：${error.message}`);
                }
                if (!isEspPlayable(buf)) return jsonFail(res, '转码结果固件无法播放');
            }
            // 后台上传（非测试音/录音回放/留言回放）不再进临时队列，写成一条持久留言。
            if (!recName && !inboxId && String(req.query.tone || '') !== '1') {
                try {
                    const saved = await appendInboxMessage(id, buf, {
                        name: label,
                        from: (req.adminUser && req.adminUser.name) || '管理员',
                        rate: audioInfo ? audioInfo.rate : 0,
                        channels: audioInfo ? audioInfo.channels : 0,
                        via: audioInfo ? audioInfo.via : '',
                        durationMs: audioInfo ? audioInfo.durationMs : 0,
                        ext: 'mp3',
                    });
                    return jsonOk(res, {
                        id: saved.id,
                        size: buf.length,
                        rate: audioInfo ? audioInfo.rate : 0,
                        channels: audioInfo ? audioInfo.channels : 0,
                        via: audioInfo ? audioInfo.via : '',
                        unread: saved.unread,
                    }, '已作为新留言发送');
                } catch (error) {
                    return jsonFail(res, `留言保存失败：${error.message}`);
                }
            }
            const jobId = crypto.randomBytes(6).toString('hex');
            const file = `speech_${jobId}.mp3`;
            let localFile = '';
            if (!fileUrl && buf) {
                try {
                    fs.writeFileSync(path.join(espSpeechDir, file), buf);
                    localFile = file;
                } catch (error) {
                    return jsonFail(res, `保存失败：${error.message}`);
                }
                // 能上 yuntu 就上，设备直连下载比走隧道快得多。
                if (forward && readYuntuConfig().audioEnabled) {
                    try {
                        const result = await forward.mirrorAndWait(
                            path.join(espSpeechDir, file), `esp_speech/${safeId}/${file}`);
                        if (result && result.id) {
                            fileUrl = yuntuAudioUrl(result.id);
                            try { fs.rmSync(path.join(espSpeechDir, file), { force: true }); } catch (_) { /* 已删 */ }
                            localFile = '';
                        }
                    } catch (error) {
                        console.warn('[esp] 语音转发 yuntu 失败，保留本地副本:', error.message);
                    }
                }
            }
            const list = Array.isArray(jobs[id]) ? jobs[id] : [];
            list.push({
                id: jobId,
                file: localFile,
                fileUrl,
                name: label,
                size: buf ? buf.length : 0,
                rate: audioInfo ? audioInfo.rate : 0,
                channels: audioInfo ? audioInfo.channels : 0,
                via: audioInfo ? audioInfo.via : '',
                createdAt: nowMs(),
                state: 'queued',
                updatedAt: nowMs(),
            });
            // 超上限先丢最旧的（含文件）。
            while (list.length > ESP_SPEECH_KEEP) {
                const old = list.shift();
                if (old && ESP_SPEECH_FILE_RE.test(old.file || '')) {
                    try { fs.rmSync(path.join(espSpeechDir, old.file), { force: true }); } catch (_) { /* 忽略 */ }
                }
            }
            jobs[id] = list;
            writeSpeechJobs(jobs);
            console.log(`[esp] ${id} 语音已排队：${jobId}（${fileUrl ? 'yuntu' : '本地'}）`);
            return jsonOk(res, {
                id: jobId,
                size: buf ? buf.length : 0,
                rate: audioInfo ? audioInfo.rate : 0,
                channels: audioInfo ? audioInfo.channels : 0,
                via: audioInfo ? audioInfo.via : '',
                queued: list.length,
            }, '已加入播放队列');
        });

    // ------------------------------------------------------------ ESP 上传转码任务（可视进度）
    // 后台上传音频→转码→写留言改成异步任务：POST 立刻返回 taskId，前端 XHR 拿上传百分比，
    // 上传完成后轮询下面的进度接口拿阶段。任务只在内存，进程重启即失效（前端会提示重试）。
    const ESP_CONVERT_TTL_MS = 30 * 60 * 1000;
    const espConvertTasks = new Map();

    function getConvertTask(taskId) {
        const t = espConvertTasks.get(taskId);
        if (!t) return null;
        if (nowMs() - t.createdAt > ESP_CONVERT_TTL_MS) {
            espConvertTasks.delete(taskId);
            return null;
        }
        return t;
    }

    function setConvertTask(taskId, patch) {
        const t = espConvertTasks.get(taskId);
        if (!t) return;
        Object.assign(t, patch, { updatedAt: nowMs() });
    }

    /** 后台上传并写留言的异步流程；阶段写进任务表供前端轮询。 */
    async function runEspUploadTask(taskId, id, buf, meta) {
        try {
            setConvertTask(taskId, { state: 'running', phase: '正在转码', progress: 20 });
            const audioInfo = await prepareEspAudio(buf, {
                name: meta.name, rate: meta.rate, channels: meta.channels,
            });
            if (!isEspPlayable(audioInfo.buf)) throw new Error('转码结果固件无法播放');
            setConvertTask(taskId, { state: 'running', phase: '正在写入留言', progress: 80 });
            const saved = await appendInboxMessage(id, audioInfo.buf, {
                name: meta.name,
                from: meta.from,
                rate: audioInfo.rate,
                channels: audioInfo.channels,
                via: audioInfo.via,
                durationMs: audioInfo.durationMs,
                ext: 'mp3',
            });
            setConvertTask(taskId, {
                state: 'done', phase: '完成', progress: 100,
                result: {
                    id: saved.id,
                    size: audioInfo.buf.length,
                    rate: audioInfo.rate,
                    channels: audioInfo.channels,
                    via: audioInfo.via,
                    durationMs: audioInfo.durationMs,
                    unread: saved.unread,
                },
            });
        } catch (error) {
            console.warn('[esp] 上传转码任务失败:', error.message);
            setConvertTask(taskId, { state: 'failed', phase: '失败', error: error.message });
        }
    }

    // 后台：上传音频（任意格式）→ 立即返回 taskId → 后台转码写成新留言。
    app.post('/api/admin/machines/:id/esp/upload', requireAdmin,
        express.raw({ type: ['audio/wav', 'audio/*', 'application/octet-stream'], limit: '100mb' }),
        (req, res) => {
            const id = safeDeviceId(req.params.id);
            if (!id) return jsonFail(res, '设备 id 无效');
            const buf = Buffer.isBuffer(req.body) ? req.body : null;
            if (!buf || buf.length < 20) return jsonFail(res, '音频数据为空或过短');
            const midiUpload = buf.toString('ascii', 0, 4) === 'MThd'
                || /\.(mid|midi)$/i.test(String(req.query.name || ''));
            if (!midiUpload && buf.length < 200) return jsonFail(res, '音频数据为空或过短');
            if (buf.length > 100 * 1024 * 1024) return jsonFail(res, '音频文件过大（上限 100MB）');

            const taskId = crypto.randomBytes(6).toString('hex');
            espConvertTasks.set(taskId, {
                id: taskId,
                deviceId: id,
                state: 'queued',
                phase: '已接收，等待转码',
                progress: 0,
                name: String(req.query.name || '').trim().replace(/[|\r\n]/g, ' ').slice(0, 40) || '语音',
                error: '',
                result: null,
                createdAt: nowMs(),
                updatedAt: nowMs(),
            });
            // 先回包，再后台跑；前端此时已拿到上传 100% 的进度。
            jsonOk(res, { taskId, size: buf.length }, '文件已接收');
            setImmediate(() => runEspUploadTask(taskId, id, buf, {
                name: espConvertTasks.get(taskId).name,
                from: (req.adminUser && req.adminUser.name) || '管理员',
                rate: String(req.query.rate || '44100'),
                channels: String(req.query.ch || '1'),
            }));
            return undefined;
        });

    // 后台：查询上传转码任务进度。
    app.get('/api/admin/machines/:id/esp/upload/:taskId', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        if (!id) return jsonFail(res, '设备 id 无效');
        const taskId = String(req.params.taskId || '');
        const task = getConvertTask(taskId);
        if (!task || task.deviceId !== id) return jsonFail(res, '任务不存在或已过期');
        return jsonOk(res, {
            id: task.id,
            state: task.state,
            phase: task.phase,
            progress: task.progress,
            error: task.error || '',
            result: task.result || null,
        });
    });

    // 设备：取当前待播放任务；文本格式 `id|url`，没有任务时返回空。
    app.get('/api/device/esp/speech', (req, res) => {
        const id = safeDeviceId(req.query.deviceId);
        const machine = espMachineOrFail(req, res, id);
        if (!machine) return undefined;
        const jobs = readSpeechJobs();
        const list = (Array.isArray(jobs[id]) ? jobs[id] : [])
            .filter((job) => nowMs() - (Number(job.createdAt) || 0) <= ESP_SPEECH_TTL_MS);
        if (list.length) jobs[id] = list;
        else delete jobs[id];
        writeSpeechJobs(jobs);
        if (!list.length) return res.type('text/plain; charset=utf-8').send('');
        const job = list[0];
        // 设备来取任务就算开始下载，后台据此显示「下载中」；播放时设备再单独回报。
        if (job.state !== 'fetching' && job.state !== 'playing') {
            job.state = 'fetching';
            job.updatedAt = nowMs();
            writeSpeechJobs(jobs);
        }
        // 有 yuntu 直链就下发绝对地址（设备直连更快）；否则用本地兜底路径。
        let url = (job.fileUrl && /^https?:\/\//i.test(job.fileUrl))
            ? job.fileUrl
            : `/api/device/esp/speech/file?id=${encodeURIComponent(job.id)}`
                + `&deviceId=${encodeURIComponent(id)}`;
        // 提醒/闹钟标记随 URL 下发（query 参数）。旧固件直接 GET（服务端忽略未知参数），
        // 新固件从 URL 解析出闹钟态与停止方式。不扩展 `id|url` 文本格式，保证向后兼容。
        if (job.reminder) {
            const mark = `rem=${encodeURIComponent(job.reminder.kind || '')}`
                + `&sm=${encodeURIComponent(job.reminder.stopMode || 'any_key')}`
                + `&rid=${encodeURIComponent(job.reminder.id || '')}`;
            url += (url.indexOf('?') >= 0 ? '&' : '?') + mark;
        }
        if (String(req.query.format || '') === 'text') {
            return res.type('text/plain; charset=utf-8').send(`${job.id}|${url}`);
        }
        return jsonOk(res, { id: job.id, name: job.name, size: job.size, url });
    });

    // 设备：下载任务音频。
    app.get('/api/device/esp/speech/file', (req, res) => {
        const id = safeDeviceId(req.query.deviceId);
        const jobId = String(req.query.id || '');
        if (!id || !/^[a-f0-9]{12}$/.test(jobId)) return res.status(404).end();
        const jobs = readSpeechJobs();
        const job = (jobs[id] || []).find((item) => item.id === jobId);
        if (!job || !ESP_SPEECH_FILE_RE.test(job.file)) return res.status(404).end();
        const file = path.join(espSpeechDir, job.file);
        if (!fs.existsSync(file)) return res.status(404).end();
        res.setHeader('Cache-Control', 'no-store');
        setAudioContentType(res, file);
        return res.sendFile(file);
    });

    // 设备：播放结束（无论成功与否）回报，服务端删除任务，避免反复播放。
    app.post('/api/device/esp/speech/done', (req, res) => {
        const body = req.body || {};
        const id = safeDeviceId(body.deviceId);
        const jobId = String(body.id || '');
        if (!id || !jobId) return jsonFail(res, '参数不完整');
        const jobs = readSpeechJobs();
        const job = dropSpeechJob(jobs, id, jobId);
        writeSpeechJobs(jobs);
        console.log(`[esp] ${id} 播放结束 id=${jobId} ok=${body.ok === true}`);
        return jsonOk(res, { removed: !!job });
    });

    // 设备：开始真正放音时回报，后台据此把「下载中」切成「播放中」。
    app.post('/api/device/esp/speech/status', (req, res) => {
        const body = req.body || {};
        const id = safeDeviceId(body.deviceId);
        const jobId = String(body.id || '');
        if (!id || !jobId) return jsonFail(res, '参数不完整');
        const jobs = readSpeechJobs();
        const job = (jobs[id] || []).find((item) => item.id === jobId);
        if (job) {
            job.state = body.state === 'playing' ? 'playing' : 'fetching';
            job.updatedAt = nowMs();
            writeSpeechJobs(jobs);
        }
        return jsonOk(res, { found: !!job });
    });

    // 后台：看当前播放任务与阶段（排队 / 下载中 / 播放中），用于面板状态提示。
    app.get('/api/admin/machines/:id/esp/speech', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        if (!id) return jsonFail(res, '设备 id 无效');
        const jobs = readSpeechJobs();
        const list = (Array.isArray(jobs[id]) ? jobs[id] : [])
            .filter((job) => nowMs() - (Number(job.createdAt) || 0) <= ESP_SPEECH_TTL_MS);
        const job = list[0] || null;
        return jsonOk(res, {
            job: job ? { id: job.id, name: job.name, size: job.size, state: job.state || 'queued' } : null,
            pending: list.length,
        });
    });

    // ============================================================ 提醒与闹钟（2026-12-15）
    // 独立于「智能」自动化，用专门的 reminders 模块管理定时提醒/闹钟。
    // 触发时合成「TTS+铃声+停顿」序列，入现有 speech 队列，设备照旧取走播放。
    const reminderStore = createRemindersStore({
        adminDir,
        readJson,
        writeJson,
        log: (m) => console.log(m),
    });

    // ffmpeg 执行器：与 ai_reply 同一套工具路径。
    const reminderFfmpeg = process.env.PK_ES_FFMPEG
        || (fs.existsSync('/opt/pk-audio-tools/bin/ffmpeg') ? '/opt/pk-audio-tools/bin/ffmpeg' : 'ffmpeg');
    let reminderSeq = Promise.resolve();
    function runReminderFfmpeg(args) {
        const child = require('child_process').spawn(reminderFfmpeg, args, {
            stdio: ['ignore', 'ignore', 'pipe'],
            env: { ...process.env, LD_LIBRARY_PATH: ['/opt/pk-audio-tools/lib', process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') },
        });
        return new Promise((resolve, reject) => {
            let err = '', settled = false;
            const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 60000);
            child.stderr.on('data', (b) => { err = (err + b.toString()).slice(-1000); });
            const done = (e) => { if (settled) return; settled = true; clearTimeout(timer); e ? reject(e) : resolve(); };
            child.on('error', done);
            child.on('close', (code) => done(code === 0 ? null : new Error('ffmpeg: ' + err)));
        });
    }

    /** 把合成好的 mp3 入 speech 队列（重命名成规范文件名），能上 yuntu 就上。 */
    async function enqueueReminderAudio(deviceId, mp3File, label, meta) {
        const jobId = require('crypto').randomBytes(6).toString('hex');
        const file = `speech_${jobId}.mp3`;
        const dest = path.join(espSpeechDir, file);
        fs.copyFileSync(mp3File, dest);
        let fileUrl = '';
        if (forward && readYuntuConfig().audioEnabled) {
            try {
                const result = await forward.mirrorAndWait(dest, `esp_speech/${deviceId}/${file}`);
                if (result && result.id) {
                    fileUrl = yuntuAudioUrl(result.id);
                    try { fs.rmSync(dest, { force: true }); } catch (_) {}
                }
            } catch (error) {
                console.warn('[reminders] 转发 yuntu 失败，保留本地副本:', error.message);
            }
        }
        const jobs = readSpeechJobs();
        const list = Array.isArray(jobs[deviceId]) ? jobs[deviceId] : [];
        const job = {
            id: jobId,
            file: fileUrl ? '' : file,
            fileUrl,
            name: String(label || '提醒').slice(0, 40),
            size: fs.existsSync(dest) ? fs.statSync(dest).size : 0,
            rate: 44100,
            channels: 1,
            via: 'reminder',
            createdAt: nowMs(),
            state: 'queued',
            updatedAt: nowMs(),
            // 闹钟/提醒标记 + 停止方式 + 来源 id，固件据此进闹钟态/停止逻辑。
            reminder: meta || null,
        };
        list.push(job);
        while (list.length > ESP_SPEECH_KEEP) {
            const old = list.shift();
            if (old && ESP_SPEECH_FILE_RE.test(old.file || '')) {
                try { fs.rmSync(path.join(espSpeechDir, old.file), { force: true }); } catch (_) {}
            }
        }
        jobs[deviceId] = list;
        writeSpeechJobs(jobs);
        return job;
    }

    /** 触发一条提醒/闹钟：合成序列 → 入队 → 记结果。串行化避免多条同时触发抢 ffmpeg。 */
    function fireReminder(item, opts = {}) {
        const spec = reminderStore.playSpec(item);
        const run = reminderSeq.then(async () => {
            const built = await buildReminderSequence(spec, {
                outDir: espSpeechDir,
                tts: async (text, lang) => aiReply.speak(text, lang),
                ringResolver: (ringId) => {
                    const hit = ['alarm', 'reminder']
                        .map((k) => reminderStore.ringList(k).find((r) => r.id === ringId))
                        .find(Boolean);
                    if (!hit) return null;
                    // 铃声库音频存 datas/admin/reminders/rings/
                    const f = path.join(adminDir, 'reminders', 'rings', path.basename(hit.url || ''));
                    return { file: fs.existsSync(f) ? f : '', url: hit.url };
                },
                runFfmpeg: runReminderFfmpeg,
                log: (m) => console.log(m),
            });
            if (built.error || !built.file) {
                reminderStore.writeResult(item.id, { ok: false });
                const err = new Error(built.error || '合成无输出');
                console.error(`[reminders] 触发「${item.name}」失败：${err.message}`);
                throw err;   // 让试播接口如实返回失败；定时触发已被 tick 的 .catch 兜底
            }
            const device = item.deviceId || '';
            if (!device) {
                reminderStore.writeResult(item.id, { ok: false });
                console.error(`[reminders] 「${item.name}」未绑定设备，跳过播放`);
                try { fs.rmSync(built.file, { force: true }); } catch (_) {}
                return;
            }
            await enqueueReminderAudio(device, built.file, item.name, {
                id: item.id,
                kind: item.kind,
                stopMode: spec.stopMode,
                durationMs: built.durationMs,
            });
            try { fs.rmSync(built.file, { force: true }); } catch (_) {}
            reminderStore.writeResult(item.id, { ok: true, trial: opts.trial === true });
            console.log(`[reminders] 触发「${item.name}」→ ${device}（${item.kind}/${spec.stopMode}）`);
        });
        reminderSeq = run.catch((e) => console.error('[reminders] 触发异常:', e.message));
        return run;
    }

    // 每分钟扫一次到期条目（分钟 key 去重在 store.shouldFire 内）。
    const firedKeys = new Map();
    const reminderTick = setInterval(() => {
        try {
            const now = new Date();
            const key = `${require('./reminders').dateKeyOf(now)} ${require('./reminders').clockKey(now)}`;
            for (const item of reminderStore.due(now)) {
                if (firedKeys.get(item.id) === key) continue;
                firedKeys.set(item.id, key);
                fireReminder(item).catch(() => {});
            }
            // 清掉过期 key，防止 map 无限增长
            if (firedKeys.size > 500) firedKeys.clear();
        } catch (e) {
            console.error('[reminders] tick 失败:', e.message);
        }
    }, 30 * 1000);
    if (reminderTick.unref) reminderTick.unref();

    // ---- 管理 API ----
    app.get('/api/admin/reminders', requireAdmin, (req, res) => {
        return jsonOk(res, {
            reminders: reminderStore.list(),
            settings: reminderStore.getSettings(),
            rings: { alarm: reminderStore.ringList('alarm'), reminder: reminderStore.ringList('reminder') },
        });
    });
    app.post('/api/admin/reminders', requireAdmin, (req, res) => {
        try { return jsonOk(res, reminderStore.create(req.body || {}), '已创建'); }
        catch (e) { return jsonFail(res, e.message); }
    });
    app.put('/api/admin/reminders/:id', requireAdmin, (req, res) => {
        try { return jsonOk(res, reminderStore.update(String(req.params.id), req.body || {}), '已保存'); }
        catch (e) { return jsonFail(res, e.message); }
    });
    app.delete('/api/admin/reminders/:id', requireAdmin, (req, res) => {
        try { return jsonOk(res, reminderStore.remove(String(req.params.id)), '已删除'); }
        catch (e) { return jsonFail(res, e.message); }
    });
    app.patch('/api/admin/reminders/:id/enabled', requireAdmin, (req, res) => {
        try { return jsonOk(res, reminderStore.setEnabled(String(req.params.id), (req.body || {}).enabled), '已更新'); }
        catch (e) { return jsonFail(res, e.message); }
    });
    app.post('/api/admin/reminders/:id/skip', requireAdmin, (req, res) => {
        try { return jsonOk(res, reminderStore.skipOnce(String(req.params.id)), '已跳过本次'); }
        catch (e) { return jsonFail(res, e.message); }
    });
    app.post('/api/admin/reminders/:id/try', requireAdmin, async (req, res) => {
        const item = reminderStore.find(String(req.params.id));
        if (!item) return jsonFail(res, '提醒/闹钟不存在');
        if (!item.deviceId) return jsonFail(res, '该条目未绑定设备，无法试播');
        try { await fireReminder(item, { trial: true }); return jsonOk(res, { ok: true }, '已加入播放队列'); }
        catch (e) { return jsonFail(res, e.message); }
    });
    app.put('/api/admin/reminders/settings', requireAdmin, (req, res) => {
        try { return jsonOk(res, reminderStore.setSettings(req.body || {}), '已保存'); }
        catch (e) { return jsonFail(res, e.message); }
    });

    // ---- 铃声库上传/下载/删除（alarm / reminder 两组）----
    const reminderRingUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
    const reminderRingDir = path.join(adminDir, 'reminders', 'rings');
    fs.mkdirSync(reminderRingDir, { recursive: true });
    app.post('/api/admin/reminders/rings/:kind', requireAdmin, reminderRingUpload.single('file'),
        async (req, res) => {
            const kind = String(req.params.kind || '');
            if (!['alarm', 'reminder'].includes(kind)) return jsonFail(res, '铃声分组无效');
            if (!req.file || !req.file.buffer) return jsonFail(res, '缺少音频文件');
            try {
                const prepared = await prepareEspAudio(req.file.buffer, { name: '铃声' });
                const ringName = String(req.query.name || req.file.originalname || '铃声').slice(0, 40);
                // 同名同内容只保留一条：防止连点/多标签页重复上传生成一堆相同铃声。
                const sha = crypto.createHash('sha256').update(prepared.buf).digest('hex');
                const dup = reminderStore.ringList(kind).find((r) => {
                    if (String(r.name || '') !== ringName || !r.url) return false;
                    const oldFile = path.join(reminderRingDir, path.basename(String(r.url).split('?')[0]));
                    if (!fs.existsSync(oldFile)) return false;
                    try {
                        return crypto.createHash('sha256').update(fs.readFileSync(oldFile)).digest('hex') === sha;
                    } catch (_) { return false; }
                });
                if (dup) return jsonOk(res, dup, '同名同内容铃声已存在，未重复添加');
                const id = crypto.randomBytes(6).toString('hex');
                const file = `ring_${kind}_${id}.mp3`;
                fs.writeFileSync(path.join(reminderRingDir, file), prepared.buf);
                let url = `/api/admin/reminders/rings/${kind}/${file}`;
                if (forward && readYuntuConfig().audioEnabled) {
                    try {
                        const result = await forward.mirrorAndWait(path.join(reminderRingDir, file),
                            `reminders/rings/${kind}/${file}`);
                        if (result && result.id) url = yuntuAudioUrl(result.id);
                    } catch (_) {}
                }
                const saved = reminderStore.addRing(kind, {
                    id, name: ringName,
                    url, size: prepared.buf.length, durationMs: prepared.durationMs || 0,
                });
                return jsonOk(res, saved, '铃声已上传');
            } catch (e) {
                return jsonFail(res, `铃声处理失败：${e.message}`);
            }
        });
    app.get('/api/admin/reminders/rings/:kind/:file', requireAdmin, (req, res) => {
        const kind = String(req.params.kind || '');
        const file = path.basename(String(req.params.file || ''));
        if (!['alarm', 'reminder'].includes(kind) || !/^ring_[a-z]+_[a-f0-9]{12}\.mp3$/.test(file)) {
            return res.status(404).end();
        }
        const f = path.join(reminderRingDir, file);
        if (!fs.existsSync(f)) return res.status(404).end();
        res.setHeader('Cache-Control', 'no-store');
        res.type('audio/mpeg');
        return res.sendFile(f);
    });
    app.delete('/api/admin/reminders/rings/:kind/:id', requireAdmin, (req, res) => {
        try {
            const kind = String(req.params.kind || '');
            const id = String(req.params.id || '');
            const rings = reminderStore.ringList(kind);
            const hit = rings.find((r) => r.id === id);
            if (hit && /^ring_[a-z]+_[a-f0-9]{12}\.mp3$/.test(path.basename(hit.url || ''))) {
                try { fs.rmSync(path.join(reminderRingDir, path.basename(hit.url)), { force: true }); } catch (_) {}
            }
            return jsonOk(res, reminderStore.removeRing(kind, id), '铃声已删除');
        } catch (e) { return jsonFail(res, e.message); }
    });

    // 语音侧/设备侧复用：把 store 暴露给 ai_reply 注入（在 attachAiReply 之后补注入）。
    app.locals.reminderStore = reminderStore;

    // ------------------------------------------------------------ ESP 事件日志后台化（oled-7.60）
    // 设备把关键串口行 + 播放开播/结束事件打包 POST 过来；按天写 jsonl，
    // 每天单文件上限 5MB，超了滚动到 .1；保留最近 7 天，避免占满磁盘。
    const espLogDir = path.join(datasDir, 'esp_log');
    fs.mkdirSync(espLogDir, { recursive: true });
    const ESP_LOG_MAX_BYTES = 5 * 1024 * 1024;
    const ESP_LOG_KEEP_DAYS = 7;

    function espLogDayFile(day) {
        return path.join(espLogDir, `events-${day}.jsonl`);
    }
    function appendEspLog(events) {
        const d = new Date();
        const day = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
        let file = espLogDayFile(day);
        try {
            // 主文件超限就滚动到 .1（旧 .1 覆盖），够排查用且不会无限占盘
            if (fs.existsSync(file) && fs.statSync(file).size >= ESP_LOG_MAX_BYTES) {
                const alt = `${file}.1`;
                try { fs.rmSync(alt, { force: true }); fs.renameSync(file, alt); } catch (_) { /* 忽略 */ }
            }
            const fd = fs.openSync(file, 'a');
            try {
                for (const ev of events) {
                    fs.writeSync(fd, JSON.stringify({
                        serverAt: Date.now(),
                        deviceId: ev.deviceId,
                        t: Number(ev.t) || 0,
                        s: String(ev.s || '').slice(0, 220),
                    }) + '\n');
                }
            } finally { fs.closeSync(fd); }
        } catch (err) {
            console.warn('[esp-log] 写入失败', err && err.message);
        }
        // 清理 7 天前的分片
        try {
            const cutoff = Date.now() - ESP_LOG_KEEP_DAYS * 86400000;
            for (const f of fs.readdirSync(espLogDir)) {
                const m = /^events-(\d{4}-\d{2}-\d{2})\.jsonl(?:\.\d+)?$/.exec(f);
                if (m && Date.parse(m[1] + 'T00:00:00Z') < cutoff) {
                    fs.rmSync(path.join(espLogDir, f), { force: true });
                }
            }
        } catch (_) { /* 忽略清理失败 */ }
    }

    // 人体感应事件历史：每次「有人/无人」跳变追加一行到 presence-YYYY-MM-DD.jsonl。
    // 心跳里只有当前电平，服务端原本只留最后一次进入/离开时间，次数无从统计。
    // 按本地日期分文件（用户在后台看的是本地「今天」），保留 60 天。
    const presenceLogDir = path.join(datasDir, 'esp_log');
    const PRESENCE_LOG_KEEP_DAYS = 60;
    let presenceLogDay = '';

    function presenceDayKey(ms) {
        const d = new Date(ms);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    function presenceLogFile(day) {
        return path.join(presenceLogDir, `presence-${day}.jsonl`);
    }

    function appendPresenceEvent(deviceId, present, at) {
        const day = presenceDayKey(at);
        try {
            fs.mkdirSync(presenceLogDir, { recursive: true });
            fs.appendFileSync(presenceLogFile(day),
                `${JSON.stringify({ at, deviceId, present: present ? 1 : 0 })}\n`);
        } catch (err) {
            console.warn('[presence] 写入失败', err && err.message);
            return;
        }
        // 换天时清一次过期文件（每次跳变几十字节，60 天量很小）。
        if (day !== presenceLogDay) {
            presenceLogDay = day;
            try {
                const cutoff = Date.now() - PRESENCE_LOG_KEEP_DAYS * 86400000;
                for (const f of fs.readdirSync(presenceLogDir)) {
                    const m = /^presence-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
                    if (m && Date.parse(m[1] + 'T00:00:00+08:00') < cutoff) {
                        fs.rmSync(path.join(presenceLogDir, f), { force: true });
                    }
                }
            } catch (_) { /* 忽略清理失败 */ }
        }
    }

    /** 近 N 天每天的「有人」次数（present=1 的跳变），按设备分组。 */
    function readPresenceHistory(days) {
        const now = Date.now();
        const keys = [];
        for (let i = days - 1; i >= 0; i -= 1) keys.push(presenceDayKey(now - i * 86400000));
        const index = new Map(keys.map((key, i) => [key, i]));
        const machineTable = readMachines();
        const devices = new Map();
        for (const key of keys) {
            let text = '';
            try { text = fs.readFileSync(presenceLogFile(key), 'utf8'); } catch (_) { continue; }
            for (const line of text.split('\n')) {
                if (!line) continue;
                let ev;
                try { ev = JSON.parse(line); } catch (_) { continue; }
                if (!ev || !ev.deviceId || Number(ev.present) !== 1) continue;
                const slot = index.get(presenceDayKey(Number(ev.at) || 0));
                if (slot === undefined) continue;
                let item = devices.get(ev.deviceId);
                if (!item) {
                    const machine = machineTable[ev.deviceId];
                    item = {
                        deviceId: ev.deviceId,
                        name: (machine && machine.name) || ev.deviceId,
                        enters: keys.map(() => 0),
                        total: 0,
                    };
                    devices.set(ev.deviceId, item);
                }
                item.enters[slot] += 1;
                item.total += 1;
            }
        }
        return {
            days: keys,
            devices: [...devices.values()]
                .map((item) => ({ ...item, today: item.enters[item.enters.length - 1] || 0 }))
                .sort((a, b) => b.total - a.total),
        };
    }

    // 设备：上报事件日志（无需登录，与其他 /api/device/esp/* 一致，靠 deviceId 白名单）
    // oled-7.62 幂等：固件只在 POST 成功推进队列后换批次号，超时重发会带同一 batch。
    // 服务端记住最近 512 个 deviceId|batch，重复批次直接回 saved:0 不落盘——
    // 根治设备误判 POST 超时导致同一批事件被重复写 15 次刷屏的问题。
    const espLogSeenBatches = new Map();
    const ESP_LOG_SEEN_MAX = 512;
    app.post('/api/device/esp/log', (req, res) => {
        const body = req.body || {};
        const id = safeDeviceId(body.deviceId);
        if (!id) return jsonFail(res, '参数不完整');
        const list = Array.isArray(body.events) ? body.events.slice(0, 64) : [];
        if (!list.length) return jsonOk(res, { saved: 0 });
        const batch = String(body.batch || '').slice(0, 48);
        if (batch) {
            const key = id + '|' + batch;
            if (espLogSeenBatches.has(key)) return jsonOk(res, { saved: 0, dup: 1 });
            espLogSeenBatches.set(key, Date.now());
            if (espLogSeenBatches.size > ESP_LOG_SEEN_MAX) {
                const oldest = espLogSeenBatches.keys().next().value;
                if (oldest !== undefined) espLogSeenBatches.delete(oldest);
            }
        }
        appendEspLog(list.map((e) => ({ deviceId: id, t: e.t, s: e.s })));
        return jsonOk(res, { saved: list.length });
    });

    // 后台：查看事件日志（可按设备/关键词过滤，只看最近 limit 条，从尾部读）
    app.get('/api/admin/esp/log', requireAdmin, (req, res) => {
        const dev = req.query.deviceId ? safeDeviceId(req.query.deviceId) : '';
        const kw = String(req.query.q || '').slice(0, 80);
        const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 150));
        const out = [];
        try {
            let files = fs.readdirSync(espLogDir)
                .filter((f) => /^events-\d{4}-\d{2}-\d{2}\.jsonl(?:\.\d+)?$/.test(f)).sort().reverse();
            if (dev) files = files.filter(() => true); // 文件按天不按设备，过滤放在条目层
            outer:
            for (const f of files) {
                const lines = fs.readFileSync(path.join(espLogDir, f), 'utf8').split('\n').filter(Boolean);
                for (let i = lines.length - 1; i >= 0; i--) {
                    let item;
                    try { item = JSON.parse(lines[i]); } catch (_) { continue; }
                    if (dev && item.deviceId !== dev) continue;
                    if (kw && String(item.s).indexOf(kw) < 0) continue;
                    out.push(item);
                    if (out.length >= limit) break outer;
                }
            }
        } catch (err) {
            return jsonFail(res, '读取日志失败');
        }
        return jsonOk(res, { items: out, total: out.length });
    });

    // ------------------------------------------------------------ 家长语音留言（ESP 收件箱）
    //
    // 家长端录一段 WAV 发到某个 ESP 设备；设备随心跳拿到未读条数，播短提示音，
    // 并在「新留言」列表里逐条播放、播放后回报已读。
    const espInboxDir = path.join(datasDir, 'esp_inbox');
    fs.mkdirSync(espInboxDir, { recursive: true });
    const espInboxIndexFile = path.join(espInboxDir, 'index.json');
    const ESP_INBOX_KEEP = 20;                       // 每台设备最多保留条数
    const ESP_INBOX_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天未读也清理，避免无限堆积
    const ESP_INBOX_FILE_RE = /^inbox_[a-f0-9]{12}\.(wav|mp3)$/;

    function readInbox() {
        const raw = readJson(espInboxIndexFile, {});
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    }

    function writeInbox(map) {
        writeJson(espInboxIndexFile, map);
    }

    function espInboxListFor(id) {
        const list = Array.isArray(readInbox()[id]) ? readInbox()[id] : [];
        const now = nowMs();
        return list.filter((item) => now - (Number(item.createdAt) || 0) <= ESP_INBOX_TTL_MS);
    }

    /**
     * 写入一条持久留言（后台上传走这里；家长端原有上传保持独立路径）。
     * 转发 yuntu 失败时保留本地副本；写入后推送 config 让设备心跳看到未读变化。
     */
    async function appendInboxMessage(id, buf, opts) {
        const o = opts || {};
        const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
        const msgId = crypto.randomBytes(6).toString('hex');
        // oled-7.45：后台上传走这里，统一 MP3；家长端 WAV 上传走独立路径写死 .wav。
        const ext = String(o.ext || 'wav');  // 后台调用方显式传 'mp3'
        const file = `inbox_${msgId}.${ext}`;
        const localFile = path.join(espInboxDir, file);
        fs.writeFileSync(localFile, buf);
        let fileUrl = '';
        if (forward && readYuntuConfig().audioEnabled) {
            try {
                const result = await forward.mirrorAndWait(localFile, `esp_inbox/${safeId}/${file}`);
                if (result && result.id) {
                    fileUrl = yuntuAudioUrl(result.id);
                    try { fs.rmSync(localFile, { force: true }); } catch (_) { /* 已转发 */ }
                }
            } catch (error) {
                console.warn('[esp] 留言转发 yuntu 失败，保留本地副本:', error.message);
            }
        }
        const map = readInbox();
        const list = Array.isArray(map[id]) ? map[id] : [];
        list.push({
            id: msgId,
            file: fileUrl ? '' : file,
            fileUrl,
            name: String(o.name || '语音留言').slice(0, 40),
            from: String(o.from || '').slice(0, 40),
            size: buf.length,
            rate: Number(o.rate) || 0,
            channels: Number(o.channels) || 0,
            via: String(o.via || ''),
            durationMs: Number(o.durationMs) || 0,
            createdAt: nowMs(),
            read: false,
        });
        // 超上限先丢最旧的（含本地文件）。
        while (list.length > ESP_INBOX_KEEP) {
            const old = list.shift();
            if (old && ESP_INBOX_FILE_RE.test(old.file || '')) {
                try { fs.rmSync(path.join(espInboxDir, old.file), { force: true }); } catch (_) { /* 忽略 */ }
            }
        }
        map[id] = list;
        writeInbox(map);
        console.log(`[esp] ${id} 收到新留言 ${msgId}（${buf.length} 字节，来自 ${o.from || '未知'}）`);
        notifyInboxChanged(id);
        return { id: msgId, unread: list.filter((it) => !it.read).length };
    }

    /** 心跳下发用：未读条数（只读，不写盘）。 */
    function espInboxUnreadCount(id) {
        return espInboxListFor(id).filter((item) => item.read !== true).length;
    }

    /** 家长端/语音家长：admin 放行全部 ESP，家长只放行 espVoiceParents 里勾选的设备。 */
    function voiceAccessAllowed(machine, operator) {
        if (!machine || !operator) return false;
        if (operator.role === 'admin') return true;
        return normalizeEspVoiceParents(machine.espVoiceParents).includes(operator.name);
    }

    function inboxAudioUrl(deviceId, item) {
        if (item.fileUrl && /^https?:\/\//i.test(item.fileUrl)) return item.fileUrl;
        return `/api/device/esp/inbox/file?deviceId=${encodeURIComponent(deviceId)}`
            + `&id=${encodeURIComponent(item.id)}`;
    }

    /** admin / 语音家长：当前账号可管理的 ESP 设备列表。 */
    app.get('/api/admin/voice/devices', requireParentOperator, (req, res) => {
        const operator = req.adminUser;
        const machines = readMachines();
        const devices = [];
        for (const machine of Object.values(machines)) {
            if (!isEspMachine(machine)) continue;
            if (!voiceAccessAllowed(machine, operator)) continue;
            devices.push({
                id: machine.id,
                name: machine.nameSet ? machine.name : (machine.model || 'ESP 小屏'),
                online: Boolean(machine.lastSeen) && nowMs() - machine.lastSeen <= MACHINE_ONLINE_MS,
                lastSeen: machine.lastSeen || 0,
                recSec: normalizeEspRecSec(machine.espRecSec),
                voiceParents: normalizeEspVoiceParents(machine.espVoiceParents),
                unread: espInboxUnreadCount(machine.id),
            });
        }
        devices.sort((a, b) => (Number(b.online) - Number(a.online)) || a.name.localeCompare(b.name));
        return jsonOk(res, { devices });
    });

    /** 家长端：某台 ESP 的近 20 条录音（可试听），含时长。 */
    app.get('/api/admin/voice/devices/:id/recordings', requireParentOperator, async (req, res) => {
        const id = safeDeviceId(req.params.id);
        const machine = id ? readMachines()[id] : null;
        if (!machine || !isEspMachine(machine)) return jsonFail(res, '设备不存在');
        if (!voiceAccessAllowed(machine, req.adminUser)) {
            return jsonFail(res, '没有该设备的语音权限', 403, 403);
        }
        const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
        const deleted = readAudioDeleted();
        let files = [];
        try {
            const items = await yuntuListAudio(`esp_audio/${safeId}/`, ESP_AUDIO_KEEP);
            files = items
                .map((item) => {
                    const name = String(item.name || '');
                    if (!ESP_AUDIO_FILE_RE.test(name) || deleted[`${safeId}/${name}`]) return null;
                    const size = Number(item.size) || 0;
                    return {
                        name,
                        ts: Number(name.slice(safeId.length + 1).split('_')[0]) || Date.parse(item.createdAt) || 0,
                        ms: audioMsFor(safeId, name, size),
                        size,
                        url: yuntuAudioUrl(item.id)
                            || `/api/device/esp/audio/file?deviceId=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}`,
                    };
                })
                .filter(Boolean);
        } catch (_) { /* 回落本地 */ }
        if (!files.length) {
            let names = [];
            try { names = fs.readdirSync(espAudioDir); } catch (_) { names = []; }
            files = names
                .filter((n) => n.startsWith(`${safeId}_`) && ESP_AUDIO_FILE_RE.test(n)
                    && !deleted[`${safeId}/${n}`])
                .map((n) => {
                    let size = 0;
                    try { size = fs.statSync(path.join(espAudioDir, n)).size; } catch (_) { /* 已删除 */ }
                    return {
                        name: n,
                        ts: Number(n.slice(safeId.length + 1).split('_')[0]) || 0,
                        ms: audioMsFor(safeId, n, size, path.join(espAudioDir, n)),
                        size,
                        url: `/api/device/esp/audio/file?deviceId=${encodeURIComponent(id)}&name=${encodeURIComponent(n)}`,
                    };
                });
        }
        files.sort((a, b) => b.ts - a.ts);
        return jsonOk(res, { deviceId: id, files: files.slice(0, ESP_AUDIO_KEEP) });
    });

    // 后台试听后的录音可直接归类到 EI 训练集，避免重新按设备采集。
    app.post('/api/admin/machines/:id/esp/audio-to-kws', requireAdmin, async (req, res) => {
        const id = safeDeviceId(req.params.id);
        const machine = id ? readMachines()[id] : null;
        if (!machine || !isEspMachine(machine)) return jsonFail(res, '设备不存在');
        const name = String((req.body && req.body.name) || '');
        const label = String((req.body && req.body.label) || '').toLowerCase();
        const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
        if (!ESP_AUDIO_FILE_RE.test(name) || !name.startsWith(`${safeId}_`)) return jsonFail(res, '录音文件名无效');
        let buf = null;
        const local = path.join(espAudioDir, name);
        if (fs.existsSync(local)) buf = fs.readFileSync(local);
        if (!buf) {
            const fileId = await findRecordingId(safeId, name);
            const url = yuntuAudioUrl(fileId);
            if (url) {
                const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
                if (resp.ok) buf = Buffer.from(await resp.arrayBuffer());
            }
        }
        if (!buf) return jsonFail(res, '录音文件已不在本地或云端');
        try {
            const item = kwsDataset.addSampleBuffer(label, buf, safeId);
            return jsonOk(res, item, '已归类到 EI 训练集');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /**
     * 家长端：录一段语音发给 ESP 设备。
     * 支持两种请求体：原始 WAV（Content-Type: audio/wav），或 JSON `{ data: base64 }`
     * （Flutter DioManager 只能发 JSON，走这条兼容通道）。
     * 与后台「设备播放」队列不同，这里是持久收件箱：设备可稍后逐条播放并标记已读。
     */
    app.post('/api/admin/voice/devices/:id/message', requireParentOperator,
        express.raw({ type: ['audio/wav', 'application/octet-stream'], limit: '2mb' }),
        async (req, res) => {
            const id = safeDeviceId(req.params.id);
            const machine = id ? readMachines()[id] : null;
            if (!machine || !isEspMachine(machine)) return jsonFail(res, '设备不存在');
            if (!voiceAccessAllowed(machine, req.adminUser)) {
                return jsonFail(res, '没有该设备的语音权限', 403, 403);
            }
            let buf = Buffer.isBuffer(req.body) ? req.body : null;
            if (!buf && req.body && typeof req.body === 'object'
                && typeof req.body.data === 'string') {
                try {
                    buf = Buffer.from(req.body.data, 'base64');
                } catch (_) {
                    buf = null;
                }
            }
            if (!buf || buf.length < 200) return jsonFail(res, '语音数据为空或过短');
            if (buf.length > ESP_AUDIO_MAX_BYTES) return jsonFail(res, '语音文件过大（上限 2MB）');
            if (buf.slice(0, 4).toString('ascii') !== 'RIFF'
                || buf.slice(8, 12).toString('ascii') !== 'WAVE') {
                return jsonFail(res, '只支持 PCM WAV（RIFF/WAVE）');
            }
            const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
            const msgId = crypto.randomBytes(6).toString('hex');
            const file = `inbox_${msgId}.wav`;
            const localFile = path.join(espInboxDir, file);
            try {
                fs.writeFileSync(localFile, buf);
            } catch (error) {
                return jsonFail(res, `保存失败：${error.message}`);
            }
            let fileUrl = '';
            if (forward && readYuntuConfig().audioEnabled) {
                try {
                    const result = await forward.mirrorAndWait(
                        localFile, `esp_inbox/${safeId}/${file}`);
                    if (result && result.id) {
                        // 与录音一致：签名直链给设备，省掉走隧道的下载时间。
                        const cfg = readYuntuConfig();
                        const exp = nowMs() + 7 * 24 * 3600 * 1000;
                        const sig = crypto.createHmac('sha256', cfg.serviceToken)
                            .update(`${result.id}.${exp}`).digest('hex').slice(0, 32);
                        fileUrl = `${cfg.baseUrl}/api/files/${encodeURIComponent(result.id)}/audio?exp=${exp}&sig=${sig}`;
                        try { fs.rmSync(localFile, { force: true }); } catch (_) { /* 已删 */ }
                    }
                } catch (error) {
                    console.warn('[esp] 留言转发 yuntu 失败，保留本地副本:', error.message);
                }
            }
            const map = readInbox();
            const list = Array.isArray(map[id]) ? map[id] : [];
            const operator = req.adminUser;
            const displayName = usersDisplayName(operator.name);
            list.push({
                id: msgId,
                file: fileUrl ? '' : file,
                fileUrl,
                name: displayName || '语音留言',
                from: operator.name,
                size: buf.length,
                createdAt: nowMs(),
                read: false,
            });
            // 超上限先丢最旧的（含本地文件）。
            while (list.length > ESP_INBOX_KEEP) {
                const old = list.shift();
                if (old && ESP_INBOX_FILE_RE.test(old.file || '')) {
                    try { fs.rmSync(path.join(espInboxDir, old.file), { force: true }); } catch (_) { /* 忽略 */ }
                }
            }
            map[id] = list;
            writeInbox(map);
            console.log(`[esp] ${id} 收到新留言 ${msgId}（${buf.length} 字节，来自 ${operator.name}）`);
            notifyInboxChanged(id);
            return jsonOk(res, { id: msgId, size: buf.length, unread: list.filter((it) => !it.read).length }, '已发送');
        });

    // 设备：收件箱列表（文本行 id|ts|ms|size|read|url），按时间倒序。
    app.get('/api/device/esp/inbox', (req, res) => {
        const id = safeDeviceId(req.query.deviceId);
        const machine = espMachineOrFail(req, res, id);
        if (!machine) return undefined;
        const list = espInboxListFor(id).slice().sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
        const items = list.map((item) => ({
            id: item.id,
            ts: Number(item.createdAt) || 0,
            ms: storedMsOrWav(item),
            size: Number(item.size) || 0,
            read: item.read === true,
            url: inboxAudioUrl(id, item),
        }));
        if (String(req.query.format || '') === 'text') {
            const lines = items.map((f) => [f.id, f.ts, f.ms, f.size, f.read ? 1 : 0, f.url].join('|'));
            return res.type('text/plain; charset=utf-8').send(lines.length ? `${lines.join('\n')}\n` : '');
        }
        return jsonOk(res, { items, unread: items.filter((item) => !item.read).length });
    });

    // 设备：下载一条留言。
    app.get('/api/device/esp/inbox/file', (req, res) => {
        const id = safeDeviceId(req.query.deviceId);
        const msgId = String(req.query.id || '');
        if (!id || !/^[a-f0-9]{12}$/.test(msgId)) return res.status(404).end();
        const item = espInboxListFor(id).find((it) => it.id === msgId);
        if (!item || !ESP_INBOX_FILE_RE.test(item.file || '')) return res.status(404).end();
        const file = path.join(espInboxDir, item.file);
        if (!fs.existsSync(file)) return res.status(404).end();
        res.setHeader('Cache-Control', 'no-store');
        setAudioContentType(res, file);
        return res.sendFile(file);
    });

    // 设备：播放完一条留言后标记已读（重复调用幂等）。
    app.post('/api/device/esp/inbox/read', (req, res) => {
        const body = req.body || {};
        const id = safeDeviceId(body.deviceId);
        const msgId = String(body.id || '');
        if (!id || !msgId) return jsonFail(res, '参数不完整');
        const map = readInbox();
        const item = (map[id] || []).find((it) => it.id === msgId);
        if (item) {
            item.read = true;
            writeInbox(map);
            // 设备听完一条后角标要立即减一：递增字典版本 + 推 config 帧刷新中控卡片。
            notifyInboxChanged(id);
        }
        return jsonOk(res, { found: !!item, unread: espInboxUnreadCount(id) });
    });

    // admin：后台「最近留言 20 条」列表（家长留言 + 后台上传，统一收件箱）。
    app.get('/api/admin/machines/:id/esp/inbox', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        if (!id) return jsonFail(res, '设备 id 无效');
        const items = espInboxListFor(id)
            .slice()
            .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
            .slice(0, ESP_INBOX_KEEP)
            .map((item) => ({
                id: item.id,
                ts: Number(item.createdAt) || 0,
                ms: storedMsOrWav(item),
                size: Number(item.size) || 0,
                rate: Number(item.rate) || 0,
                read: item.read === true,
                name: String(item.name || ''),
                from: String(item.from || ''),
                url: inboxAudioUrl(id, item),
            }));
        return jsonOk(res, { items, unread: espInboxUnreadCount(id) });
    });

    // admin：删除一条留言（后台列表里的「删除」）。
    app.delete('/api/admin/machines/:id/esp/inbox/:msgId', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        const msgId = String(req.params.msgId || '');
        if (!id || !/^[a-f0-9]{12}$/.test(msgId)) return jsonFail(res, '参数无效');
        const map = readInbox();
        const list = Array.isArray(map[id]) ? map[id] : [];
        const item = list.find((it) => it.id === msgId);
        if (!item) return jsonFail(res, '留言不存在');
        map[id] = list.filter((it) => it.id !== msgId);
        if (!map[id].length) delete map[id];
        writeInbox(map);
        if (item.file && ESP_INBOX_FILE_RE.test(item.file)) {
            try { fs.rmSync(path.join(espInboxDir, item.file), { force: true }); } catch (_) { /* 忽略 */ }
        }
        notifyInboxChanged(id);
        return jsonOk(res, { removed: true, unread: espInboxUnreadCount(id) });
    });

    // 家长端：看自己发到这台设备的留言（含已读状态，便于确认设备是否听过）。
    app.get('/api/admin/voice/devices/:id/messages', requireParentOperator, (req, res) => {
        const id = safeDeviceId(req.params.id);
        const machine = id ? readMachines()[id] : null;
        if (!machine || !isEspMachine(machine)) return jsonFail(res, '设备不存在');
        if (!voiceAccessAllowed(machine, req.adminUser)) {
            return jsonFail(res, '没有该设备的语音权限', 403, 403);
        }
        const list = espInboxListFor(id)
            .filter((item) => req.adminUser.role === 'admin' || item.from === req.adminUser.name)
            .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
            .map((item) => ({
                id: item.id,
                ts: Number(item.createdAt) || 0,
                ms: storedMsOrWav(item),
                size: Number(item.size) || 0,
                read: item.read === true,
                from: item.from || '',
                url: inboxAudioUrl(id, item),
            }));
        return jsonOk(res, { deviceId: id, messages: list });
    });

    // 家长名展示：优先 displayName，没有就回落账号名。
    function usersDisplayName(account) {
        try {
            const user = listUsers().find((item) => item.name === account);
            return (user && (user.displayName || user.name)) || account;
        } catch (_) {
            return account;
        }
    }


    async function runEspAction(id, pageObj, pageNo, action, source) {
        // 录音键：由设备本地长按采集、松开上传，服务端不执行任何 HA/场景动作。
        // 这里回执成功，兼容还没升级固件、仍按普通按键上报的情况。
        if (action.kind === 'rec') {
            console.log(`[esp] ${id} ${source} → 录音键`);
            return { ok: true, msg: '录音由设备本地处理', data: { name: action.name, rec: true, page: pageNo } };
        }
        // 语音通话键（接听/挂断/拨号/删除/确定拨号/数字）：正常由固件本地拦截执行；
        // 后台网页「测试」/语音词表/433 触发时经控制 WS 推 call_action 给设备执行。
        if (action.kind === 'talk') {
            const act = String(action.action || '');
            if (!ESP_TALK_ACTIONS.has(act)) return { ok: false, msg: '语音通话动作无效' };
            app.locals.espControl?.push(id, 'call_action', { action: act });
            console.log(`[esp] ${id} ${source} → 语音通话 ${act}`);
            return {
                ok: true,
                sys: espTalkActionText(act),
                msg: '已执行',
                data: { name: action.name, talk: act, page: pageNo },
            };
        }

        // 按键联动：只有物理槽位有槽位号；433 遥控键不参与按键触发场景。
        // 按下即触发，不依赖该按键自己的动作是否成功
        // （用户的心智是「我按了这个键」，而不是「这个键成功执行了」）。
        if (typeof action.slot === 'number' && action.slot >= 1) {
            try {
                sceneEngine.onButton({ deviceId: id, slot: action.slot, page: pageNo });
            } catch (error) {
                console.error('[scenes] 按键联动失败:', error.message);
            }
        }

        if (action.kind === 'music') {
            // 按键上的「开始播放」按「开始/暂停」执行：同一个目标正在放就先暂停（电台为停止），
            // 不再从头重播。老配置（param.op='play'）不重新编辑也能一键开始/暂停；
            // 定时播放走独立的调度入口，仍是严格的「开始播放」。
            let spec = {};
            try { spec = JSON.parse(action.param || '{}') || {}; } catch (_) { spec = {}; }
            if (spec.op === 'play') spec.op = 'toggle';
            try {
                const result = music.execute(id, spec, 'button');
                return { ok: true, msg: '音乐指令已提交', data: result };
            } catch (e) { return { ok: false, msg: e.message }; }
        }

        // 现场配对：生成 8 位数字短码，随 press 回包 data.talkCode 带到 OLED 显示。
        // 同一设备再按一次会作废旧码、生成新码（issueCode 内部处理）。
        if (action.kind === 'talkcode') {
            const code = talkPair.issueCode(id);
            if (!code) return { ok: false, msg: '生成配对码失败' };
            console.log(`[talk-pair] ${id} ${source} → 配对码 ${code}`);
            return {
                ok: true,
                msg: '配对码已生成',
                data: { name: action.name, talkCode: code, page: pageNo },
            };
        }

        // 手动控制（场景）：按下即执行「智能」页里那条场景的动作组。
        // 尊重场景自己的 enabled 与冷却——冷却中如实回「冷却中」，不假装成功，
        // 否则用户连按两下会以为按键坏了。
        if (action.kind === 'scene') {
            if (!action.sceneId) return { ok: false, msg: '该按键还没选择手动控制，请先在后台选一个' };
            let result = null;
            try {
                result = await sceneEngine.run(action.sceneId, { reason: 'esp-button' });
            } catch (error) {
                console.error(`[esp] ${id} 手动控制执行失败:`, error.message);
                return { ok: false, msg: error.message };
            }
            console.log(`[esp] ${id} ${source} → 手动控制 ${action.sceneId} ${result.result}`);
            if (result.skipped) return { ok: false, msg: result.reason || '本次未执行' };
            if (!result.ok) {
                const failed = (result.steps || []).find((step) => step.status === 'failed');
                return {
                    ok: false,
                    msg: failed ? `${failed.label}：${failed.error || '执行失败'}` : (result.error || '执行失败'),
                };
            }
            return {
                ok: true,
                msg: `已执行 ${result.steps.length} 个动作`,
                data: { name: action.name, scene: action.sceneId, steps: (result.steps || []).length, page: pageNo },
            };
        }

        // 系统动作（翻页/回首页）：不改 HA，只回执让固件本地切页。
        if (action.kind === 'sys') {
            console.log(`[esp] ${id} ${source} → 系统动作 ${action.action}`);
            return {
                ok: true,
                sys: action.action,
                msg: '已执行',
                data: { name: action.name, sys: action.action, page: pageNo },
            };
        }

        // 遥控动作（中控/电视）：不走 HA，按账号把 cmd 帧投给该按键选中的设备。
        // 每个遥控按键各自绑定目标；旧配置没有时回退页面级 remoteTarget。
        if (action.kind === 'remote') {
            const targetId = action.remoteTarget || (pageObj && pageObj.remoteTarget);
            if (!targetId) return { ok: false, msg: '该按键还没选择目标设备，请先在后台为它选一台中控或电视' };
            const machines = readMachines();
            const target = machines[targetId];
            if (!target) return { ok: false, msg: '绑定的遥控设备已不存在，请重新选择' };
            if (target.kind !== 'home' && target.kind !== 'tv') return { ok: false, msg: '绑定的设备不是中控或电视' };
            // 命令必须在该设备类型的能力表里（防止换绑后残留了一个不支持的命令）。
            if (!remoteCapabilities(target.kind).some((item) => item.cmd === action.action)) {
                return { ok: false, msg: `${target.name || '目标设备'} 不支持「${action.action}」，请重新选择命令` };
            }
            // 儿童模式开关（仅电视）：幂等设置服务端 device-local.mode 并推送配置，
            // 不投 cmd 帧（客户端没有对应命令，也不该走短码解锁那套校验）。
            if (action.action === 'parental_on' || action.action === 'parental_off') {
                if (target.kind !== 'tv') return { ok: false, msg: '儿童模式只对电视设备生效' };
                const mode = action.action === 'parental_on' ? 'on' : 'off';
                const saved = familyStore.setDeviceLocal(targetId, { mode }, 'esp-remote');
                pushConfigToMachine(target, { reason: 'esp-parental' });
                console.log(`[esp] ${id} ${source} → 电视 ${targetId} 儿童模式 ${saved.mode}`);
                return {
                    ok: true,
                    msg: mode === 'on' ? '儿童模式已开启' : '儿童模式已关闭',
                    data: {
                        name: action.name,
                        remote: action.action,
                        target: targetId,
                        mode: saved.mode,
                        revision: saved.revision || 0,
                        page: pageNo,
                    },
                };
            }
            const account = target.commAccount || '';
            if (!account) return { ok: false, msg: '目标设备缺少通信账号，请让它重新连接一次' };
            const lastSeen = Number(target.lastSeen) || 0;
            if (!lastSeen || nowMs() - lastSeen > MACHINE_ONLINE_MS) {
                return { ok: false, msg: `${target.name || '目标设备'} 离线，暂时不能遥控` };
            }
            const frame = {
                t: 'msg',
                from: 'esp-remote',
                to: account,
                body: JSON.stringify({ t: 'cmd', name: action.action, args: remoteCommandArgs(action) }),
                ts: nowMs(),
            };
            const delivered = pushRemoteCommand(account, frame) || 0;
            console.log(`[esp] ${id} ${source} → 遥控 ${targetId} ${action.action}${action.param ? `(${action.param})` : ''} delivered=${delivered}`);
            return {
                ok: true,
                msg: delivered ? '已执行' : '已发送（目标设备暂无在线连接）',
                data: {
                    name: action.name,
                    remote: action.action,
                    param: action.param,
                    target: targetId,
                    delivered,
                    page: pageNo,
                },
            };
        }

        try {
            await callHaService(action.entityId, action.action, action.param);
            console.log(`[esp] ${id} ${source} → ${action.entityId} ${action.action}${action.param ? `(${action.param})` : ''} ok`);
            return {
                ok: true,
                msg: '已执行',
                data: { name: action.name, entityId: action.entityId, action: action.action, param: action.param, page: pageNo },
            };
        } catch (error) {
            console.error(`[esp] ${id} 调用 HA 失败:`, error.message);
            return { ok: false, msg: `调用 HA 失败：${error.message}` };
        }
    }

    app.post('/api/device/esp/press', async (req, res) => {
        const body = req.body || {};
        const id = safeDeviceId(body.deviceId);
        const machine = espMachineOrFail(req, res, id);
        if (!machine) return undefined;
        const allPages = machine.espPages || [];
        const pages = allPages.filter((p) => !p.special);
        let action = null;
        let pageNo = 1;
        let pageObj = null;
        if (body.actionId) {
            // 网页「测试」按 actionId 直取，不受页码影响。
            for (let i = 0; i < allPages.length; i += 1) {
                const found = allPages[i].buttons.find((item) => item.enabled && item.id === String(body.actionId));
                if (found) {
                    action = found;
                    pageNo = allPages[i].special ? 0 : pages.indexOf(allPages[i]) + 1;
                    pageObj = allPages[i];
                    break;
                }
            }
        } else {
            const slot = Number(body.slot == null ? body.button : body.slot);
            if (!Number.isInteger(slot) || slot < 1) return jsonFail(res, 'slot 无效');
            const specialKey = String(body.special || (typeof body.page === 'string' ? body.page : '')).trim();
            if (specialKey === 'incoming' || specialKey === 'dial') {
                pageNo = 0;
                pageObj = espSpecialPageOf(machine, specialKey);
            } else {
                pageNo = clampEspPage(body.page, Math.max(1, pages.length));
                pageObj = pages[pageNo - 1] || null;
            }
            action = pageObj
                ? pageObj.buttons.find((item) => item.enabled && item.slot === slot) || null
                : null;
        }
        if (!action) return jsonFail(res, '该按键未配置动作，或尚未在后台启用', definds.code.FAILED, 403);

        // 手势：固件按点击节奏判定后带上 gesture。老固件不带这个参数，按单击动作执行。
        // 勾了开关但动作无效的手势在归一化时已置 on=false，这里直接拒绝，不误触。
        let runAction = action;
        const gestureKey = String(body.gesture || '').trim();
        if (gestureKey === 'single' || gestureKey === 'double' || gestureKey === 'long') {
            const g = action.gestures && action.gestures[gestureKey];
            if (!g || g.on !== true) return jsonFail(res, '该手势未启用', definds.code.FAILED, 403);
            runAction = { ...g, name: action.name, slot: action.slot };
        }

        const result = await runEspAction(id, pageObj, pageNo, runAction, `第${pageNo}页 槽位${action.slot || '-'}`);
        if (!result.ok) return jsonFail(res, result.msg);
        return jsonOk(res, result.data, result.msg);
    });

    /**
     * 设备侧：语音识别命中上报 + 远程动作执行（oled-7.84）。
     *
     * 系统动作 / 录音类动作由固件本地执行，这里只回 `sys|` / `local|`；
     * HA / 手动控制 / 遥控必须回服务端执行，结果用 `ok|` / `fail|原因` 回给屏幕。
     * 命中本身由设备侧 [kws] hit 事件日志留痕；这里再记一条远程动作执行结果。
     */
    app.post('/api/device/esp/kws', async (req, res) => {
        const body = req.body || {};
        const id = safeDeviceId(body.deviceId);
        res.setHeader('Cache-Control', 'no-store');
        const send = (text) => res.type('text/plain; charset=utf-8').send(`${text}\n`);
        if (!id) return send('none');
        const machines = readMachines();
        const machine = machines[id];
        if (!machine || !isEspMachine(machine)) return send('none');
        const word = String(body.word || '').trim().toLowerCase().slice(0, 24);
        const conf = Math.max(0, Math.min(1, Number(body.conf) || 0));
        const found = kwsDataset.readWords().words.find((w) => w.id === word);
        if (!found || !found.action) return send('none');
        const name = found.name || word;
        const action = { ...found.action, name };
        if (action.kind === 'sys') return send(`sys|${action.action}`);
        if (action.kind === 'rec') return send(`local|${action.action}`);
        if (action.kind === 'talk') return send(`talk|${action.action}`);
        if (action.kind === 'ha' && !action.entityId) return send('fail|还没选实体');

        const result = await runEspAction(id, null, 0, action, `语音「${name}」`);
        const text = result.ok ? String(result.msg || 'ok') : String(result.msg || '执行失败');
        try {
            appendEspLog([{
                deviceId: id,
                t: Date.now(),
                s: `[kws] 语音「${name}」conf=${conf.toFixed(2)} → ${result.ok ? 'ok' : 'fail'} ${text}`,
            }]);
        } catch (error) {
            console.error('[kws] 命中日志写入失败:', error.message);
        }
        if (!result.ok) {
            return send(`fail|${text.replace(/[|\r\n]+/g, ' ').slice(0, 80)}`);
        }
        return send(`ok|${text.replace(/[|\r\n]+/g, ' ').slice(0, 80)}`);
    });

    // ------------------------------------------------------------ 433 遥控
    //
    // 接收板切到「串口模式」后，D0(TX) 把每个按键的 24bit 编码（前 20 位地址码 +
    // 后 4 位按键码）以 3 字节吐给设备，设备原样上报。编码 → 设备级遥控键
    // （espRfKeys），再由「当前页里 slot=该键 id 的按键」决定动作；没登记的
    // 编码只记录下来，供后台「学习」时挑选。
    /** 设备侧：上报一段原始字节（十六进制），仅用于排查串口解码问题。 */
    app.post('/api/device/esp/rf/raw', (req, res) => {
        const q = req.query || {};
        const id = safeDeviceId(q.deviceId);
        const hex = String(q.hex || '').toUpperCase();
        if (!id || !/^[0-9A-F]{2,96}$/.test(hex)) return res.type('text/plain').send('err');
        console.log(`[rf-raw] ${id} ${hex}`);
        return res.type('text/plain').send('ok');
    });

    /**
     * 设备侧：上报一个 433 编码 + 当前页，返回纯文本动作指令。
     *
     * 解析链路：编码 → 设备级遥控键 → 当前页里 slot=键 id 的按键 → 动作。
     * 返回协议与物理按键一致：`sys|next_page` 由固件本地翻页，其余只回 ok/fail。
     */
    app.post('/api/device/esp/rf', async (req, res) => {
        const q = req.query || {};
        const id = safeDeviceId(q.deviceId);
        const code = normalizeRfCode(q.code);
        const send = (text) => res.type('text/plain; charset=utf-8').send(`${text}\n`);
        res.setHeader('Cache-Control', 'no-store');
        if (!id || !code) return send('err');
        const machines = readMachines();
        const machine = machines[id];
        if (!machine) return send('err');
        rememberRfCode(id, code);
        const key = machine.espRfKeys.find((item) => item.codes.includes(code));
        if (!key) {
            console.log(`[esp] ${id} 433 ${code} 未学习`);
            return send('none');
        }
        const pages = (machine.espPages || []).filter((p) => !p.special);
        const pageNo = clampEspPage(q.page, Math.max(1, pages.length));
        const pageObj = pages[pageNo - 1] || null;
        const action = pageObj
            ? pageObj.buttons.find((item) => item.enabled && item.slot === key.id) || null
            : null;
        if (!action) {
            console.log(`[esp] ${id} 433 ${code}(${key.name}) 第${pageNo}页 未绑定`);
            return send('none');
        }
        // 手势：新固件按点击节奏判定后带 gesture；老固件不带，按单击动作执行。
        let runAction = action;
        const gestureKey = String(q.gesture || '').trim();
        if (gestureKey === 'single' || gestureKey === 'double' || gestureKey === 'long') {
            const g = action.gestures && action.gestures[gestureKey];
            if (!g || g.on !== true) return send('none');
            runAction = { ...g, name: action.name, slot: action.slot };
        }
        // 录音类按键由设备本地执行：把动作名回给固件，让它在本地打开列表/切条/播放。
        // 这样 433 遥控键和物理槽位一样可以自由绑定录音动作。
        if (runAction.kind === 'rec') return send(`rec|${runAction.action}`);
        // 语音通话键同样由固件本地执行（接听/挂断/拨号/数字）。
        if (runAction.kind === 'talk') return send(`talk|${runAction.action}`);
        const result = await runEspAction(id, pageObj, pageNo, runAction,
            `第${pageNo}页 遥控${key.name}`);
        // 失败原因跟着 fail| 回给固件，直接显示在屏幕上（去掉换行和分隔符）。
        if (!result.ok) {
            const reason = String(result.msg || '执行失败').replace(/[|\r\n]+/g, ' ').slice(0, 80);
            return send(`fail|${reason}`);
        }
        if (result.sys) return send(`sys|${result.sys}`);
        return send('ok');
    });

    /** admin：读取设备级遥控键 + 最近捕获的编码。 */
    app.get('/api/admin/machines/:id/esp/rf', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        const machine = espMachineOrFail(req, res, id);
        if (!machine) return undefined;
        const now = nowMs();
        const recent = (espRfRecent.get(id) || []).filter((item) => now - item.at <= ESP_RF_RECENT_MS);
        return jsonOk(res, {
            keys: machine.espRfKeys,
            recent,
            max: MAX_ESP_RF_KEYS,
        });
    });

    /** admin：整表保存设备级遥控键（编码 + 名称）。 */
    app.put('/api/admin/machines/:id/esp/rf', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        const machine = espMachineOrFail(req, res, id);
        if (!machine) return undefined;
        const keys = normalizeEspRfKeys((req.body || {}).keys);
        const machines = readMachines();
        machines[id].espRfKeys = keys;
        delete machines[id].espRf;
        // 删除的遥控键可能还被页面按键引用：按新 id 集合重新归一，
        // 避免 id 被新键复用时旧绑定「复活」到别的遥控器上。
        machines[id].espPages = normalizeEspPages(machines[id].espPages, undefined, undefined, undefined,
            new Set(keys.map((item) => item.id)));
        saveMachines(machines);
        return jsonOk(res, { keys }, '已保存');
    });

    /**
     * admin：遥控设备目录（中控 / 电视）。
     *
     * 把 machines.json 里的 home/tv 记录映射成「一台设备一个实体」：
     * `entityId = remote.<设备主键>`，附带能力表与实时状态。
     * ESP 页面绑定 remoteTarget 后，按键就能从 capabilities 里挑命令。
     */
    app.get('/api/admin/remote/devices', requireAdmin, (req, res) => {
        const machines = readMachines();
        const devices = [];
        for (const machine of Object.values(machines)) {
            if (machine.kind !== 'home' && machine.kind !== 'tv') continue;
            const account = machine.commAccount || '';
            devices.push({
                entityId: remoteEntityId(machine.id),
                deviceId: machine.id,
                account,
                name: machine.nameSet ? machine.name : (machine.kind === 'home' ? '中控屏' : '电视'),
                kind: machine.kind,
                online: Boolean(machine.lastSeen) && nowMs() - machine.lastSeen <= MACHINE_ONLINE_MS,
                lastSeen: machine.lastSeen || 0,
                home: machine.currentHome || (machine.homes && machine.homes[0]) || '',
                state: remoteStateText(remoteStateOf(account)),
                fields: remoteStateFields(remoteStateOf(account)),
                capabilities: remoteCapabilities(machine.kind),
            });
        }
        devices.sort((a, b) => (Number(b.online) - Number(a.online)) || a.name.localeCompare(b.name));
        return jsonOk(res, { devices });
    });

    /**
     * 设备侧：拉取远程配置。用 key=value 纯文本逐行下发，固件按行解析即可，
     * 不需要在 MCU 上引入 JSON 解析器。
     */
    app.get('/api/device/esp/config', (req, res) => {
        const id = safeDeviceId(req.query.deviceId);
        const machines = readMachines();
        const machine = id ? machines[id] : null;
        if (!machine) return res.status(404).send('device not found');
        const cfg = normalizeEspCfg(machine.espCfg);
        const lines = [
            `ver=${cfg.ver}`,
            `role=${cfg.role}`,
            `master=${cfg.masterMac}`,
            `auto=${cfg.autoUpdate ? 1 : 0}`,
            `kwsquiet=${cfg.kwsQuietOnPlay ? 1 : 0}`,
            `kwsdiag=${cfg.kwsDiagnostic ? 1 : 0}`,
            `musickeep=${cfg.musicKeepScreen ? 1 : 0}`,
            `sleep=${cfg.idleSleep}`,
            `otachk=${cfg.otaCheckSec}`,
            `pir=${cfg.pirPin}`,
            `net=${cfg.netSlot}`,
            `batpin=${cfg.batPin}`,
            `batdiv=${cfg.batDiv}`,
            `npins=${cfg.pins.length}`,
            `recsec=${normalizeEspRecSec(machine.espRecSec)}`,
            // KWS 采集词表（全局）：固件按 | 分隔翻页选词；ver 变化时才知道要刷新。
            `kwsv=${kwsDataset.readWords().ver}`,
            `kws=${kwsDataset.readWords().words.map((w) => w.id).join('|')}`,
            // oled-7.67：中文显示名单独一行下发（id 仍用于上传/标签）。
            // 分隔符 | 与中文内容冲突时替换为空格，避免固件按 | 切错词数。
            `kwsname=${kwsDataset.readWords().words.map((w) => String(w.name || w.id).replace(/[|\r\n]/g, ' ')).join('|')}`,
            // oled-7.84：词 → 动作。id:code 用 | 分隔；code 为固件本地动作名
            // （next_page/prev_page/home_page/record/rec_inbox...），`@` 表示交给服务端执行
            // （HA / 手动控制 / 遥控），固件命中后调 /api/device/esp/kws。
            `kwsact=${kwsDataset.readWords().words.filter((w) => w.action).map((w) => {
                const a = w.action;
                const code = (a.kind === 'sys' || a.kind === 'rec') ? a.action : '@';
                return `${w.id}:${code}`;
            }).join('|')}`,
        ];
        cfg.pins.forEach((pin, index) => lines.push(`p${index + 1}=${pin}`));
        res.setHeader('Cache-Control', 'no-store');
        return res.type('text/plain; charset=utf-8').send(`${lines.join('\n')}\n`);
    });

    /** admin 页：读取远程配置（期望值 + 设备当前实际值）。 */
    app.get('/api/admin/machines/:id/devicecfg', requireAdmin, (req, res) => {
        const machine = espMachineOrFail(req, res, safeDeviceId(req.params.id));
        if (!machine) return undefined;
        const cfg = normalizeEspCfg(machine.espCfg);
        const now = machine.cfgNow || null;
        // 从未下发过配置时，用设备自报的实际值预填；否则后台弹窗是空的，
        // 直接点保存就会把设备现有配置（按键/角色/PIR 等）清空。
        if (!cfg.ver && now) {
            cfg.role = now.role === 'slave' ? 'slave' : 'master';
            cfg.masterMac = typeof now.master === 'string' ? now.master : '';
            cfg.autoUpdate = Number(now.auto) === 1;
            cfg.idleSleep = Number(now.sleep) || 0;
            const interval = Number(now.otachk);
            cfg.otaCheckSec = interval >= 300 && interval <= 21600 ? interval : 21600;
            cfg.pirPin = Number.isInteger(Number(now.pir)) ? Number(now.pir) : -1;
            cfg.netSlot = Math.min(8, Math.max(0, Number(now.net) || 0));
            cfg.batPin = Number.isInteger(Number(now.batpin)) ? Number(now.batpin) : -1;
            cfg.batDiv = Math.min(10, Math.max(1, Number(now.batdiv) || 2));
            cfg.musicKeepScreen = Number(now.musickeep) === 1;
            cfg.pins = Array.isArray(now.pins) ? now.pins.slice(0, MAX_ESP_BUTTONS) : [];
        }
        return jsonOk(res, {
            cfg,
            now,
            applied: Number(machine.cfgApplied) || 0,
        });
    });

    /** admin 页：保存远程配置。写入后 ver 变化，设备下次心跳拉取并应用。 */
    app.put('/api/admin/machines/:id/devicecfg', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        const machine = espMachineOrFail(req, res, id);
        if (!machine) return undefined;
        const cfg = normalizeEspCfg(req.body || {});
        cfg.ver = Math.floor(Date.now() / 1000);   // 秒级：设备端是 uint32
        const machines = readMachines();
        machines[id].espCfg = cfg;
        saveMachines(machines);
        return jsonOk(res, { cfg }, '已保存，设备下次心跳或唤醒时生效');
    });

    /** 语音播放音量：0~100，未配置时 70。 */
    function normalizeEspVolume(value, fallback = 70) {
        const n = Number(value);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(0, Math.min(100, Math.round(n)));
    }

    /** 单条录音上限：只允许 10/20/30 秒，未配置时 30 秒（16k/16bit 单声道）。 */
    function normalizeEspRecSec(value) {
        const n = Math.round(Number(value));
        return (n === 10 || n === 20 || n === 30) ? n : 30;
    }

    /**
     * 提问 VAD 的输入增益：1.0~16.0，未配置时 6.0。
     * 麦克风截成 16bit 后远场电平只有几十~几百，喂模型前要固定放大；
     * 太小收不到远处说话，太大会在近场削波（设备日志 sr stop 里的 clip 计数）。
     */
    function normalizeEspSrGain(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return 6;
        return Math.round(Math.max(1, Math.min(16, n)) * 10) / 10;
    }

    /** 统一麦克风固定增益倍数：1.0~32.0，未配置时 6.0。 */
    function normalizeEspAudioGain(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return 6;
        return Math.round(Math.max(1, Math.min(32, n)) * 10) / 10;
    }

    /** 说完后连续静音多久自动提交：500~3000ms，未配置时 1200ms。 */
    function normalizeEspSrSilenceMs(value) {
        const n = Math.round(Number(value));
        if (!Number.isFinite(n)) return 1200;
        return Math.max(500, Math.min(3000, n));
    }

    /**
     * 上传增益：1.0~16.0，未配置时 1.0（原始，不放大）。
     * 与 srGain 分开：srGain 只喂 VAD 模型，这个是乘进上传给后台的提问音频。
     */
    function normalizeEspRecGain(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return 1;
        return Math.round(Math.max(1, Math.min(16, n)) * 10) / 10;
    }

    /** 语音家长账号（ESP 设备专属，与电视的 parents 解耦）：只做格式裁剪，存在性在校验路由里查。 */
    function normalizeEspVoiceParents(value) {
        return normalizeStringList(value, MAX_PARENT_ACCOUNTS);
    }

    /** admin 页：读取某台 ESP 设备的页面配置 + 可选设备类型。 */
    app.get('/api/admin/machines/:id/pages', requireAdmin, (req, res) => {
        const machine = espMachineOrFail(req, res, safeDeviceId(req.params.id));
        if (!machine) return undefined;
        return jsonOk(res, {
            pages: machine.espPages,
            // 设备本机上报的槽位→GPIO，用于后台展示「实际引脚 / 未映射」。
            buttons: machine.espButtons,
            // 槽位显示名（1..8），屏幕底部提示与后台表格共用。
            slotNames: machine.espSlotNames || {},
            // 设备级 433 遥控键：页面槽位下拉的候选项。
            rfKeys: machine.espRfKeys || [],
            // 熄屏（人体感应）：人离开后多少秒熄屏，0 = 常亮。
            screen: normalizeEspScreen(machine.espScreen),
            // 电台字幕页标题行模板：留空表示沿用全局兜底 {station} {time:HH:mm}。
            radioTitleTpl: espRadioTitle.normalizeRadioTitleTemplate(machine.espRadioTitleTpl),
            radioTitleDefault: espRadioTitle.DEFAULT_RADIO_TITLE_TPL,
            // 音乐歌词页标题行模板：留空表示沿用全局兜底 {name}（与电台模板独立）。
            musicTitleTpl: espMusicTitle.normalizeMusicTitleTemplate(machine.espMusicTitleTpl),
            musicTitleDefault: espMusicTitle.DEFAULT_MUSIC_TITLE_TPL,
            // 来电铃声（设备级）：后台音乐库曲目 id，空串 = 固件本地提示音。
            ringtone: machine.espRingtone || '',
            // 供后台预览按同一服务时区渲染（与设备实际显示一致）。
            espTimezone: Number.isFinite(Number(machine.espTimezone)) ? Number(machine.espTimezone) : 480,
            // 语音播放音量（0~100）。
            volume: normalizeEspVolume(machine.espVolume),
            // 设备上次心跳上报的实际音量（0=静音）；与 volume 不同说明设备本地调过。
            volNow: Number.isFinite(Number(machine.espVolNow)) && machine.espVolNow !== null && machine.espVolNow !== ''
                ? Math.max(0, Math.min(100, Math.round(Number(machine.espVolNow)))) : null,
            // 单条录音上限（秒）：10/20/30。
            recSec: normalizeEspRecSec(machine.espRecSec),
            // 统一麦克风自动增益上限 / 说完静音判定。
            audioGain: normalizeEspAudioGain(machine.espAudioGain ?? machine.espRecGain ?? machine.espSrGain),
            srSilenceMs: normalizeEspSrSilenceMs(machine.espSrSilenceMs),
            // 语音家长账号：家长端「语音留言」只列出这里勾选的账号所属设备。
            voiceParents: normalizeEspVoiceParents(machine.espVoiceParents),
            // 智能应答「当地天气城市」：问题里没点名城市时按这台设备的当地城市答。
            localWeatherCity: String(machine.localWeatherCity || ''),
            weatherCities: espSys.readCities(),
            types: deviceTypeService.list(),
        });
    });

    /** admin 页：整表保存页面配置（每页含显示类型/绑定 + 按键表）。 */
    app.put('/api/admin/machines/:id/pages', requireAdmin, (req, res) => {
        const id = safeDeviceId(req.params.id);
        const machine = espMachineOrFail(req, res, id);
        if (!machine) return undefined;
        const body = req.body || {};
        const machines = readMachines();
        // 遥控键和设备级配置一起提交，保证「刚学习还没单独保存」的键能立即被页面引用。
        if (body.rfKeys !== undefined) {
            machines[id].espRfKeys = normalizeEspRfKeys(body.rfKeys);
            delete machines[id].espRf;
        }
        const rfIds = new Set((machines[id].espRfKeys || []).map((item) => item.id));
        // 只有真的带了 pages 才整表替换：只改单个设备级参数（音量/增益）时
        // 前端不传 pages，若无条件归一化会把已有页面整段清空。
        if (body.pages !== undefined) {
            machines[id].espPages = normalizeEspPages(body.pages, undefined, undefined, undefined, rfIds);
        }
        // 槽位显示名是设备级配置；老后台没传时保留原值。
        if (body.slotNames !== undefined) {
            machines[id].espSlotNames = normalizeEspSlotNames(body.slotNames);
        }
        // 熄屏（人体感应）也是设备级配置；没传时保留原值。
        if (body.screen !== undefined) {
            machines[id].espScreen = normalizeEspScreen(body.screen);
        }
        // 电台字幕页标题行模板（设备级覆盖）；没传时保留原值，传空串 = 回到全局兜底。
        if (body.radioTitleTpl !== undefined) {
            machines[id].espRadioTitleTpl = espRadioTitle.normalizeRadioTitleTemplate(body.radioTitleTpl);
        }
        // 音乐歌词页标题行模板（设备级覆盖，与电台独立）；没传时保留原值，传空串 = 回到全局兜底。
        if (body.musicTitleTpl !== undefined) {
            machines[id].espMusicTitleTpl = espMusicTitle.normalizeMusicTitleTemplate(body.musicTitleTpl);
        }
        // 来电铃声（设备级）：后台音乐库曲目 id；没传时保留原值，传空串 = 本地提示音。
        if (body.ringtone !== undefined) {
            const rid = String(body.ringtone || '').trim();
            machines[id].espRingtone = /^[A-Za-z0-9_-]{1,40}$/.test(rid) ? rid : '';
        }
        // 语音音量（设备级）；没传时保留原值。
        // oled-8.14：只有真的改过才换时间戳——每次保存都换的话，设备本地调的音量
        // 会被下一次保存顶掉；时间戳不变，设备就继续用自己的值。
        if (body.volume !== undefined) {
            const nextVolume = normalizeEspVolume(body.volume);
            if (nextVolume !== normalizeEspVolume(machines[id].espVolume)) {
                machines[id].espVolumeAt = Date.now();
            }
            machines[id].espVolume = nextVolume;
        }
        // 单条录音上限（设备级）；没传时保留原值。
        if (body.recSec !== undefined) {
            machines[id].espRecSec = normalizeEspRecSec(body.recSec);
        }
        // 统一麦克风自动增益上限（设备级）；没传时保留原值。
        if (body.audioGain !== undefined) {
            machines[id].espAudioGain = normalizeEspAudioGain(body.audioGain);
        }
        // 兼容旧后台字段：保存旧字段时同步到统一增益。
        if (body.audioGain === undefined && body.recGain !== undefined) {
            machines[id].espAudioGain = normalizeEspAudioGain(body.recGain);
        } else if (body.audioGain === undefined && body.srGain !== undefined) {
            machines[id].espAudioGain = normalizeEspAudioGain(body.srGain);
        }
        if (body.srSilenceMs !== undefined) {
            machines[id].espSrSilenceMs = normalizeEspSrSilenceMs(body.srSilenceMs);
        }
        // 语音家长（设备级）：账号必须存在且为 parent/admin，避免绑定到普通用户。
        if (body.voiceParents !== undefined) {
            if (!Array.isArray(body.voiceParents)) return jsonFail(res, 'voiceParents 必须是账号数组');
            const usersByName = new Map(listUsers().map((user) => [user.name, user]));
            const requested = normalizeEspVoiceParents(body.voiceParents);
            for (const name of requested) {
                const user = usersByName.get(name);
                if (!user) return jsonFail(res, `家长账号不存在：${name}`);
                if (user.role !== 'parent' && user.role !== 'admin') {
                    return jsonFail(res, `账号不是家长角色：${name}`);
                }
            }
            machines[id].espVoiceParents = requested;
        }
        // 智能应答「当地天气城市」：只接受城市表内 id（auto 或空也可）。
        if (body.localWeatherCity !== undefined) {
            const cityId = String(body.localWeatherCity || '').trim().slice(0, 24);
            const valid = !cityId || cityId === 'auto' || espSys.readCities().some((c) => c.id === cityId);
            if (!valid) return jsonFail(res, '当地天气城市不在城市表里，请先在「天气城市表」新增');
            machines[id].localWeatherCity = cityId;
        }
        // 迁移落盘：旧字段不再保留，避免下次读取又走迁移分支。
        delete machines[id].espActions;
        delete machines[id].espDisplay;
        saveMachines(machines);
        const pages = machines[id].espPages || [];
        const buttonCount = pages.reduce((sum, page) => sum + page.buttons.length, 0);
        console.log(`[esp] ${id} 页面已更新：${pages.length} 页 / ${buttonCount} 个按键`);
        return jsonOk(res, { pages }, '已保存');
    });

    /* ---- 「配置」页：把原本要登机器改的天气 key / 转发令牌收编到后台 ---- */

    const forwardConfigFile = path.join(datasDir, 'forward_config.json');

    function maskSecret(value) {
        const s = String(value || '');
        return !s ? '' : (s.length <= 8 ? '******' : s.slice(0, 3) + '****' + s.slice(-4));
    }

    /**
     * GET /api/admin/settings：天气服务（心知 V3）+ 文件转发（yuntu）。
     * 密钥一律打码返回；前端 value 恒空，只有真改才提交新值，空串=不修改。
     */
    app.get('/api/admin/settings', requireAdmin, (req, res) => {
        try {
            const weather = espSys.publicWeatherCfg();
            const fwd = readJson(forwardConfigFile, {}) || {};
            return jsonOk(res, {
                weather,
                forward: {
                    enabled: fwd.enabled !== false,
                    espAudioEnabled: fwd.espAudioEnabled !== false,
                    baseUrl: String(fwd.baseUrl || ''),
                    serviceToken: maskSecret(fwd.serviceToken),
                    hasServiceToken: !!String(fwd.serviceToken || ''),
                    timeoutMs: Number(fwd.timeoutMs) || 30000,
                    retries: Number(fwd.retries) || 2,
                    originServer: String(fwd.originServer || ''),
                },
            });
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** PUT /api/admin/settings：只改提交的分区，保留配置里其它字段（excludePatterns 等）。 */
    app.put('/api/admin/settings', requireAdmin, (req, res) => {
        try {
            const body = req.body || {};
            const w = body.weather && typeof body.weather === 'object' ? body.weather : null;
            const f = body.forward && typeof body.forward === 'object' ? body.forward : null;
            if (!w && !f) return jsonFail(res, '没有可保存的分区（weather / forward）');

            if (w) {
                const patch = {};
                for (const k of ['key', 'host', 'defaultCity', 'ipGeoHost', 'ipGeoHostB']) {
                    if (w[k] !== undefined) patch[k] = String(w[k]).trim();
                }
                espSys.saveWeatherCfg(patch);
            }
            if (f) {
                const cfg = readJson(forwardConfigFile, {}) || {};
                if (f.enabled !== undefined) cfg.enabled = !!f.enabled;
                if (f.espAudioEnabled !== undefined) cfg.espAudioEnabled = !!f.espAudioEnabled;
                if (typeof f.baseUrl === 'string' && f.baseUrl.trim()) {
                    cfg.baseUrl = f.baseUrl.trim().replace(/\/+$/, '');
                }
                if (typeof f.serviceToken === 'string' && f.serviceToken.trim()) {
                    cfg.serviceToken = f.serviceToken.trim(); // 空串=不修改，打码串前端不会原样提交
                }
                if (f.timeoutMs !== undefined) cfg.timeoutMs = Math.max(1000, Math.min(120000, Number(f.timeoutMs) || 30000));
                if (f.retries !== undefined) cfg.retries = Math.max(0, Math.min(5, Number(f.retries) || 0));
                writeJson(forwardConfigFile, cfg);
            }
            console.log('[admin] 配置已保存' + (w ? ' [天气]' : '') + (f ? ' [转发]' : ''));
            return jsonOk(res, null, '已保存');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** POST /api/admin/settings/weather/test：用当前配置取一次默认城市实况，验证 key 是否可用。 */
    app.post('/api/admin/settings/weather/test', requireAdmin, async (req, res) => {
        try {
            const cfg = espSys.readWeatherCfg();
            if (!cfg.key) return jsonFail(res, '尚未配置心知天气 key');
            const hit = await espSys.weatherNowFor({ id: '_test', name: cfg.defaultCity, location: cfg.defaultCity });
            if (!hit) return jsonFail(res, '取数失败，请检查 key / host 是否正确');
            return jsonOk(res, { city: cfg.defaultCity, value: hit }, '取数成功：' + cfg.defaultCity + ' ' + hit);
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /* ---- ESP 天气城市映射表（sys.weather.<id> 的唯一真源，仅 admin 一处维护）---- */

    /** 读映射表 + 缓存状态 + 各 id 被多少模板引用（删除前提示用）。 */
    app.get('/api/admin/weather/cities', requireAdmin, (req, res) => {
        try {
            const cities = espSys.readCities();
            // 现场扫一遍模板，统计每个 id 被引用次数（删除前提示用）。
            const refCounts = {};
            for (const machine of Object.values(readMachines())) {
                for (const page of (machine.espPages || [])) {
                    for (const tpl of [page.tplMain, page.tplSub]) {
                        const re = /\{sys\.weather\.([a-zA-Z0-9_]+)\}/g;
                        let m;
                        while ((m = re.exec(String(tpl || ''))) !== null) {
                            refCounts[m[1]] = (refCounts[m[1]] || 0) + 1;
                        }
                    }
                }
            }
            // 种子名单只读展示：让 admin 看得见与 weather_cities.txt 的差异，
            // 但不能反向写入（home/tv 那份名单是独立副本）。
            const seedPath = path.join(datasDir, 'screen', 'datas', 'weather_cities.txt');
            const seedNames = fs.existsSync(seedPath)
                ? fs.readFileSync(seedPath, 'utf8').split(/[\r\n,，]+/).map((s) => s.trim()).filter(Boolean)
                : [];
            return jsonOk(res, {
                cities,
                refCounts,
                cache: espSys.cacheStatus(),
                seedNames,
            });
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** 新增城市：自动生成拼音 id，冲突降级全拼/序号；id 落库后不可改。 */
    app.post('/api/admin/weather/cities', requireAdmin, (req, res) => {
        try {
            const body = req.body || {};
            const name = String(body.name || '').trim().slice(0, 20);
            if (!name) return jsonFail(res, '城市名不能为空');
            const cities = espSys.readCities();
            if (cities.some((c) => c.name === name)) return jsonFail(res, `「${name}」已存在`);
            const gen = espSys.generateCityId(name, cities);
            const location = String(body.location || '').trim().slice(0, 40) || name;
            cities.push({ id: gen.id, name, location });
            espSys.saveCities(cities);
            console.log(`[esp] 新增天气城市 ${name} → ${gen.id}${gen.note ? `（${gen.note}）` : ''}`);
            return jsonOk(res, { city: { id: gen.id, name, location }, note: gen.note, cities }, '已新增');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** 改城市名 / location（不改 id；缓存 key = id，改名不影响命中）。 */
    app.put('/api/admin/weather/cities/:id', requireAdmin, (req, res) => {
        try {
            const id = String(req.params.id || '').trim().toLowerCase();
            if (id === 'auto') return jsonFail(res, '「自动」为固定项，不可修改');
            const cities = espSys.readCities();
            const idx = cities.findIndex((c) => c.id === id);
            if (idx < 0) return jsonFail(res, '城市不存在');
            const body = req.body || {};
            const updated = Object.assign({}, cities[idx]);
            if (body.name !== undefined) {
                const name = String(body.name).trim().slice(0, 20);
                if (name) updated.name = name;
            }
            if (body.location !== undefined) {
                const location = String(body.location).trim().slice(0, 40);
                if (location) updated.location = location;
            }
            cities[idx] = updated;
            espSys.saveCities(cities);
            return jsonOk(res, { city: updated, cities }, '已更新');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** 删除城市：有模板引用则禁止删，逼用户先替换变量。 */
    app.delete('/api/admin/weather/cities/:id', requireAdmin, (req, res) => {
        try {
            const id = String(req.params.id || '').trim().toLowerCase();
            if (id === 'auto') return jsonFail(res, '「自动」为固定项，不可删除');
            const cities = espSys.readCities();
            if (!cities.some((c) => c.id === id)) return jsonFail(res, '城市不存在');
            let count = 0;
            for (const machine of Object.values(readMachines())) {
                for (const page of (machine.espPages || [])) {
                    for (const tpl of [page.tplMain, page.tplSub]) {
                        const re = new RegExp(`\\{sys\\.weather\\.${id}\\}`, 'g');
                        count += (String(tpl || '').match(re) || []).length;
                    }
                }
            }
            if (count > 0) {
                return jsonFail(res, `有 ${count} 处模板仍在使用 {sys.weather.${id}}，请先替换再删除`);
            }
            espSys.saveCities(cities.filter((c) => c.id !== id));
            return jsonOk(res, { cities: espSys.readCities() }, '已删除');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** 从 weather_cities.txt 重新导入种子：只补缺失城市名，不覆盖已有 id。 */
    app.post('/api/admin/weather/cities/reseed', requireAdmin, (req, res) => {
        try {
            const seedPath = path.join(datasDir, 'screen', 'datas', 'weather_cities.txt');
            const seedText = fs.existsSync(seedPath) ? fs.readFileSync(seedPath, 'utf8') : '';
            const seedNames = seedText.split(/[\r\n,，]+/).map((s) => s.trim()).filter(Boolean);
            const cities = espSys.readCities();
            const existingNames = new Set(cities.map((c) => c.name));
            const added = [];
            for (const name of seedNames) {
                if (name === '自动' || existingNames.has(name)) continue;
                const gen = espSys.generateCityId(name, cities.concat(added));
                added.push({ id: gen.id, name, location: name });
                existingNames.add(name);
            }
            if (added.length) espSys.saveCities(cities.concat(added));
            return jsonOk(res, { added, cities: espSys.readCities(), seedNames }, `已补入 ${added.length} 个城市`);
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /* ---- 设备类型字典 CRUD（S3）：home 与 ESP 共用的唯一真源 ---- */
    app.get('/api/admin/device-types', requireAdmin, (req, res) => {
        return jsonOk(res, { types: deviceTypeService.list() });
    });

    app.post('/api/admin/device-types', requireAdmin, (req, res) => {
        const body = req.body || {};
        const key = String(body.key == null ? '' : body.key);
        try {
            // 新格式可同时保存 dict / rules / card / wrappers / priority / meta；旧格式只给 dict。
            const hasRulePatch = body.rules != null || body.card != null || body.wrappers != null
                || body.priority != null || body.meta != null;
            const patch = hasRulePatch
                ? { dict: body.dict, rules: body.rules, card: body.card, wrappers: body.wrappers, priority: body.priority, meta: body.meta }
                : (body.dict || {});
            const updated = deviceTypeService.update(key, patch);
            const sent = pushConfigForDeviceTypes();
            console.log(`[deviceTypes] 更新类型 ${key || '通用兜底'}（规则 ${updated.rules.length} 条），字典同步生效，config 推送 ${sent} 台`);
            return jsonOk(res, { type: updated, revision: deviceTypeService.version(), pushed: sent }, '字典已保存，在线设备自动更新布局');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** admin：新建自定义设备类型（规则引擎支持动态类型）。 */
    app.post('/api/admin/device-types/create', requireAdmin, (req, res) => {
        const body = req.body || {};
        try {
            const created = deviceTypeService.create(body.key, {
                label: body.label, icon: body.icon, color: body.color,
                rules: body.rules, card: body.card, wrappers: body.wrappers, priority: body.priority,
            });
            const sent = pushConfigForDeviceTypes();
            console.log(`[deviceTypes] 新建类型 ${created.key}（${created.label}），config 推送 ${sent} 台`);
            return jsonOk(res, { type: created, revision: deviceTypeService.version(), pushed: sent }, '类型已创建，在线设备自动更新');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** admin：规则命中测试——传一组实体，返回判定结果（单一真源，前端不自己算）。
     *  可传 types（编辑器当前态，含未保存改动）以便不保存也能试；不传则用已保存规则。
     *  附带 includeAll 返回全部命中类型，便于看清裁决过程。 */
    app.post('/api/admin/device-types/classify', requireAdmin, (req, res) => {
        try {
            const body = req.body || {};
            const entities = Array.isArray(body.entities) ? body.entities : [];
            const types = Array.isArray(body.types) ? body.types : deviceTypeService.list();
            const result = deviceTypes.classify(entities, types, { includeAll: true });
            return jsonOk(res, { result });
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /**
     * admin：全局判定测试——用「编辑器当前态」的规则对所有 HA 设备跑一遍判定，
     * 返回每台设备最新被识别的类型。前端据 currentKey 高亮当前编辑类型命中的设备。
     * 不传 types 则用已保存规则；onlyVisible=true 时只返回「显示到中控屏」的设备。
     */
    app.post('/api/admin/device-types/classify-all', requireAdmin, async (req, res) => {
        try {
            const body = req.body || {};
            const types = Array.isArray(body.types) ? body.types : deviceTypeService.list();
            const onlyVisible = body.onlyVisible === true;
            const catalog = await haCatalogService.getCatalog();
            const visibility = haDeviceVisibilityService.list();
            const devices = catalog.devices || [];
            const results = [];
            for (const dev of devices) {
                const visible = Object.prototype.hasOwnProperty.call(visibility, dev.id) ? visibility[dev.id] : null;
                if (onlyVisible && visible === false) continue;
                const entities = (dev.entities || []).map((e) => ({
                    id: e.id, domain: e.domain, name: e.name, state: e.state,
                    attrs: e.attributes || {},
                    device: {
                        name: dev.name || '',
                        model: dev.model || '',
                        manufacturer: dev.manufacturer || '',
                    },
                }));
                const hit = deviceTypes.classify(entities, types, { includeAll: true });
                results.push({
                    id: dev.id,
                    name: dev.name,
                    areaName: dev.areaName || '',
                    visible,
                    key: hit ? hit.key : '',
                    label: hit ? hit.label : '',
                    specificity: hit ? hit.specificity : 0,
                    priority: hit ? hit.priority : 5,
                    allHits: hit ? (hit.allHits || []).map((h) => ({ key: h.key, label: h.label })) : [],
                    // 卡片预览用真实设备数据渲染：带上实体当前 state/attributes，
                    // 前端按 entity_id 后缀填充 {s:xxx}/{a:xxx.attr}/{id:xxx} 等占位符。
                    entities: entities.map((e) => ({
                        id: e.id, domain: e.domain, name: e.name, state: e.state, attrs: e.attrs,
                    })),
                });
            }
            // 非 HA 设备（TV端 / ESP32-S3/C6）的虚拟实体也要参与判定，
            // 否则 device.kind / device.fwTarget 规则永远测不到它们。
            // 注意：小米盒子属于上面的 HA 设备，绝不在这里重复生成。
            const rawMachines = readJson(machinesFile, {}) || {};
            for (const [id, raw] of Object.entries(rawMachines)) {
                const machine = normalizeMachine(id, raw);
                const isTv = (String(raw && raw.kind || '') === 'tv' || machine.kind === 'tv');
                const fwTarget = String(machine.fwTarget || '').toLowerCase();
                const category = isTv ? 'tv_terminal'
                    : (fwTarget === 'esp32s3' ? 'esp32_s3'
                        : (fwTarget === 'esp32c6' ? 'esp32_c6' : ''));
                if (!category) continue;
                const virtualId = `${category}.${id}`;
                const placement = normalizePlacement(raw && raw.placement);
                const online = machine.lastSeen && (Date.now() - machine.lastSeen < MACHINE_ONLINE_MS);
                const entity = {
                    id: virtualId,
                    domain: isTv ? 'media_player' : 'esp',
                    name: machine.name || id,
                    state: online ? 'online' : 'offline',
                    attrs: {},
                    device: {
                        name: machine.name || '',
                        model: machine.model || '',
                        manufacturer: '',
                        kind: machine.kind || '',
                        platform: machine.platform || '',
                        fwTarget,
                    },
                };
                const hit = deviceTypes.classify([entity], types, { includeAll: true });
                const visible = Object.prototype.hasOwnProperty.call(visibility, virtualId) ? visibility[virtualId] : null;
                results.push({
                    id: virtualId,
                    name: entity.name,
                    areaName: [placement.home, placement.room].filter(Boolean).join(' '),
                    visible,
                    key: hit ? hit.key : '',
                    label: hit ? hit.label : '',
                    specificity: hit ? hit.specificity : 0,
                    priority: hit ? hit.priority : 5,
                    allHits: hit ? (hit.allHits || []).map((h) => ({ key: h.key, label: h.label })) : [],
                    entities: [{
                        id: entity.id, domain: entity.domain, name: entity.name,
                        state: entity.state, attrs: {},
                    }],
                });
            }
            return jsonOk(res, { results, total: results.length });
        } catch (error) {
            console.error('[admin] 全局判定测试失败:', error.message);
            return jsonFail(res, `全局判定测试失败：${error.message}`);
        }
    });

    app.post('/api/admin/device-types/reset', requireAdmin, (req, res) => {
        const key = String((req.body || {}).key == null ? '' : (req.body || {}).key);
        try {
            const type = deviceTypeService.reset(key);
            const sent = pushConfigForDeviceTypes();
            return jsonOk(res, { type, revision: deviceTypeService.version(), pushed: sent }, '已恢复默认规则，在线设备自动更新');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** admin 页：HA 地址 / 令牌（令牌回显为布尔值，不明文下发）。 */
    app.get('/api/admin/ha', requireAdmin, (req, res) => jsonOk(res, haConfigView()));

    /**
     * admin 页：HA 实体目录（按「家 → 房间」分组，含每个实体可用的动作）。
     *
     * 前端不直连 HA——令牌不下发到浏览器，由服务端代取。
     * query.refresh=1 时跳过缓存强制重取。
     */
    app.get('/api/admin/ha/entities', requireAdmin, async (req, res) => {
        try {
            const refresh = req.query && req.query.refresh === '1';
            const catalog = await haCatalogService.getCatalog(refresh);
            return jsonOk(res, {
                homes: catalog.homes,
                entities: catalog.entities,
                domains: catalog.domains,
                cached: catalog.cached === true,
                updatedAt: Date.now(),
            });
        } catch (error) {
            console.error('[ha] 拉取实体目录失败:', error.message);
            return jsonFail(res, `拉取 HA 实体目录失败：${error.message}`);
        }
    });

    /**
     * admin「软硬件设备归属」页：把 HA 设备与自有设备放在一起，但保持分类隔离。
     *
     * - HA 设备（含小米盒子 tv_box）：来自 HA catalog，区域来自 HA area，只读。
     *   小米盒子只在 subtype 标记 tv_box，绝不把自有 TV 端并进这一类。
     * - TV端（machines.kind=tv）与 ESP32-S3/C6（machines.fwTarget）：来自设备表，
     *   区域来自设备级 placement，可编辑；id 用虚拟前缀，和 HA id 不冲突。
     */
    app.get('/api/admin/device-placements', requireAdmin, async (req, res) => {
        try {
            const refresh = req.query && req.query.refresh === '1';
            const catalog = await haCatalogService.getCatalog(refresh);
            const visibility = haDeviceVisibilityService.list();
            const hasVis = (id) => Object.prototype.hasOwnProperty.call(visibility, id);
            const devices = [];

            for (const d of (catalog.devices || [])) {
                const model = String(d.model || '');
                devices.push({
                    id: d.id,
                    machineId: '',
                    category: 'ha_device',
                    // 小米盒子是 HA 设备；tv_box 只是它的 subtype，和自有 TV 端无关。
                    subtype: model.indexOf('xiaomi.tvbox.') === 0 ? 'tv_box' : '',
                    name: d.name || d.id,
                    nameSource: 'ha',
                    home: d.home || '',
                    room: d.room || '',
                    areaName: d.areaName || '',
                    source: 'ha_area',
                    // HA 设备不走 device.kind / device.fwTarget 判定，留空便于列表统一展示。
                    kind: '',
                    fwTarget: '',
                    version: '',
                    battery: d.battery || '',
                    entityCount: (d.entities || []).length,
                    visible: hasVis(d.id) ? visibility[d.id] : null,
                    editable: false,
                });
            }

            const rawMachines = readJson(machinesFile, {}) || {};
            for (const [id, raw] of Object.entries(rawMachines)) {
                const machine = normalizeMachine(id, raw);
                const isTv = (String(raw && raw.kind || '') === 'tv' || machine.kind === 'tv');
                const fwTarget = String(machine.fwTarget || '').toLowerCase();
                const category = isTv ? 'tv_terminal'
                    : (fwTarget === 'esp32s3' ? 'esp32_s3'
                        : (fwTarget === 'esp32c6' ? 'esp32_c6' : ''));
                if (!category) continue;
                const virtualId = `${category}.${id}`;
                const placement = normalizePlacement(raw && raw.placement);
                devices.push({
                    id: virtualId,
                    machineId: id,
                    category,
                    subtype: '',
                    // 未命名设备显示它自己上报的账号（如 board.home.47e8df5d0a7b7f90），
                    // 比统一显示「未命名设备」更容易定位；nameSet 仍保留，备注优先级更高。
                    name: machine.nameSet ? machine.name : (machine.commAccount || machine.name || id),
                    nameSource: machine.nameSet ? 'remark' : (machine.commAccount ? 'commAccount' : 'unnamed'),
                    home: placement.home,
                    room: placement.room,
                    areaName: '',
                    source: 'placement',
                    // 与判定规则一一对应：TV端 kind=tv；ESP 用 fwTarget 区分 S3/C6。
                    kind: machine.kind || '',
                    fwTarget,
                    version: machine.commVersion || machine.appVersion || '',
                    battery: machine.batteryMv ? `${(machine.batteryMv / 1000).toFixed(2)}V` : '',
                    entityCount: 1,
                    visible: hasVis(virtualId) ? visibility[virtualId] : null,
                    editable: true,
                });
            }

            return jsonOk(res, {
                devices,
                // 供页面家庭/房间输入框做候选提示：HA 已有的家庭与房间，减少手填错字。
                // 仍允许自定义输入，不限制用户填 HA 里尚不存在的归属。
                homes: catalog.homes || [],
                cached: catalog.cached === true,
                updatedAt: Date.now(),
            });
        } catch (error) {
            console.error('[admin] 软硬件设备归属列表失败:', error.message);
            return jsonFail(res, `拉取软硬件设备归属失败：${error.message}`);
        }
    });

    /**
     * admin：「HA 设备」页数据——按 device_id 聚合的 HA 设备清单，
     * 附带每台设备的「是否显示到中控屏」开关状态（三态）。
     * 复用 haCatalogService 的缓存，不额外向 HA 发请求。
     */
    app.get('/api/admin/ha/devices', requireAdmin, async (req, res) => {
        try {
            const refresh = req.query && req.query.refresh === '1';
            const catalog = await haCatalogService.getCatalog(refresh);
            const visibility = haDeviceVisibilityService.list();
            const devices = (catalog.devices || []).map((d) => ({
                ...d,
                entityCount: (d.entities || []).length,
                visible: Object.prototype.hasOwnProperty.call(visibility, d.id) ? visibility[d.id] : null,
            }));
            return jsonOk(res, {
                devices,
                cached: catalog.cached === true,
                updatedAt: Date.now(),
            });
        } catch (error) {
            console.error('[admin] 拉取 HA 设备列表失败:', error.message);
            return jsonFail(res, `拉取 HA 设备列表失败：${error.message}`);
        }
    });

    /** admin：设置单台 / 批量 HA 设备的「是否显示到中控屏」。 */
    app.post('/api/admin/ha/devices/visibility', requireAdmin, (req, res) => {
        try {
            const body = req.body || {};
            let changed;
            if (Array.isArray(body.items)) {
                changed = haDeviceVisibilityService.setMany(body.items);
            } else {
                const deviceId = String(body.deviceId || '');
                if (!deviceId) return jsonFail(res, 'deviceId 不能为空');
                if (typeof body.visible !== 'boolean') return jsonFail(res, 'visible 必须是布尔值');
                changed = [haDeviceVisibilityService.set(deviceId, body.visible)];
            }
            return jsonOk(res, { changed }, '已保存');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** admin：清除某设备的显式显示配置（回归「未配置=保持现状」）。 */
    app.post('/api/admin/ha/devices/visibility/reset', requireAdmin, (req, res) => {
        try {
            const deviceId = String((req.body || {}).deviceId || '');
            if (!deviceId) return jsonFail(res, 'deviceId 不能为空');
            return jsonOk(res, haDeviceVisibilityService.remove(deviceId), '已恢复默认');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    app.put('/api/admin/ha', requireAdmin, (req, res) => {
        const body = req.body || {};
        const raw = readJson(haFile, {}) || {};
        const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim().slice(0, 200) : (raw.baseUrl || '');
        let token = typeof raw.token === 'string' ? raw.token : '';
        // 清除令牌必须走 /api/admin/ha/clear-token（二次确认 + 管理员密码），
        // 普通保存接口不再接受 clearToken，避免误触或被绕过。
        if (typeof body.token === 'string' && body.token.trim()) token = body.token.trim();
        writeJson(haFile, { baseUrl, token });
        console.log(`[esp] HA 连接信息已更新: ${baseUrl || '(空)'} token=${token ? '已设置' : '未设置'}`);
        return jsonOk(res, haConfigView(), '已保存');
    });

    // 清除 HA 令牌：高风险操作，必须校验当前登录管理员的密码。
    // 用内存级失败计数防爆破；只按 用户|IP 记，不写盘、不触发登录封禁（避免把管理页锁死）。
    const haClearAttempts = new Map();
    app.post('/api/admin/ha/clear-token', requireAdmin, (req, res) => {
        try {
            const name = (req.adminUser && req.adminUser.name) || '';
            const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
            const ip = normalizeIp(req.ip || req.socket.remoteAddress);
            const key = `${name}|${ip}`;
            const now = nowMs();
            const prev = haClearAttempts.get(key);
            if (prev && prev.until > now && prev.count >= 5) {
                return jsonFail(res, '密码错误次数过多，请 10 分钟后再试', 429, 429);
            }
            const file = passwordPath(name);
            const stored = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
            if (!name || !stored || !password || stored !== hashPassword(password)) {
                const next = prev && prev.until > now
                    ? { count: prev.count + 1, until: prev.until }
                    : { count: 1, until: now + 10 * 60 * 1000 };
                haClearAttempts.set(key, next);
                console.log(`[admin] HA 令牌清除密码校验失败: ${name} from ${ip}`);
                return jsonFail(res, '管理员密码错误');
            }
            haClearAttempts.delete(key);
            const raw = readJson(haFile, {}) || {};
            writeJson(haFile, { baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '', token: '' });
            console.log(`[admin] HA 令牌已清除 by ${name} from ${ip}`);
            return jsonOk(res, haConfigView(), '令牌已清除');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    // ------------------------------------------------------------ ESP 固件升级（OTA）
    //
    // 发布流程：本地编译出 .bin → admin 页上传并填版本号 → 设备心跳时比对版本，
    // 不一致就在屏幕提示，用户在设备本地设置页点「立即升级」从本服务下载写入
    // 分区方案必须是双 app 槽（no_fs / min_spiffs / 自定义 4MB 双槽）。

    const FW_VERSION_RE = /^[A-Za-z0-9._-]{1,32}$/;
    // 各轨道的 app 槽大小（分区表 ota_0 的 Size）。超过它的 bin 设备端写不完就回滚，
    // 与其发上去让设备反复失败，不如在上传时直接拒绝。
    // - esp32s3（主机）：partitions_s3.csv 已线刷 —— 4MB 双 OTA 槽（app 槽 0x400000）
    //   + model 分区 0x810000/0x3E0000 放 VADNet 模型（srmodels.bin 3340296B）；
    //   【铁律】不得再自行删掉 model 分区，详见 docs/esp32s3-host-partitions.md。
    // - esp32c6（从机）：仍是内置 no_fs（4MB flash，app 槽 0x1F0000），无 esp-sr，不用 VADNet。
    const FW_APP_SLOT = { esp32s3: 0x400000, esp32c6: 0x1F0000 };
    const firmwareUpload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 8 * 1024 * 1024 },
    });

    // 固件按芯片分轨：esp32s3（默认，兼容旧客户端不传 target）/ esp32c6。
    // 角色（主机/从机）不参与分轨，同一芯片共用一份固件。
    const FW_TARGETS = {
        esp32s3: { bin: firmwareBin, meta: firmwareMeta },
        esp32c6: { bin: firmwareBinC6, meta: firmwareMetaC6 },
    };

    function firmwareTarget(value) {
        const target = String(value || '').trim().toLowerCase();
        return FW_TARGETS[target] ? target : 'esp32s3';
    }

    function readFirmwareMeta(target) {
        const paths = FW_TARGETS[firmwareTarget(target)];
        const raw = readJson(paths.meta, null);
        if (!raw || typeof raw !== 'object') return null;
        if (!FW_VERSION_RE.test(String(raw.version || ''))) return null;
        if (!fs.existsSync(paths.bin)) return null;
        return {
            target: firmwareTarget(target),
            version: String(raw.version),
            size: Number(raw.size) || fs.statSync(paths.bin).size,
            sha256: typeof raw.sha256 === 'string' ? raw.sha256 : '',
            notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 200) : '',
            uploadedAt: Number(raw.uploadedAt) || 0,
        };
    }

    // ---- OTA 升级租约（oled-7.76，替代上一版的灰度名单）----
    // 灰度在运维上不可行：家里/园里的屏没法逐台去后台点「远程更新」。
    // 改成「同一个 target 同时只允许一台下载」：设备查到有新版本就来取租约，
    // 别人正占着就当作「本轮没有更新」，等下次心跳再来，天然错峰、不会并发抢带宽。
    // 租约在响应结束（下载完/连接断开）立即释放；另有 5 分钟硬超时兜底，
    // 设备下载中掉电/卡死也不会把锁永久占住（否则全家的屏都升不了级）。
    const OTA_LEASE_MS = 5 * 60 * 1000;
    // 固件发完后继续保留的窗口：够设备「校验 + 烧写 + 重启 + 首次心跳」。
    // 90 秒后自动释放，不让一台失败的设备把锁占满 5 分钟。
    const OTA_SETTLE_MS = 90 * 1000;
    const otaLease = new Map();          // target -> { holder, at, expiresAt }

    /** 当前有效租约；已过期则顺手清掉。 */
    function otaLeaseHolder(target) {
        const cur = otaLease.get(target);
        if (!cur) return null;
        if (Date.now() > cur.expiresAt) {
            otaLease.delete(target);
            return null;
        }
        return cur;
    }

    /** 这台设备现在能不能升级：租约空闲、自己已持有、或已过期。 */
    function otaCanUpgrade(target, deviceId) {
        const cur = otaLeaseHolder(target);
        if (!cur) return true;
        const id = String(deviceId || '').trim();
        return !!id && cur.holder === id;   // 自己持有的允许续（重试/分片）
    }

    /**
     * 本机/运维请求不参与升级租约（2026-12-09 踩坑）。
     * 发布固件后在服务器上 `curl 127.0.0.1:3000/api/device/firmware/download` 核对 sha256，
     * 这条请求没有 deviceId，租约持有者被记成 `ip:::ffff:127.0.0.1`，随后 90 秒内
     * 全家的设备都拿到 503 —— 旧固件又把 503 当「升级失败」冷却 30 分钟，两台机一起卡死。
     * 校验/镜像类请求本来就只是读文件，放行且不占锁即可。
     */
    function otaIsOpsRequest(req) {
        if (String(req.query.probe || '') === '1') return true;
        const ip = String(req.ip || (req.connection && req.connection.remoteAddress) || '');
        return ip === '::1' || ip === '127.0.0.1' || /(^|:)127\.0\.0\.1$/.test(ip)
            || /(^|:)::1$/.test(ip);
    }

    /** 设备侧：当前发布版本。没上传过固件时返回空文本。 */
    app.get('/api/device/firmware/latest', (req, res) => {
        const target = firmwareTarget(req.query.target);
        const meta = readFirmwareMeta(target);
        // 别人正在升级 → 本轮当作「没有更新」，设备下次心跳再问，不排队不重试。
        if (!meta || !otaCanUpgrade(target, req.query.deviceId)) {
            return res.type('text/plain; charset=utf-8').send('');
        }
        if (String(req.query.format || '') === 'text') {
            // 固件不接 JSON 库：version|size|sha256|notes（notes 取到行尾）
            return res.type('text/plain; charset=utf-8')
                .send([meta.version, meta.size, meta.sha256, meta.notes].join('|'));
        }
        return jsonOk(res, {
            ...meta,
            url: `/api/device/firmware/download?target=${target}`,
        });
    });

    /** 设备侧：下载已发布的 bin。同一 target 同时只放一台进来。 */
    app.get('/api/device/firmware/download', (req, res) => {
        const target = firmwareTarget(req.query.target);
        if (!readFirmwareMeta(target)) return jsonFail(res, '暂无固件', definds.code.FAILED, 404);
        const deviceId = String(req.query.deviceId || '').trim();
        const ops = otaIsOpsRequest(req);   // 本机校验/运维：不占锁也不排队
        if (!ops && !otaCanUpgrade(target, deviceId)) {
            const cur = otaLeaseHolder(target);
            console.log(`[ota] 拒绝 ${deviceId || '未知设备'} 下载 ${target}：`
                + `${cur ? cur.holder : '?'} 正在升级，等下次心跳`);
            res.setHeader('Retry-After', '60');
            return res.status(503).json({ code: definds.code.FAILED, msg: 'OTA busy' });
        }
        // 没带 deviceId 的老固件用来源 IP 兜底，保证同一台重试不会被自己挡住。
        const holder = deviceId || `ip:${req.ip || req.connection.remoteAddress || ''}`;
        if (ops) {
            console.log(`[ota] 本机校验 ${target}（不占租约）`);
            res.setHeader('Cache-Control', 'no-store');
            res.type('application/octet-stream');
            return res.sendFile(FW_TARGETS[target].bin);
        }
        otaLease.set(target, { holder, at: Date.now(), expiresAt: Date.now() + OTA_LEASE_MS });
        const release = (settleMs) => {
            const cur = otaLease.get(target);
            if (!cur || cur.holder !== holder) return;
            // 不能直接删：res 的 finish 只代表「数据交给了内核缓冲」，1.4MB 的固件
            // 几乎瞬间就写进 socket 缓冲，此时客户端一个字节都还没收完。
            // 所以发完后再保留一段窗口给「校验 + 烧写 + 重启」，到期自动失效；
            // 中途断开的走 OTA_LEASE_MS 硬超时兜底，不会永久占锁。
            cur.expiresAt = Math.min(cur.expiresAt, Date.now() + settleMs);
        };
        res.on('finish', () => release(OTA_SETTLE_MS));   // 正常发完：留烧写窗口
        res.on('close', () => release(OTA_SETTLE_MS));    // 设备中途断开
        console.log(`[ota] ${holder} 开始下载 ${target} ${readFirmwareMeta(target).version}`);
        res.setHeader('Cache-Control', 'no-store');
        res.type('application/octet-stream');
        return res.sendFile(FW_TARGETS[target].bin);
    });

    app.get('/api/admin/firmware', requireAdmin, (req, res) => {
        const targets = {};
        for (const key of Object.keys(FW_TARGETS)) {
            const meta = readFirmwareMeta(key);
            targets[key] = meta ? { ...meta, published: true } : { published: false };
        }
        // 顶层保留 esp32s3 字段，兼容旧 admin 页面。
        return jsonOk(res, { ...targets.esp32s3, targets });
    });

    app.post('/api/admin/firmware', requireAdmin, firmwareUpload.single('file'), (req, res) => {
        try {
            const target = firmwareTarget(req.body && req.body.target);
            const paths = FW_TARGETS[target];
            const version = String((req.body && req.body.version) || '').trim();
            if (!FW_VERSION_RE.test(version)) return jsonFail(res, '版本号不合法（字母数字 . _ -，≤32 位）');
            if (!req.file || !req.file.buffer || !req.file.buffer.length) return jsonFail(res, '未收到固件文件');
            if (req.file.buffer.length < 64 * 1024) return jsonFail(res, '文件太小，不像是完整固件');
            const slot = FW_APP_SLOT[target];
            if (slot && req.file.buffer.length > slot) {
                return jsonFail(res, `固件 ${(req.file.buffer.length / 1048576).toFixed(2)}MB`
                    + ` 超过 ${target} 的 app 槽 ${(slot / 1048576).toFixed(2)}MB，设备刷到一半会回滚，已拒绝`);
            }
            const notes = String((req.body && req.body.notes) || '').trim().slice(0, 200);
            fs.writeFileSync(paths.bin, req.file.buffer);
            const meta = {
                version,
                size: req.file.buffer.length,
                sha256: crypto.createHash('sha256').update(req.file.buffer).digest('hex'),
                notes,
                uploadedAt: nowMs(),
            };
            writeJson(paths.meta, meta);
            // 新版本发布 → 清掉旧租约，避免上一版卡住的锁挡住这次升级。
            otaLease.delete(target);
            console.log(`[ota] ${target} 固件已更新: v${version} ${(meta.size / 1024).toFixed(0)}KB `
                + `sha256=${meta.sha256.slice(0, 12)}…`);
            return jsonOk(res, { ...meta, target }, '固件已发布');
        } catch (error) {
            console.error('[ota] 固件上传失败:', error.message);
            return jsonFail(res, `固件上传失败：${error.message}`);
        }
    });

    app.delete('/api/admin/firmware', requireAdmin, (req, res) => {
        try {
            const target = firmwareTarget(req.query.target);
            const paths = FW_TARGETS[target];
            fs.rmSync(paths.bin, { force: true });
            fs.rmSync(paths.meta, { force: true });
            console.log(`[ota] 已撤回 ${target} 固件发布`);
            return jsonOk(res, { published: false, target }, '已撤回');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /** 毫秒时间戳 → 屏幕时间：当天 HH:mm:ss，跨天 MM-DD HH:mm:ss。0/无效返回空。 */
    function formatEspClock(ts) {
        const value = Number(ts) || 0;
        if (value <= 0) return '';
        const d = new Date(value);
        const pad = (n) => String(n).padStart(2, '0');
        const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        const today = new Date();
        const sameDay = d.getFullYear() === today.getFullYear()
            && d.getMonth() === today.getMonth()
            && d.getDate() === today.getDate();
        return sameDay ? clock : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
    }

    /** 毫秒时间戳 → 相对时间文案；阈值与 admin 设备列表「x 分钟前」一致。 */
    function formatEspAgo(ts) {
        const value = Number(ts) || 0;
        if (value <= 0) return '';
        const diffSec = Math.max(0, Math.floor((Date.now() - value) / 1000));
        if (diffSec < 60) return '刚刚';
        const min = Math.floor(diffSec / 60);
        if (min < 60) return `${min} 分钟前`;
        const hour = Math.floor(min / 60);
        if (hour < 24) return `${hour} 小时前`;
        return `${Math.floor(hour / 24)} 天前`;
    }

    /**
     * 把非 HA 的自有设备（TV端 kind=tv / ESP32-S3 / ESP32-C6）投影成虚拟实体，
     * 供中控端公开接口下发。家庭/房间来自设备级 placement，不来自 HA area。
     *
     * 分类不硬编码：虚拟实体带 device.kind / device.fwTarget，交给后台规则引擎判定。
     * 规则未命中时 typeKey 留空（不下发分类），后台建好对应类型后自动生效。
     */
    function buildOwnVirtualEntities(types) {
        const rawMachines = readJson(machinesFile, {}) || {};
        const visibility = haDeviceVisibilityService.publicMap();
        const out = [];
        for (const [id, raw] of Object.entries(rawMachines)) {
            const machine = normalizeMachine(id, raw);
            const fwTarget = String(machine.fwTarget || '').toLowerCase();
            const isTv = (String(raw && raw.kind || '') === 'tv' || machine.kind === 'tv');
            if (!isTv && fwTarget !== 'esp32s3' && fwTarget !== 'esp32c6') continue;
            const placement = normalizePlacement(raw && raw.placement);
            const group = isTv ? 'tv_terminal'
                : (fwTarget === 'esp32s3' ? 'esp32_s3' : 'esp32_c6');
            const entityId = `virtual.${group}_${id}`;
            const deviceId = `vdev_${id}`;
            const name = machine.nameSet ? machine.name : (machine.commAccount || machine.name || id);
            const lastSeen = Number(raw && raw.lastSeen) || 0;
            const online = lastSeen > 0 && nowMs() - lastSeen <= MACHINE_ONLINE_MS;
            // 深睡从机：与 admin 设备列表同一口径（lastSeen + 自报 sleepSec，
            // 再留 10 分钟宽限）。Home 端卡片据此显示「休眠」而不是「不可用」。
            const sleepSec = Number(raw && raw.sleepSec) || 0;
            const expectedWake = lastSeen > 0 && sleepSec > 0
                ? lastSeen + sleepSec * 1000
                : 0;
            const sleeping = !online && expectedWake > 0 &&
                nowMs() < expectedWake + 10 * 60 * 1000;
            // ESP 屏幕状态（主机/从机、页数、人体感应、离开/进入时间）在服务端
            // 格式化成可直接展示的字符串：卡片层只做 {attr.*} 取值，不写任何
            // 设备判断或时间计算逻辑，App 无需重编即可随字典热更新生效。
            // 明细字段（数字/英文码）与文案字段同时下发，便于 visibleWhen /
            // colorMap 按原始值匹配。TV 端没有这些语义，一律留空。
            const espPresence = machine.espPresence;
            const isEsp = fwTarget === 'esp32s3' || fwTarget === 'esp32c6';
            const espState = isEsp ? {
                roleCode: machine.role === 'slave' ? 'slave' : 'master',
                roleText: machine.role === 'slave' ? '从机' : '主机',
                pageCount: (machine.espPages || []).filter((p) => !p.special).length,
                // 人体感应原始态（仅供后台/明细，卡片不直接用它判在线）。
                pirCode: espPresence ? (espPresence.present ? 'present' : 'absent') : 'unknown',
                pirText: espPresence ? (espPresence.present ? '有人' : '无人') : '未接',
                // 卡片胶囊用的「设备态」：以服务端在线/休眠判定为准（比 App 的
                // sleepGraceSeconds 更准，深睡从机不会被误判「离线」）。
                // 在线→有人/无人；休眠→休眠；超时离线→离线。
                presenceCode: sleeping ? 'sleeping'
                    : (online ? (espPresence && espPresence.present ? 'present' : 'absent') : 'offline'),
                presenceText: sleeping ? '休眠'
                    : (online ? (espPresence && espPresence.present ? '有人' : '无人') : '离线'),
                enterAt: espPresence ? espPresence.lastEnterAt : 0,
                leaveAt: espPresence ? espPresence.lastLeaveAt : 0,
                enterClock: espPresence ? formatEspClock(espPresence.lastEnterAt) : '',
                leaveClock: espPresence ? formatEspClock(espPresence.lastLeaveAt) : '',
                enterAgo: espPresence ? formatEspAgo(espPresence.lastEnterAt) : '',
                leaveAgo: espPresence ? formatEspAgo(espPresence.lastLeaveAt) : '',
                // 未读语音留言条数：与 ESP 心跳下发的 inbox 同源，卡片用它显示「新留言 N 条」
                // 角标。数值类型下发，App 转字符串后 visibleWhen 的 >0 比较仍按数值处理。
                unreadCount: espInboxUnreadCount(machine.id),
            } : {};
            const attributes = {
                friendly_name: name,
                kind: isTv ? 'tv' : '',
                fwTarget,
                version: machine.commVersion || machine.appVersion || '',
                battery: machine.batteryMv ? `${(machine.batteryMv / 1000).toFixed(2)}V` : '',
                commAccount: machine.commAccount || '',
                home: placement.home,
                room: placement.room,
                source: 'placement',
                // 休眠语义 + 计时起点：App 卡片层用 lastSeen 作休眠宽限的
                // lastKnownAt，避免从首次观察时刻起算而误判离线。
                lastSeen,
                sleepSec,
                expectedWake,
                sleeping,
                ...espState,
            };
            // 形状对齐 HA catalog entity，直接送规则引擎；device.kind/fwTarget 是判定字段。
            const entity = {
                id: entityId,
                domain: 'virtual',
                name,
                // 深睡从机（sleeping）虽然心跳超时，但属于正常休眠而非故障：
                // 下发非 unavailable 的 sleeping，让卡片保持可用态、不整卡置灰；
                // 只有超过「上次上报 + sleepSec + 10 分钟宽限」的真离线才发
                // unavailable（App 据此禁用交互），语义与 admin 设备列表一致。
                state: online ? 'online' : (sleeping ? 'sleeping' : 'unavailable'),
                attrs: attributes,
                device: {
                    id: deviceId,
                    name,
                    kind: isTv ? 'tv' : '',
                    fwTarget,
                    model: fwTarget,
                },
            };
            const hit = deviceTypes.classify([entity], types);
            out.push({
                entityId,
                deviceId,
                machineId: id,
                group,
                name,
                nameSource: machine.nameSet ? 'remark' : (machine.commAccount ? 'commAccount' : 'unnamed'),
                typeKey: hit ? hit.key : '',
                home: placement.home,
                room: placement.room,
                // 与 App 端 VirtualDevice.areaName 保持一致：家庭/房间是结构化字段，
                // 不用设备名兜底（设备名含空格会被拆成幽灵家庭/房间）；无家庭时
                // 用不带空格的占位名归入「未分配」，只有家庭无房间补占位房间。
                areaName: placement.home
                    ? `${placement.home}${placement.room ? ' ' + placement.room : ' 未分配房间'}`
                    : (placement.room || '未分配设备'),
                state: entity.state,
                lastSeen,
                sleepSec,
                sleeping,
                attributes,
                device: entity.device,
                visible: Object.prototype.hasOwnProperty.call(visibility, deviceId) ? visibility[deviceId] : null,
            });
        }
        return out;
    }

    /**
     * 设备类型字典（公开读，无敏感信息）：home 端据此解析设备展示字段。
     * 只包含类型规则（属性/模板/标签）+ 显式设备分类映射，不含 HA 令牌。
     * home 直连 HA WS 取实时状态，只把这里当「类型→字段」的规则源；
     * 服务端不可达时 home 用内置 fallback，不阻塞启动。
     */
    app.get('/api/device/device-types', async (req, res) => {
        try {
            // 显式分类属于 ESP 屏幕页面（每页一台被控设备），不再按机器 id 下发；
            // home 端只用自动分类 + 字典规则，这里保持空表兼容旧字段。
            const manual = {};

            const types = deviceTypeService.list();
            const auto = {};
            try {
                const catalog = await haCatalogService.getCatalog();
                const byDevice = new Map();
                for (const e of (catalog.entities || [])) {
                    const devKey = e.deviceId || e.id;
                    if (!byDevice.has(devKey)) byDevice.set(devKey, []);
                    byDevice.get(devKey).push({
                        id: e.id, domain: e.domain, name: e.name, state: e.state,
                        attrs: e.attributes || {},
                        device: { name: e.device || '', model: e.deviceModel || '', manufacturer: e.manufacturer || '' },
                    });
                }
                for (const [devKey, entities] of byDevice.entries()) {
                    const hit = deviceTypes.classify(entities, types);
                    if (hit) auto[devKey] = hit.key;
                }
            } catch (error) {
                console.warn('[deviceTypes] 自动分类取 HA 目录失败（不影响显式分类）:', error.message);
            }

            // 自有设备（TV端 / ESP32-S3 / ESP32-C6）不是 HA 设备，不在 HA 目录里。
            // 单独投影成虚拟实体下发，分类同样走规则引擎（device.kind / fwTarget），
            // 让中控端按 placement 归属把它们当普通卡片显示与操作。
            const virtualDevices = buildOwnVirtualEntities(types);
            const virtualClasses = {};
            for (const v of virtualDevices) {
                if (v.typeKey) virtualClasses[v.deviceId] = v.typeKey;
            }

            return jsonOk(res, {
                types,
                classification: Object.assign({}, auto, virtualClasses, manual),
                autoClassification: Object.assign({}, auto, virtualClasses),
                manualClassification: manual,
                // 虚拟实体清单：home 端注入 registry + states，按 placement 分组显示。
                // 与 HA 设备完全隔离：小米盒子只在 HA 目录里，不进这里。
                virtualDevices,
                ruleEngineEnabled: true,
                genericCardTypes: deviceTypeService.genericCardTypes(),
                // HA 设备「是否显示到中控屏」显式配置（deviceId -> bool）。
                // home 端据此从首页网格过滤：false=隐藏；未出现的设备保持现状。
                // 虚拟设备 id（vdev_xxx）也复用这份配置，放置页开关对它同样生效。
                deviceVisibility: haDeviceVisibilityService.publicMap(),
                // 真实字典版本号（保存后递增），App 可据此判断是否需要热更新布局。
                updatedAt: deviceTypeService.version() || Date.now(),
            });
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    /**
     * 中控端卡片按钮 → 自有设备命令中继（公开读级别，家庭内网互控）。
     *
     * 虚拟实体不是 HA 设备，卡片按钮不能走 callHaService。这里复用 ESP 遥控 /
     * 场景的同款 cmd 帧通道：按目标机器通信账号把命令投给在线对端执行。
     * 命令名严格走 REMOTE_COMMANDS 白名单，目标必须是在线 TV 端，不接收任意串。
     *
     * body: { deviceId: 'vdev_xxx' 或裸 machineId, cmd, args? }
     */
    app.post('/api/device/virtual-command', (req, res) => {
        try {
            const body = req.body || {};
            let targetId = safeDeviceId(body.deviceId || body.machineId);
            if (targetId && targetId.indexOf('vdev_') === 0) targetId = targetId.slice(5);
            if (!targetId) return jsonFail(res, 'deviceId 无效');
            const machines = readMachines();
            const target = machines[targetId];
            if (!target) return jsonFail(res, '目标设备不存在');
            // 只有自有 TV 端（kind=tv）可被中控卡片遥控；小米盒子走 HA 域，不在这里。
            const kind = String(target.kind || '');
            if (kind !== 'tv') return jsonFail(res, '目标不是可遥控的 TV 端');
            const cmd = String(body.cmd || '').trim();
            if (!remoteCapabilities('tv').some((item) => item.cmd === cmd)) {
                return jsonFail(res, `不支持的命令：${cmd}`);
            }
            const account = target.commAccount || '';
            if (!account) return jsonFail(res, '目标设备缺少通信账号，请让它重新连接一次');
            const lastSeen = Number(target.lastSeen) || 0;
            if (!lastSeen || nowMs() - lastSeen > MACHINE_ONLINE_MS) {
                return jsonFail(res, `${target.name || '目标设备'} 离线，暂时不能遥控`);
            }
            // 儿童模式开关：幂等写 device-local 并推配置，不投 cmd 帧。
            if (cmd === 'parental_on' || cmd === 'parental_off') {
                const mode = cmd === 'parental_on' ? 'on' : 'off';
                familyStore.setDeviceLocal(targetId, { mode }, 'home-card');
                pushConfigToMachine(target, { reason: 'home-card-parental' });
                return jsonOk(res, { mode, target: targetId }, '已设置');
            }
            const args = (body.args && typeof body.args === 'object' && !Array.isArray(body.args))
                ? body.args
                : {};
            const frame = {
                t: 'msg',
                from: 'home-card',
                to: account,
                body: JSON.stringify({ t: 'cmd', name: cmd, args }),
                ts: nowMs(),
            };
            const delivered = pushRemoteCommand(account, frame) || 0;
            if (!delivered) return jsonFail(res, '目标设备暂无在线连接');
            return jsonOk(res, { delivered, cmd, args, target: targetId }, '已下发');
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    // 生效配置读取（含 parental/PIN）：按家长操作门禁放行 parent+admin。
    // 设备自身不走此端点（注册/心跳与 WS config 帧自带配置），唯一调用方
    // pscreen_home 家长视图在 ensureAdminSession 后由持久化 Cookie 携带会话。
    app.get('/api/device/config', requireParentOperator, (req, res) => {
        try {
            const id = safeDeviceId(req.query.deviceId);
            if (!id) return jsonFail(res, 'deviceId 无效');
            const machines = readMachines();
            const machine = machines[id];
            if (!machine) return jsonFail(res, '设备未注册', 404, 404);
            return jsonOk(res, deviceConfigResponse(machine));
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    app.get('/api/device/layout', (req, res) => {
        try {
            const id = safeDeviceId(req.query.deviceId);
            if (!id) return jsonFail(res, 'deviceId 无效');
            const machines = readMachines();
            const machine = machines[id];
            if (!machine) return jsonFail(res, '设备未注册', 404, 404);
            const usersByName = new Map(listUsers().map((user) => [user.name, user]));
            const config = resolveMachineConfig(machine, usersByName);
            const layout = readLayouts()[config.layoutKey];
            return jsonOk(res, {
                key: config.layoutKey,
                layout: layout || { all: [], byHome: {}, updatedAt: 0, savedAt: 0 },
            });
        } catch (error) {
            return jsonFail(res, error.message);
        }
    });

    app.put('/api/device/layout', (req, res) => {
        try {
            const body = req.body || {};
            const id = safeDeviceId(body.deviceId);
            if (!id) return jsonFail(res, 'deviceId 无效');
            const machines = readMachines();
            const machine = machines[id];
            if (!machine) return jsonFail(res, '设备未注册', 404, 404);
            const usersByName = new Map(listUsers().map((user) => [user.name, user]));
            const config = resolveMachineConfig(machine, usersByName);
            const layouts = readLayouts();
            const incoming = normalizeLayout({
                all: body.all,
                byHome: body.byHome,
                updatedAt: body.updatedAt,
                savedAt: nowMs(),
            });
            const existing = layouts[config.layoutKey];
            // 冲突策略：时间戳旧的一方不覆盖新的一方，把服务端版本回给客户端。
            if (existing && existing.updatedAt > incoming.updatedAt) {
                return jsonOk(res, {
                    key: config.layoutKey,
                    layout: existing,
                    conflict: true,
                }, '服务端已有更新的布局');
            }
            layouts[config.layoutKey] = incoming;
            saveLayouts(layouts);
            console.log(`[layout] ${config.layoutKey} 已保存 updatedAt=${incoming.updatedAt}`);
            return jsonOk(res, {
                key: config.layoutKey,
                layout: incoming,
                conflict: false,
            });
        } catch (error) {
            console.error('[layout] 保存失败:', error);
            return jsonFail(res, error.message);
        }
    });

    // ------------------------------------------------------------ Admin 页面

    const adminHtml = path.join(webAppPath, 'admin.html');
    app.get(['/admin', '/admin/'], (req, res) => {
        if (!fs.existsSync(adminHtml)) {
            return res.status(404).send('admin.html 未部署');
        }
        res.setHeader('Cache-Control', 'no-cache');
        return res.sendFile(adminHtml);
    });

    // oled-talk 语音面板：HTTPS 域名的安全上下文页，手机录音转 WAV 上传 purpose=ai。
    // 短链 /j/:id 302 到这里；页面调同源 /api/device/esp/audio 等接口，无跨域。
    const talkHtml = path.join(webAppPath, 'talk.html');
    app.get('/talk', (req, res) => {
        if (!fs.existsSync(talkHtml)) return res.status(404).send('talk.html 未部署');
        res.setHeader('Cache-Control', 'no-cache');
        return res.sendFile(talkHtml);
    });
    // ---- 家庭留言板 H5：企业微信推送的 /m/<短码> 落地页 ----
    // 短码由 wecom_push.codeForDevice 稳定分配；同源 HTTPS（www.potatokid.cn）下可听设备录音、给设备留言。
    const messageHtml = path.join(webAppPath, 'message.html');
    const messageRate = new Map();
    function messageAllowed(code) {
        const now = nowMs();
        const hits = (messageRate.get(code) || []).filter((t) => now - t < 3600000);
        if (hits.length >= 30) { messageRate.set(code, hits); return false; }
        hits.push(now);
        messageRate.set(code, hits);
        return true;
    }
    function messageDevice(req, res) {
        const code = String(req.params.code || '');
        const id = wecomPush && wecomPush.deviceForCode ? wecomPush.deviceForCode(code) : '';
        const machine = id && readMachines()[id];
        if (!machine || !isEspMachine(machine)) {
            jsonFail(res, '链接无效或设备不存在', definds.code.FAILED, 404);
            return null;
        }
        return { code, id, machine };
    }
    function signedMessageAudioUrl(id, name) {
        const exp = nowMs() + 7 * 24 * 3600 * 1000;
        const sig = crypto.createHmac('sha256', secret)
            .update(`${id}.${name}.${exp}`).digest('hex').slice(0, 32);
        return `/api/device/esp/audio/file?deviceId=${encodeURIComponent(id)}`
            + `&name=${encodeURIComponent(name)}&exp=${exp}&sig=${sig}`;
    }
    app.get('/m/:code', (req, res) => {
        const hit = messageDevice(req, res);
        if (!hit) return undefined;
        if (!fs.existsSync(messageHtml)) return res.status(404).send('message.html 未部署');
        res.setHeader('Cache-Control', 'no-cache');
        return res.sendFile(messageHtml);
    });
    app.get('/api/m/:code/data', (req, res) => {
        const hit = messageDevice(req, res);
        if (!hit) return undefined;
        const { id, machine } = hit;
        const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
        const deleted = readAudioDeleted();
        let names = [];
        try { names = fs.readdirSync(espAudioDir); } catch (_) { /* 空目录 */ }
        const recordings = names
            .filter((n) => n.startsWith(`${safeId}_`) && ESP_AUDIO_FILE_RE.test(n)
                && !deleted[`${safeId}/${n}`])
            .map((n) => {
                let size = 0;
                try { size = fs.statSync(path.join(espAudioDir, n)).size; } catch (_) { /* 忽略 */ }
                return {
                    name: n,
                    ts: Number(n.slice(safeId.length + 1).split('_')[0]) || 0,
                    ms: audioMsFor(safeId, n, size, path.join(espAudioDir, n)),
                    url: signedMessageAudioUrl(id, n),
                };
            })
            .sort((a, b) => b.ts - a.ts)
            .slice(0, ESP_AUDIO_KEEP);
        const inbox = espInboxListFor(id)
            .slice()
            .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
            .slice(0, ESP_INBOX_KEEP)
            .map((item) => ({
                id: item.id,
                ts: Number(item.createdAt) || 0,
                ms: storedMsOrWav(item),
                read: item.read === true,
                name: String(item.name || '语音留言'),
                url: inboxAudioUrl(id, item),
            }));
        const ver = /^oled-(\d+)\.(\d+)$/.exec(String(machine.appVersion || ''));
        const callCapable = !!ver && (Number(ver[1]) > 12 || (Number(ver[1]) === 12 && Number(ver[2]) >= 11));
        const online = !!machine.lastSeen && nowMs() - Number(machine.lastSeen) <= 90000;
        const isMaster = (machine.role || (machine.espCfg || {}).role) !== 'slave';
        return jsonOk(res, {
            deviceId: id,
            deviceName: machine.displayName || machine.name || id,
            recordings,
            inbox,
            // 留言板「呼叫」按钮：手机以绑定该设备的企微接收人昵称呼叫主机。
            callerName: h5CallerNameFor(id),
            canCall: isMaster && callCapable && online,
            callHint: !isMaster ? '从机不支持通话'
                : (!callCapable ? '设备版本过旧，请先升级固件' : (!online ? '设备不在线' : '')),
        }, 'ok');
    });
    /** 微信侧（留言板 H5 / 企微会话回复）统一写入设备持久收件箱。 */
    function appendWecomInboxMessage(id, buf, ext, label, from, ms) {
        const msgId = crypto.randomBytes(6).toString('hex');
        const file = `inbox_${msgId}.${ext}`;
        try { fs.writeFileSync(path.join(espInboxDir, file), buf); }
        catch (error) { throw new Error(`保存失败：${error.message}`); }
        // 24k 48kbps mono mp3 ≈ 6000 字节/秒；没传真实时长时按体积估算，避免列表显示 0 秒。
        const durationMs = Number(ms) > 0 ? Number(ms)
            : (ext === 'mp3' ? Math.round(buf.length * 1000 / 6000) : 0);
        const map = readInbox();
        const list = Array.isArray(map[id]) ? map[id] : [];
        list.push({
            id: msgId,
            file,
            fileUrl: '',
            name: label,
            from: from || 'wechat',
            size: buf.length,
            durationMs,
            createdAt: nowMs(),
            read: false,
        });
        while (list.length > ESP_INBOX_KEEP) {
            const old = list.shift();
            if (old && ESP_INBOX_FILE_RE.test(old.file || '')) {
                try { fs.rmSync(path.join(espInboxDir, old.file), { force: true }); } catch (_) { /* 忽略 */ }
            }
        }
        map[id] = list;
        writeInbox(map);
        notifyInboxChanged(id);
        return { id: msgId, unread: list.filter((it) => !it.read).length };
    }

    /** 优先用独立目录的 ffmpeg-static，避免给生产机装 150 个 apt 依赖。 */
    function ffmpegBinary() {
        if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
        for (const mod of [
            path.join(path.dirname(__dirname), 'ffmpeg-bin', 'node_modules', 'ffmpeg-static'),
            'ffmpeg-static',
        ]) {
            try {
                const bin = require(mod);
                if (bin && fs.existsSync(bin)) return bin;
            } catch (_) { /* 继续找 */ }
        }
        return 'ffmpeg';
    }

    /** 企微语音素材（AMR/SILK 等）转 24k 单声道 48kbps MP3，与设备播放链路一致。 */
    function convertAudioToMp3(buf, ext) {
        return new Promise((resolve, reject) => {
            const tmp = require('os').tmpdir();
            const src = path.join(tmp, `wecom_in_${crypto.randomBytes(6).toString('hex')}.${ext}`);
            const dst = path.join(tmp, `wecom_out_${crypto.randomBytes(6).toString('hex')}.mp3`);
            try { fs.writeFileSync(src, buf); }
            catch (e) { return reject(e); }
            execFile(ffmpegBinary(), ['-y', '-loglevel', 'error', '-i', src,
                '-ac', '1', '-ar', '24000', '-b:a', '48k', dst],
            { timeout: 30000 }, (err) => {
                try { fs.rmSync(src, { force: true }); } catch (_) { /* 忽略 */ }
                if (err) {
                    try { fs.rmSync(dst, { force: true }); } catch (_) { /* 忽略 */ }
                    return reject(new Error(`语音转码失败: ${err.message}`));
                }
                try {
                    const out = fs.readFileSync(dst);
                    fs.rmSync(dst, { force: true });
                    if (out.length < 100) return reject(new Error('转码结果为空'));
                    return resolve(out);
                } catch (e) { return reject(e); }
            });
        });
    }

    app.post('/api/m/:code/voice',
        express.raw({ type: ['audio/wav', 'application/octet-stream'], limit: '2mb' }),
        (req, res) => {
            const hit = messageDevice(req, res);
            if (!hit) return undefined;
            const { code, id } = hit;
            if (!messageAllowed(code)) return jsonFail(res, '发送太频繁，请稍后再试', definds.code.FAILED, 429);
            const buf = Buffer.isBuffer(req.body) ? req.body : null;
            if (!buf || buf.length < 200) return jsonFail(res, '录音数据为空或过短');
            if (buf.length > ESP_AUDIO_MAX_BYTES) return jsonFail(res, '录音文件过大');
            if (buf.slice(0, 4).toString('ascii') !== 'RIFF'
                || buf.slice(8, 12).toString('ascii') !== 'WAVE') {
                return jsonFail(res, '只支持 PCM WAV');
            }
            const ms = Math.min(60000, Math.max(0, Number(req.query.ms) || 0));
            try {
                const out = appendWecomInboxMessage(id, buf, 'wav', '微信留言', 'wechat', ms);
                return jsonOk(res, { id: out.id, unread: out.unread }, '已发给设备');
            } catch (error) {
                return jsonFail(res, error.message);
            }
        });

    // oled-9.23 现场配对页：8 位数字码手输（老人友好，无字母）。
    const pairHtml = path.join(webAppPath, 'pair.html');
    app.get('/pair', (req, res) => {
        if (!fs.existsSync(pairHtml)) return res.status(404).send('pair.html 未部署');
        res.setHeader('Cache-Control', 'no-cache');
        return res.sendFile(pairHtml);
    });

    console.log(`[admin] Admin 页面: /admin（管理员账号: ${ADMIN_USERNAME}）`);
    // ws 握手成功后由 realtime 回写设备的通信账号、客户端标识与设备型号
    // （app / version / build / model / platform），并刷新「最后连接时间」。
    // 型号是静态属性，只在每次连接时上报一次，心跳 / report 不再重复携带。
    // 设备主键必须精确匹配：中控与电视是两个独立客户端，不能共享一条记录。
    function setCommInfo(deviceId, comm) {
        const id = safeDeviceId(deviceId);
        if (!id) return;
        const info = comm && typeof comm === 'object' ? comm : {};
        // 只覆盖客户端确实上报了的字段：旧客户端不带 model/platform 时保留
        // 设备表里已有的型号，绝不能用空串把历史数据清掉。
        const fields = [
            ['account', 'commAccount', 64],
            ['app', 'commApp', 64],
            ['version', 'commVersion', 32],
            ['build', 'commBuild', 32],
            ['model', 'model', 64],
            ['platform', 'platform', 32],
        ];
        const next = {};
        for (const [source, field, max] of fields) {
            const value = typeof info[source] === 'string' ? info[source].trim() : '';
            if (value) next[field] = value.slice(0, max);
        }
        const machines = readMachines();
        const key = findMachineKey(machines, id);
        if (!key) return; // 只更新已建档设备，建档由 ensureMachineForLogin 负责
        const machine = machines[key];
        const now = nowMs();
        const refreshConnect = now - (lastConnectAt.get(key) || 0) >= TOUCH_THROTTLE_MS;
        const changed = Object.entries(next).some(([field, value]) => machine[field] !== value);
        if (!changed && !refreshConnect) return;
        if (refreshConnect) lastConnectAt.set(key, now);
        Object.assign(machine, next);
        if (refreshConnect) machine.lastConnectedAt = now;
        machines[key] = normalizeMachine(key, machine);
        saveMachines(machines);
    }
    /**
     * 通信账号 → 设备备注名（realtime roster/presence 下发用）。
     * 未设置备注（`nameSet=false`）返回空串，客户端据此回落到账号 id。
     */
    function machineNameForAccount(account) {
        const target = String(account || '').trim();
        if (!target) return '';
        for (const machine of Object.values(readMachines())) {
            if (machine.commAccount === target && machine.nameSet) return machine.name;
        }
        return '';
    }

    /**
     * 某查看者可见的设备别名索引：设备通信账号 / 设备 id → 该查看者的别名。
     *
     * realtime 的 roster / presence 按接收者注入这一层（方案 B 的同步路径）：
     * A 的别名只会出现在发给 A 的帧里，B 收到的仍是空串。
     */
    function aliasMapFor(viewer) {
        const name = String(viewer || '').trim();
        const map = {};
        if (!name) return map;
        for (const machine of Object.values(readMachines())) {
            const alias = (machine.aliases && machine.aliases[name]) || '';
            if (!alias) continue;
            if (machine.commAccount) map[machine.commAccount] = alias;
            map[machine.id] = alias;
        }
        return map;
    }

    /** 设备通信账号 → 绑定家长账号（realtime 事件扇出用，仅电视）。 */
    function parentAccountsFor(account) {
        if (!account) return [];
        const machines = readMachines();
        const machine = Object.values(machines)
            .find((item) => isTvMachine(item)
                && (item.commAccount === account || item.id === account));
        return machine ? machine.parents : [];
    }

    /**
     * parental_unlock 发送者校验：只有该电视绑定的家长或管理员可远程解锁。
     * 管理员解锁按「代管」处理（家长端展示时标注）。
     */
    function canParentalUnlock(sender, tvAccount) {
        const from = String(sender || '').trim();
        const tv = String(tvAccount || '').trim();
        if (!from || !tv) return false;
        if (from === ADMIN_USERNAME) return true;
        return parentAccountsFor(tv).includes(from);
    }

    /** 家长账号 → 其绑定电视的通信账号（含设备 id），用于家长端补拉历史事件。 */
    function machineAccountsForParent(account) {
        if (!account) return [];
        const accounts = [];
        for (const machine of Object.values(readMachines())) {
            if (!isTvMachine(machine) || !machine.parents.includes(account)) continue;
            if (machine.commAccount) accounts.push(machine.commAccount);
            accounts.push(machine.id);
        }
        return accounts;
    }

    return {
        adminDir,
        ADMIN_USERNAME,
        setCommInfo,
        // ws roster/presence 下发的设备备注名（displayName 之后的回落层）
        machineNameForAccount,
        // ws roster/presence 按接收者注入的家长私有别名索引
        aliasMapFor,
        // 登录链路（HTTP /api/login、ws 握手）携带 deviceId 时自动建档
        ensureMachineForLogin,
        // ws 通道复用：保活 / 上报 / 取配置
        touchDevice,
        updateDeviceReport,
        configFor,
        // parental 事件扇出：设备 → 绑定家长
        parentAccountsFor,
        // parental 历史补拉：家长 → 绑定设备账号
        machineAccountsForParent,
        // parental_unlock 服务端发送者校验（绑定家长 / 管理员）
        canParentalUnlock,
        // oled-9.94：浏览器上行 WS（HTTP/1.1 明文下 Chrome 不支持 ReadableStream POST）
        attachEspTalkWs: espTalk.attachWs,
    };
}

// normalizeParental / normalizeQuizQuestions / normalizeMachine 导出仅供测试
// 直接驱动校验逻辑（attachAdmin 需要完整服务环境）。
module.exports = {
    attachAdmin,
    ADMIN_USERNAME,
    normalizeMachineName,
    normalizeMachineAliases,
    normalizeParental,
    normalizeQuizQuestions,
    normalizeVad,
    parentalShare,
    FamilyStore,
};
