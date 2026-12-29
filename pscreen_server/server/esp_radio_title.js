'use strict';
// 电台字幕页标题行：整行模板 + 服务时区时间格式化。
// 后台按设备配置模板，服务端渲染成纯文本经 music/pending 的 head| 行下发，
// 固件只负责显示（保留超宽跑马灯），不再硬编码「直播中」等文案。

const DEFAULT_RADIO_TITLE_TPL = '{station} {time:HH:mm}';
const MAX_RADIO_TITLE_TPL_LEN = 120;
const MAX_RADIO_TITLE_BYTES = 96;   // 与固件 radioHeadLine 缓冲一致

/** 设备级模板归一化：空串 = 沿用全局兜底；清洗会破坏 | 分隔协议的字符。 */
function normalizeRadioTitleTemplate(value) {
    if (typeof value !== 'string') return '';
    return value
        .replace(/[|\r\n]/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim()
        .slice(0, MAX_RADIO_TITLE_TPL_LEN);
}

/**
 * 服务时区时间格式化。date 必须是「已按设备 espTimezone 偏移过的 UTC 视图」
 * （与 admin.js 现有 TIME 行同口径：new Date(Date.now() + tzMin * 60000)，读 getUTC*）。
 *
 * 格式符（大小写敏感）：
 *   yyyy 四位年 / MM 两位月 / dd 两位日
 *   HH   24 小时制 00-23 / hh 12 小时制 01-12
 *   mm   两位分 / ss 两位秒
 *   A    上午 / 下午        a    AM / PM
 * 未识别字符原样输出。
 */
function formatEspTime(date, fmt) {
    const d = date instanceof Date ? date : new Date(date);
    const pad2 = (n) => String(n).padStart(2, '0');
    const h24 = d.getUTCHours();
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    const map = {
        yyyy: String(d.getUTCFullYear()),
        MM: pad2(d.getUTCMonth() + 1),
        dd: pad2(d.getUTCDate()),
        HH: pad2(h24),
        hh: pad2(h12),
        mm: pad2(d.getUTCMinutes()),
        ss: pad2(d.getUTCSeconds()),
        A: h24 < 12 ? '上午' : '下午',
        a: h24 < 12 ? 'AM' : 'PM',
    };
    return String(fmt || '').replace(/yyyy|MM|dd|HH|hh|mm|ss|A|a/g, (token) => map[token]);
}

/** 按设备时区偏移生成时间视图；espTimezone 是相对 UTC 的分钟偏移，缺省东八区 +480。 */
function espTimeDate(tzMin, nowMs = Date.now()) {
    const tz = Number(tzMin);
    const offsetMin = Number.isFinite(tz) ? tz : 480;
    return new Date(nowMs + offsetMin * 60000);
}

/** 按 UTF-8 字节上限截断，不切半个多字节字符。 */
function truncateUtf8(text, maxBytes) {
    let bytes = 0;
    let end = 0;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.codePointAt(i);
        const n = code > 0xFFFF ? 4 : code > 0x7F ? 3 : 1;
        if (bytes + n > maxBytes) break;
        bytes += n;
        end = i + (code > 0xFFFF ? 2 : 1);
        if (code > 0xFFFF) i += 1;
    }
    return text.slice(0, end).trimEnd();
}

/** 渲染整行标题：{station} 取当前电台名，{time:格式} 按服务时区格式化。 */
function renderRadioTitle(tpl, opts = {}) {
    const template = normalizeRadioTitleTemplate(tpl) || DEFAULT_RADIO_TITLE_TPL;
    const station = String(opts.station || '').replace(/[|\r\n]/g, ' ').trim() || '电台';
    const date = opts.date || espTimeDate(opts.tzMin);
    const text = template
        .replace(/\{station\}/g, station)
        .replace(/\{time:([^{}]+)\}/g, (_, fmt) => formatEspTime(date, fmt))
        .replace(/\{time\}/g, () => formatEspTime(date, 'HH:mm'))
        .replace(/[ \t]+/g, ' ')
        .trim();
    return truncateUtf8(text, MAX_RADIO_TITLE_BYTES);
}

module.exports = {
    DEFAULT_RADIO_TITLE_TPL,
    MAX_RADIO_TITLE_TPL_LEN,
    MAX_RADIO_TITLE_BYTES,
    normalizeRadioTitleTemplate,
    formatEspTime,
    espTimeDate,
    renderRadioTitle,
};
