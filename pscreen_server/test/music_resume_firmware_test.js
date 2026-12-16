'use strict';
// oled-9.10 音乐断点续播/打断恢复静态一致性检查（无需硬件）。
// Run: node pscreen_server/test/music_resume_firmware_test.js
const fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict');
const fw = fs.readFileSync(path.join(__dirname, '../../esp_devices/firmware/potatokid_esp/potatokid_esp.ino'), 'utf8');
const has = (re, msg) => assert(re.test(fw), msg);

has(/APP_VER\s*=\s*"oled-9\.(?:1\d|[1-9])"/, 'firmware version must be oled-9.10 or newer (9.11 电台重连保留音乐续播能力)');
has(/AMPREQ_MUSIC_PAUSED = 3, AMPREQ_MUSIC_RESUMED = 4/, 'music paused/resumed report types missing');
has(/\/api\/device\/esp\/music\/paused/, 'music paused report route missing');
has(/\/api\/device\/esp\/music\/resumed/, 'music resumed report route missing');
// 打断时先在 ampStopPlay 里捕获断点，且回报必须在 ampReqClear 之后入队
has(/if \(musicOwnsAmp && !\(musicFlags & MF_SILENT\)\)[\s\S]{0,200}pausedMusicPos = musicPosMs\(\)/, 'ampStopPlay does not capture music position');
const clearAt = fw.indexOf('ampReqClear();', fw.indexOf('static void ampStopPlay()'));
const reportAt = fw.indexOf('musicQueuePausedReport(pausedMusicId, pausedMusicPos);');
assert(clearAt > 0 && reportAt > clearAt, 'music paused report must be queued after ampReqClear');
has(/pausedMusicPos = musicBaseMs \+ \(uint32_t\)\(\(uint64_t\)diagPlayFrames \* 1000ULL \/ rate\)|return musicBaseMs \+ \(uint32_t\)\(\(uint64_t\)diagPlayFrames \* 1000ULL \/ rate\)/, 'position uses played frames / streamRate');
// pending 协议：stop / pause / play / resume（第 5 段 posMs）
has(/cmd == "stop"\)/, 'stop command branch missing');
has(/cmd == "pause"\)/, 'pause command branch missing');
has(/cmd == "play" \|\| cmd == "resume"\)/, 'play/resume command branch missing');
has(/const bool resumeCmd = \(cmd == "resume"\);/, 'resume command not distinguished');
has(/posMs = \(uint32_t\)strtoul\(raw\.substring\(s2 \+ 1\)\.c_str\(\), nullptr, 10\)/, 'resume posMs (5th field) not parsed');
has(/musicBaseMs = resumeCmd \? posMs : 0;/, 'resume base position not applied');
has(/rr\.type = AMPREQ_MUSIC_RESUMED;/, 'resume confirmation report not sent');
// 显式 stop/新点播/切歌不恢复（silent）
has(/musicFlags \|= MF_SILENT;[\s\S]{0,120}ampStopPlay\(\);[\s\S]{0,120}musicFlags &= \(uint8_t\)~MF_SILENT;/, 'silent stop around server stop/replace missing');
// 续播必须等播放通道空闲，且不能被待播语音抢占
has(/canStart = !ampBusy\(\) && !streamActive && !speechJobQueued && !alarmRinging/, 'resume gating missing speech/alarm/busy guard');
// 留言/闹钟/提醒在音乐播放中也轮询，并交给主循环先暂停音乐
has(/const bool musicActive = musicOwnsAmp;/, 'pollSpeechPlayback does not detect active music');
has(/speechPreemptHit = true;/, 'music speech preemption mailbox missing');
has(/if \(speechPreemptHit && !recBusy/, 'main loop speech preemption handler missing');
// 音乐屏：默认短暂提示 + 后台常驻开关
has(/\(musicFlags & MF_PAUSED_UI\) \? "已暂停"/, 'paused screen text missing');
has(/const bool musicKeepNow = musicKeepScreen && musicOwnsAmp && !\(musicFlags & MF_PAUSED_UI\);/, 'musicKeepScreen logic missing');
has(/k == "musickeep"/, 'config musickeep parser missing');
has(/prefs\.putBool\("musickeep", keepMusicScreen\)/, 'musickeep not persisted');
has(/"musickeep":",|\\"musickeep\\":/, 'cfgNow musickeep report missing');
// 防止回归：换曲/新点播前的静默停播不能被记成“打断暂停”
has(/if \(!\(musicFlags & MF_PAUSE_DONE\)\)/, 'pause command dedupe missing');
// RAM 零增长：不得再引入静态 job 缓冲
assert(!/char musicCurId\[/.test(fw) && !/char musicPauseSeenJob\[/.test(fw), 'static music job buffers must stay removed');
console.log('music_resume_firmware_test: all assertions passed');
