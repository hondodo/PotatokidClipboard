'use strict';
// 音乐歌词页标题行：与电台字幕页标题行完全独立的整行模板。
// 音乐用歌曲元数据 {name}/{artist}/{album} 及设备服务时区时间 {time:格式}；
// 服务端渲染成纯文本经 music/pending 的 head| 行下发，固件仍复用 drawTextPage 的跑马灯标题行。
// 与 esp_radio_title.js 仅共用时间格式化与 UTF-8 截断工具，模板配置与默认值互不干扰。

const { formatEspTime, espTimeDate } = require('./esp_radio_title');

const DEFAULT_MUSIC_TITLE_TPL = '{name}';
const MAX_MUSIC_TITLE_TPL_LEN = 120;
const MAX_MUSIC_TITLE_BYTES = 96;   // 与固件 radioHeadLine 缓冲一致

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

/** 设备级模板归一化：空串 = 沿用全局兜底 {name}；清洗会破坏 | 分隔协议的字符。 */
function normalizeMusicTitleTemplate(value) {
    if (typeof value !== 'string') return '';
    return value
        .replace(/[|\r\n]/g, ' ')
        .trim()
        .slice(0, MAX_MUSIC_TITLE_TPL_LEN);
}

/**
 * 渲染整行标题：
 *   {name} 歌名 / {artist} 歌手 / {album} 专辑
 *   {time:格式} 按设备 espTimezone 渲染（yyyy/MM/dd/HH/hh/mm/ss/A/a），{time} = {time:HH:mm}
 * 先渲染时间再填歌曲元数据，避免歌曲名里的花括号被误当作占位符。
 * 空字段自动清理多余连接符与空括号。
 */
function renderMusicTitle(tpl, track = {}, opts = {}) {
    const template = normalizeMusicTitleTemplate(tpl) || DEFAULT_MUSIC_TITLE_TPL;
    const date = opts.date || espTimeDate(opts.tzMin);
    const clean = v => String(v || '').replace(/[|\r\n]/g, ' ').trim();
    const name = clean(track.name) || '我的音乐';
    const artist = clean(track.artist);
    const album = clean(track.album);
    const text = template
        .replace(/\{time:([^{}]+)\}/g, (_, fmt) => formatEspTime(date, fmt))
        .replace(/\{time\}/g, () => formatEspTime(date, 'HH:mm'))
        .replace(/\{name\}/g, name)
        .replace(/\{artist\}/g, artist)
        .replace(/\{album\}/g, album)
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[（(]\s*[）)]/g, '')
        .trim()
        .replace(/^(\s*[·•\-–—]\s*)+/, '')
        .replace(/(\s*[·•\-–—]\s*)+$/, '')
        .trim();
    return truncateUtf8(text || name, MAX_MUSIC_TITLE_BYTES);
}

module.exports = {
    DEFAULT_MUSIC_TITLE_TPL,
    MAX_MUSIC_TITLE_TPL_LEN,
    MAX_MUSIC_TITLE_BYTES,
    normalizeMusicTitleTemplate,
    renderMusicTitle,
};
