'use strict';
// 静态守卫：oled-9.68 繁体字回退字库（GB2312 之外的 Big5/HKSCS 汉字直接显示）。
// 背景：wqy12 只有 GB2312，粤语字（嘅 咗 冇 喺 嗰 啲 噉 攰）多数只在 Big5-HKSCS 里，
// u8g2 会把缺字按 0 宽吞掉（整行文字左移）。现在随固件带 12×12 点阵，按字回退。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', '..', 'esp_devices', 'firmware', 'potatokid_esp');
const fw = fs.readFileSync(path.join(root, 'potatokid_esp.ino'), 'utf8');
const font = fs.readFileSync(path.join(root, 'trad_font.h'), 'utf8');
const has = (re, msg) => assert(re.test(fw), msg);

test('字库头文件：汉字表 + 每字 24 字节点阵，规模够覆盖粤语字', () => {
    const cnt = /#define TRAD_CNT (\d+)/.exec(font);
    assert(cnt, 'trad_font.h 必须有 TRAD_CNT');
    assert(Number(cnt[1]) >= 10000, '繁体回退表应不少于 1 万字（Big5+HKSCS 约 1.1 万）');
    assert(/static const uint16_t TRAD_CP\[TRAD_CNT\]/.test(font), '码点表必须是 uint16 数组');
    assert(/static const uint8_t TRAD_BMP\[TRAD_CNT \* 24\]/.test(font), '点阵必须是每字 24 字节（12×12 XBM）');
    assert(/#include "trad_font.h"/.test(fw), '.ino 必须包含 trad_font.h');
});

test('码点表升序，可用二分查找', () => {
    const body = font.slice(font.indexOf('TRAD_CP[TRAD_CNT] = {'), font.indexOf('};', font.indexOf('TRAD_CP[TRAD_CNT] = {')));
    const cps = body.match(/\d+/g).map(Number);
    assert(cps.length >= 10000, '码点数量与 TRAD_CNT 一致');
    for (let i = 1; i < cps.length; i++) {
        assert(cps[i] > cps[i - 1], `码点必须严格升序：${cps[i - 1]} -> ${cps[i]}`);
    }
    // 粤语字必须在表里
    for (const ch of '嘅咗冇喺嗰啲噉攰') {
        assert(cps.includes(ch.codePointAt(0)), `${ch} 必须在回退表里`);
    }
});

test('绘制入口统一走 drawTextCN（不能再用 drawUTF8 画服务端文本）', () => {
    has(/void drawTextCN\(int x, int y, const char \*s\)[\s\S]{0,700}u8g2\.drawXBMP\(px, y - 11, 12, 12, g\)/,
        '回退字用 12×12 XBM 点阵（drawXBMP），上沿取 baseline-11（与 wqy12 汉字同底）');
    assert(!/u8g2\.drawBitmap\(/.test(fw), 'drawBitmap 的 cnt 是字节数，12px 宽会被拉成 96px，不得使用');
    // 跑马灯（主屏四行 / 提示 / 状态栏文字）
    const marquee = fw.slice(fw.indexOf('void marqueeLine'), fw.indexOf('void invertBlock'));
    assert(/drawTextCN\(x, baseline/.test(marquee), 'marqueeLine 静止分支必须走 drawTextCN');
    assert(/drawTextCN\(x - shift, baseline/.test(marquee), 'marqueeLine 滚动分支必须走 drawTextCN');
    assert(!/u8g2\.drawUTF8/.test(marquee), 'marqueeLine 不得残留 drawUTF8（缺字会被吞）');
    // 整页文字（智能应答 / 电台字幕）
    const page = fw.slice(fw.indexOf('static void drawTextPage'),
        fw.indexOf('static void radioSubtitleClear', fw.indexOf('static void drawTextPage')));
    assert(!/u8g2\.drawUTF8/.test(page), 'drawTextPage 不得残留 drawUTF8');
    assert(/cnWidth\(line\) > 122/.test(page), '折行必须用 cnWidth 量宽（缺字按 0 宽会溢出）');
});

test('跑马灯裁剪带上沿留出 12 行，避免切掉回退字顶行', () => {
    // oled-9.71：baseline=11 时 baseline-12=-1，无符号变 255 会整行裁掉；先夹到 0。
    has(/int top = baseline - 12;\s*\n\s*if \(top < 0\) top = 0;\s*\n\s*u8g2\.setClipWindow\(x, top,/,
        'marqueeLine 裁剪带必须从 baseline-12 起并把负值夹到 0');
});

test('字库自带字仍交给 u8g2：回退表找不到时走 drawUTF8 + 字库宽度', () => {
    has(/return nullptr;\s*\/\/ 不在回退表里/, 'tradGlyph 未命中必须返回 nullptr');
    has(/u8g2\.drawUTF8\(px, y, one\);\s*\n\s*px \+= u8g2\.getUTF8Width\(one\);/, '未命中时按字库宽度推进');
});
