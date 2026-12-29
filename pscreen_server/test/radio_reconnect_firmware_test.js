'use strict';
// 静态守卫：oled-9.11 电台断流重连的正确性（硬停 / RAM 零增长 / 时间戳坑）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fw = fs.readFileSync(path.join(__dirname, '..', '..', 'esp_devices', 'firmware', 'potatokid_esp', 'potatokid_esp.ino'), 'utf8');
const has = (re, msg) => assert(re.test(fw), msg);

test('版本号为 oled-9.74（递增，OTA 可检测）', () => {
    has(/APP_VER\s*=\s*"oled-9\.74"/, 'APP_VER 必须是 oled-9.74');
    assert(!/APP_VER\s*=\s*"oled-9\.6[1-9]"/.test(fw), '不得残留 9.61~9.69');
    assert(!/APP_VER\s*=\s*"oled-9\.7[0-3]"/.test(fw), '不得残留 9.70~9.73');
});

test('字幕页标题行：跑马灯裁剪上沿必须夹到 0（baseline 11 算出 -1 会整行消失）', () => {
    has(/int top = baseline - 12;\s*\n\s*if \(top < 0\) top = 0;\s*\n\s*u8g2\.setClipWindow\(x, top,/, 'marqueeLine 上沿必须夹到 0');
});

test('电台字幕页标题行：服务端整行模板下发，固件不硬编码「直播中」', () => {
    assert(!/subHead \+= " 直播中"/.test(fw), '固件不得硬编码「直播中」');
    has(/char radioHeadLine\[96\] = \{0\};/, '标题行缓冲 ≤96 字节，与服务端截断一致');
    has(/String subHead = radioHeadLine\[0\] \? String\(radioHeadLine\)/, '标题行优先取服务端下发内容');
    has(/musicScreenName\[0\] \? musicScreenName : "电台"\)/, '缺 head| 时回退当前电台名');
    has(/barTime\.length\(\) \? " " \+ barTime : ""/, '回退时仅拼时间，不带「直播中」');
    has(/drawTextPage\(subHead\.c_str\(\), "", radioSubText\)/, '字幕页用标题行 + 正文绘制');
    has(/&sub=1&head=1&deviceId=/, '轮询带 head=1 请求服务端下发标题行');
    has(/line\.startsWith\("head\|"\)/, '邮箱解析识别 head| 行');
    has(/head\.toCharArray\(radioHeadLine, sizeof\(radioHeadLine\)\)/, '标题行写入缓存');
    // 标题超宽要交给现有滚动 tick（scrScrollRows 位 0 + phaseTitle）
    has(/marqueeLine\(String\(left\), 3, 11, titlePx, phaseTitle, true\)/, '标题行用跑马灯绘制');
    has(/scrScrollRows = \(utf8Width\(String\(left\)\) > titlePx\) \? 1u : 0u;/, '超宽时置滚动位');
});

test('字幕闭环对齐：music/pending 上报环形缓冲毫秒数（bufms）', () => {
    has(/bufQ = "&bufms=" \+ String\(used \/ \(bytesPerSec \/ 1000\)\)/, '必须上报 bufms（PCM：streamRate×声道×2 字节/秒）');
    has(/const uint32_t bytesPerSec = streamRate \* \(uint32_t\)streamCh \* 2;/, '缓冲按解码后 PCM 换算，不能按 MP3 码率');
    has(/if \(musicIsRadio && streamActive && streamRing && bytesPerSec >= 1000\)/, '只在电台流式播放时上报');
});

test('电台识别只靠 URL 字符串，不解析服务端时间戳', () => {
    has(/const bool radioLive = String\(url\)\.indexOf\("\/radio\/stream"\) >= 0/, '用 /radio/stream 识别电台');
    // 历史坑：13位毫秒时间戳被 toInt/strtoul 解析溢出。重连路径不得引入任何新的数字时间戳解析。
    const reconnectRegion = fw.slice(fw.indexOf('const bool radioLive'), fw.indexOf('const bool radioLive') + 2600);
    assert(!/Date\.now|toInt\(\)|strtoul|strtoull/.test(reconnectRegion), '电台重连区不得解析数值时间戳');
});

