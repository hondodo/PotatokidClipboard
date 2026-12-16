'use strict';
// 静态守卫：电台会话层与 music/ai_reply/admin 的接线不被回退。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'server', f), 'utf8');
const has = (s, re, msg) => assert(re.test(s), msg);

test('radio.js 单 ffmpeg/台 + 扇出 + 回收 + SSRF 防护齐全', () => {
    const s = read('radio.js');
    has(s, /sessions\.get\(st\.url\)/, '按源站 URL 复用会话');
    has(s, /sessions\.set\(st\.url, session\)/, '会话按源站登记');
    has(s, /idleMs/, '引用计数延迟回收');
    has(s, /res\.write\(buf\)/, 'stdout 扇出');
    has(s, /_radioBackpressure > 40/, '慢客户端背压断开');
    has(s, /p\[0\] === 10 \|\| p\[0\] === 127/, 'SSRF 内网拦截');
    has(s, /p\[0\] === 100 && p\[1\] >= 64/, 'SSRF CGNAT/Tailscale 拦截');
    has(s, /safeRedirect/, '重定向二次校验');
    has(s, /-b:a', '96k', '-ar', '44100', '-ac', '1'/, '统一转 96k/44.1k/单声道');
    has(s, /X-Accel-Buffering/, '禁代理缓冲');
});

test('music.js 电台走 pending 通道且 resume 不带 posMs', () => {
    const s = read('music.js');
    has(s, /\['track', 'playlist', 'all', 'radio'\]/, 'normalize 接受 radio 源');
    has(s, /source === 'radio'/, 'plan/eligible 处理 radio');
    has(s, /api\/device\/esp\/radio\/stream/, 'pending 下发电台 stream URL');
    has(s, /const pos = isRadio \? 0/, '电台 resume 恒 posMs=0');
    has(s, /source: s\.cmd\.source/, 'current 暴露 source 供 pending 区分');
});

test('ffmpeg 用 /opt/pk-audio-tools 显式路径 + LD_LIBRARY_PATH（不依赖 PATH）', () => {
    const s = read('radio.js');
    has(s, /\/opt\/pk-audio-tools/, '显式工具根路径');
    has(s, /path\.join\(TOOL_ROOT, 'bin\/ffmpeg'\)/, '默认 ffmpeg 二进制走工具根');
    has(s, /LD_LIBRARY_PATH/, '设置 LD_LIBRARY_PATH');
    has(s, /ffmpegBin = DEFAULT_FFMPEG/, '会话层默认使用探测到的 ffmpeg');
    has(s, /ffmpegEnv = DEFAULT_ENV/, '会话层默认使用带库路径的 env');
});

test('job 全程 24hex，不出现 13 位毫秒时间戳下发设备', () => {
    const s = read('radio.js');
    has(s, /crypto\.randomBytes\(12\)\.toString\('hex'\)/, '电台 ID 24hex');
    has(s, /ID\.test\(String\(job/, 'job 校验 24hex');
    assert(!/Date\.now\(\)/.test(s), 'radio.js 不得用 Date.now() 作为下发 job');
});

test('ai_reply 电台 prompt + admin 注入接线', () => {
    const ai = read('ai_reply.js'), admin = read('admin.js');
    has(ai, /radioStations = null/, 'ai_reply 接受电台目录注入');
    has(ai, /source":"radio"/, 'prompt 教模型下发 source=radio');
    has(admin, /radioStations: deviceId =>/, 'admin 注入本机可用电台');
    has(admin, /require\('\.\/radio'\)\.attachRadio/, 'admin 挂载电台流端点');
    has(admin, /stationOf: id => radioCatalog\.stationOf\(id\)/, 'music 使用电台目录');
    has(admin, /jobAuth/, '设备取流校验 job');
});
