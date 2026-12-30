'use strict';
// 静态守卫：oled-9.78 音乐歌词页复用 sub| 协议，固件上报 mpos 且不再限制 musicIsRadio。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fw = fs.readFileSync(path.join(__dirname, '..', '..', 'esp_devices', 'firmware', 'potatokid_esp', 'potatokid_esp.ino'), 'utf8');
const has = (re, msg) => assert(re.test(fw), msg);

test('音乐播放上报真实位置 mpos，供服务端按 LRC 时间戳查句', () => {
    has(/else if \(musicOwnsAmp && !musicIsRadio\)[\s\S]{0,180}&mpos=" \+ String\(\(unsigned long\)musicPosMs\(\)\)/,
        '音乐态轮询 music/pending 必须带 &mpos=musicPosMs()');
    has(/static uint32_t musicPosMs\(\)[\s\S]{0,220}diagPlayFrames \* 1000ULL \/ rate/,
        'musicPosMs 必须按已写入 I2S 的帧数换算毫秒');
});

test('sub| 歌词页与 drawMain 字幕分支对音乐和电台一视同仁', () => {
    assert(!/if \(musicIsRadio && subLine\.startsWith\("sub\|"\)\)/.test(fw), 'sub| 处理不得再限制 musicIsRadio');
    has(/if \(subLine\.startsWith\("sub\|"\)\)/, '必须解析 sub| 行');
    const drawBranch = fw.match(/if \(radioSubActive && radioSubUntil[\s\S]{0,900}drawTextPage/);
    assert(drawBranch && !/musicIsRadio/.test(drawBranch[0]), 'drawMain 字幕分支不得再限制 musicIsRadio');
    has(/radioSubtitleClear\(\);\s*\/\/ oled-9\.78/, '显式停止时清掉残留歌词页');
});