test('stall 分支：电台重连带代次/abort 双校验，保证 stop 硬停', () => {
    has(/if \(radioLive && myEpoch == streamEpoch && !streamAbort\)[\s\S]{0,220}retryWanted = true/,
        '电台 stall 重连必须校验 myEpoch==streamEpoch && !streamAbort');
    has(/while \(attempt <= STREAM_MAX_RETRY\)[\s\S]{0,120}myEpoch != streamEpoch \|\| !streamActive \|\| streamAbort/,
        'attempt 循环顶部仍有代次门控');
});

test('重连不清空 ring：已缓冲音频继续播，只清 MP3 暂存残帧', () => {
    // radio 分支内不得出现 streamTail=streamHead（那是普通音乐从头重试才做的）。
    const radioRetry = fw.slice(fw.indexOf('if (radioLive) {', fw.indexOf('if (retryWanted)')), fw.indexOf('} else {', fw.indexOf('if (radioLive) {', fw.indexOf('if (retryWanted)'))));
    assert(radioRetry.length > 0, '存在电台重连分支');
    assert(!/streamTail\s*=\s*streamHead/.test(radioRetry), '电台重连不得丢弃 ring 已缓冲音频');
    has(/mp3InLen = 0/, '电台重连需清 MP3 暂存残帧');
    has(/\[radio\] reconnect/, '电台重连需有诊断日志');
});

test('电台重连不消耗重试预算（attempt 不递增），带 1s 退避', () => {
    const radioRetry = fw.slice(fw.indexOf('if (radioLive) {', fw.indexOf('if (retryWanted)')), fw.indexOf('} else {', fw.indexOf('if (radioLive) {', fw.indexOf('if (retryWanted)'))));
    assert(!/attempt\+\+/.test(radioRetry), '电台重连分支不得 attempt++');
    has(/vTaskDelay\(pdMS_TO_TICKS\(1000\)\)/, '电台重连带 1s 退避');
});

test('普通音乐重连逻辑原样保留（回归）', () => {
    // 非电台分支仍丢弃 ring 残缺数据、attempt++、250ms 退避。
    has(/if \(streamRing\) streamTail = streamHead;/, '普通音乐重试仍丢弃残缺数据');
    has(/vTaskDelay\(pdMS_TO_TICKS\(250\)\)/, '普通音乐重试保留 250ms 退避');
    has(/attempt\+\+;\s*\/\/ while 循环/, '普通音乐仍 attempt++');
});

test('清字幕不得清掉 musicIsRadio（否则超时一次就永久不出字幕）', () => {
    assert(!/static void radioSubtitleClear\(\) \{[\s\S]{0,300}?musicIsRadio = false/.test(fw), 'radioSubtitleClear 不得重置 musicIsRadio');
});

test('字幕显示期间加入熄屏白名单（坐着不动 PIR 误判也不熄屏）', () => {
    has(/&& !radioSubActive\s*\n\s*&& millis\(\) - lastPresenceAt/, '字幕在显示时不得自动熄屏');
    has(/if \(screenOff\) wakeScreen\(\);/, '屏已熄时新字幕要自动点亮');
});

test('RAM 零增长：未新增全局缓冲/Task（oled-9.62 字幕状态除外）', () => {
    // radioLive 是局部 const bool（栈），重连路径不新增电台全局；消息只用已有 espEvent。
    const addedGlobals = (fw.match(/static (char|uint8_t|uint32_t|bool) .*radio/gi) || []);
    assert.equal(addedGlobals.length, 0, '重连路径不得新增电台相关静态全局（RAM 零增长）');
    // 字幕页只允许：4 个状态 + 1 个 ≤200 字节文本缓冲，且必须能被统一清理。
    has(/char radioSubText\[200\] = \{0\};/, '字幕文本缓冲上限 200 字节');
    has(/static void radioSubtitleClear\(\)[\s\S]{0,400}radioSubText\[0\] = 0;/, '字幕状态必须集中清理');
    has(/static void radioSubtitleClear\(\)[\s\S]{0,400}radioHeadLine\[0\] = 0;/, '标题行状态也必须集中清理');
});
