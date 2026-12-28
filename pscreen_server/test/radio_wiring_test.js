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

test('电台字幕只对新固件（sub=1）搭车下发，且严格限长', () => {
    const s = read('music.js');
    has(s, /req\.query\.sub === '1'/, '只有带 sub=1 的新固件才追加字幕');
    has(s, /!s\.paused && !s\.resumePending/, '暂停/续播中不下发旧字幕页');
    has(s, /'sub\|' \+ s\.job \+ '\|'/, '协议第二行 sub|job|seq|text');
    has(s, /replace\(\/\\r\?\\n\/g, '~'\)/, '换行在协议里用 ~ 表示');
    has(s, /Buffer\.byteLength\(body\) \+ 1 \+ Buffer\.byteLength\(line\) <= 500/, '总响应不超 500 字节（固件 mailbox 512）');
    // 客户端没请求/开关关闭时必须原样返回，不改变老固件行为
    has(s, /opts\.radioSubtitleEnabled && opts\.radioSubtitleEnabled\(\)/, '全局开关关闭不拼字幕');
    const r = read('radio.js');
    has(r, /function subtitleFor\(stationId, bufms\)/, '按电台 id 取当前会话字幕页（bufms 为设备缓冲）');
    has(r, /function stopSubtitles\(\)/, '关闭开关可立即停识别');
    has(r, /stationUrls\.set/, '打开过的电台才登记字幕映射');
    // admin.js 只持有 service（radio.service），开关判断必须从 service 上能读到，否则永远 false。
    has(r, /closeAll, subtitleFor, stopSubtitles, subtitleEnabled \}/, 'service 必须暴露 subtitleEnabled');
});

test('电台字幕防抖开关：后台页面/脚本/服务端设置三处接线齐全', () => {
    const r = read('radio.js');
    const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'admin.html'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, '..', 'web', 'admin_js', '19-radio.js'), 'utf8');
    has(html, /id="radio-subtitle-debounce"/, 'admin.html 有防抖开关');
    has(html, /19-radio\.js\?v=/, '19-radio.js 带缓存版本');
    has(js, /radio-subtitle-debounce/, '脚本读写防抖开关');
    has(js, /subtitleDebounce/, '脚本提交 subtitleDebounce 字段');
    has(r, /subtitleDebounce/, 'radio.js 透传防抖设置');
    has(r, /subtitleDebounce: subtitleDebounceOn/, 'settings 接口返回防抖字段');
    const sub = fs.readFileSync(path.join(__dirname, '..', 'server', 'radio_subtitle.js'), 'utf8');
    has(sub, /createPseudoStream/, '伪流式状态机接线');
    assert(!/createPageQueue/.test(sub), '旧 5s 分页队列已移除');
});

test('试听弹窗实时字幕：管理员接口 + 弹窗轮询接线齐全', () => {
    const r = read('radio.js');
    const js = fs.readFileSync(path.join(__dirname, '..', 'web', 'admin_js', '19-radio.js'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '..', 'web', 'admin.css'), 'utf8');
    has(r, /app\.get\('\/api\/admin\/radio\/preview-subtitle', requireAdmin/, '试听字幕轮询接口');
    has(r, /service\.subtitleFor\(id\)/, '接口复用会话字幕页（会触发 ensureSubtitleTap）');
    has(js, /preview-subtitle\?station=/, '弹窗轮询试听字幕');
    has(js, /data-subtitle-text/, '弹窗有字幕显示区');
    has(js, /setInterval\(pollSubtitle, 1200\)/, '按固件同样 1.2s 节奏轮询');
    has(css, /\.radio-preview-subtext/, '字幕文本样式');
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
