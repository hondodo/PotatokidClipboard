'use strict';
// ESP 全双工对讲 / 语音通话（oled-9.90+，来电页/拨号页需 oled-12.11+）：
// 单麦 + 喇叭播放 PCM 参考做 esp_aec，浏览器/手机 H5 与 ESP 主机之间经 HTTP/WS 实时传输
// 16k/mono/16bit PCM（设备侧 WS 走 ADPCM 83B 帧），不经 STT/LLM/TTS。
//
// 链路（全部复用现有 HTTP 端口）：
//   · 后台/ H5 呼叫 → 设备来电（talk_start mode=incoming，60 秒响铃，设备按接听键领取 token）
//   · 设备拨 3 位号码 → 通讯录：
//       - 微信号目标：企微通知接收人，H5 打开来电页接听（H5 接听后 talk_start mode=outgoing）
//       - 主机目标：被叫主机来电页响铃，接听后两路设备会话桥接（peerId 互通 PCM）
//   · 通话中（active）：设备 GET/WS down 收下行、POST/WS up 回传上行；H5/后台经
//     admin-down / admin-up（或 WS）与设备双向传输。
// 双向 PCM 均落 16k/mono/16bit WAV 供通话结束后试听；内存队列有上限，满则丢最旧不阻塞。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ADPCM = require('./esp_adpcm');

const ID = /^[a-f0-9]{24}$/;
const TOKEN = /^[a-f0-9]{48}$/;
const RATE = 16000;
const CHUNK_BYTES = 640;                 // 20ms @16k mono 16bit
const QUEUE_MAX = 64 * 1024;             // 2s 抖动缓冲
const RES_HIGH_WATER = 96 * 1024;        // TCP 写背压阈值
const RING_TTL_MS = 60000;               // 来电/呼叫等待接听 60 秒
const LINK_LOST_MS = 15000;
const HISTORY_MAX = 20;
const SILENCE = Buffer.alloc(CHUNK_BYTES);
const SILENCE_ADPCM_PCM = Buffer.alloc(ADPCM.FRAME_PCM_BYTES);   // 320B，坏帧静音替换
const DEVICE_WS_PATH = '/api/device/esp/talk/audio';
const H5_WS_PATH = '/api/m/talk/ws-up';
const BUSY_NOTICE = '有来电但被拒绝（通话中忙）';

function wavHeader(dataBytes) {
    const buf = Buffer.alloc(44);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVE', 8, 'ascii');
    buf.write('fmt ', 12, 'ascii');
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);            // PCM
    buf.writeUInt16LE(1, 22);            // mono
    buf.writeUInt32LE(RATE, 24);
    buf.writeUInt32LE(RATE * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataBytes, 40);
    return buf;
}

function attachEspTalk(app, opts) {
    const {
        datasDir, requireAdmin, jsonOk, jsonFail, safeDeviceId, machineOf, adminOf,
        onTalkEnd = () => {}, onTalkStart = () => {}, onCallNotice = () => {},
        contactsOf = () => [], deviceForCode = () => '', codeForDevice = () => '',
        wecomPush = null, ringUrlFor = () => '', deviceNameOf = (id) => id,
        h5CallerNameFor = () => '留言板', wecomBase = '',
        log = () => {},
    } = opts;
    const root = path.join(datasDir, 'esp_talk');
    const historyFile = path.join(root, 'history.json');
    const fsync = () => { try { fs.mkdirSync(root, { recursive: true }); } catch (_) {} };
    const sessions = new Map();   // deviceId -> session（每台主机同一时刻仅一条）
    let history = [];

    function loadHistory() {
        fsync();
        try {
            const arr = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
            history = Array.isArray(arr) ? arr : [];
        } catch (_) { history = []; }
    }
    function saveHistory() {
        fsync();
        while (history.length > HISTORY_MAX) {
            const old = history.pop();
            for (const key of ['admin', 'esp']) {
                try { fs.unlinkSync(path.join(root, old.id + '_' + key + '.wav')); } catch (_) {}
            }
        }
        try { fs.writeFileSync(historyFile, JSON.stringify(history, null, 2)); } catch (_) {}
    }
    function publicSession(s) {
        if (!s) return null;
        return {
            id: s.id, deviceId: s.deviceId, state: s.state,
            aec: s.aec, delayMs: s.delayMs,
            origin: s.origin || '', target: s.target || '', role: s.role || '',
            caller: s.caller || {}, callee: s.callee || {},
            createdAt: s.createdAt, claimedAt: s.claimedAt || 0, startedAt: s.startedAt || 0,
            endedAt: s.endedAt || 0, durationMs: s.durationMs || 0, reason: s.reason || '',
            stats: { ...s.stats },
            adminUrl: s.files && s.files.admin ? '/api/admin/esp/talk/audio/' + s.id + '/admin' : '',
            espUrl: s.files && s.files.esp ? '/api/admin/esp/talk/audio/' + s.id + '/esp' : '',
        };
    }
    function upsertHistory(s) {
        const rec = publicSession(s);
        const idx = history.findIndex((h) => h && h.id === rec.id);
        if (idx >= 0) history[idx] = rec;
        else history.unshift(rec);
        history.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        saveHistory();
    }
    loadHistory();

    function sessionOf(id) {
        if (!ID.test(String(id || ''))) return null;
        for (const s of sessions.values()) if (s.id === id) return s;
        // 历史条目是 publicSession 的纯数据快照，没有 fd/pcmBytes/timer，不能当活跃会话再写入或结束，
        // 否则 ws.on('message') 的 writePcm 与 ws.on('close') 的 endSession 会抛 TypeError。
        const rec = history.find((h) => h && h.id === id);
        return rec ? { ...rec, ended: true } : null;
    }
    function activeSessionById(id) {
        if (!ID.test(String(id || ''))) return null;
        for (const s of sessions.values()) if (s.id === id && !s.ended) return s;
        return null;
    }
    function deviceBusy(deviceId) {
        const s = sessions.get(deviceId);
        return !!(s && !s.ended);
    }
    function codeDevice(code) {
        const clean = String(code || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
        if (!clean) return '';
        try { return safeDeviceId(String(deviceForCode(clean) || '')); } catch (_) { return ''; }
    }
    function callCapable(machine) {
        const ver = /^oled-(\d+)\.(\d+)$/.exec(String((machine || {}).appVersion || ''));
        if (!ver) return false;
        const major = Number(ver[1]), minor = Number(ver[2]);
        return major > 12 || (major === 12 && minor >= 11);
    }
    function pushNotice(deviceId, text) {
        try { onCallNotice(deviceId, String(text || '').slice(0, 60)); } catch (_) {}
    }
    function pushQueue(s, key, buf, statKey) {
        if (s.ended || !buf || buf.length < 2) return;
        const q = s[key];
        while (q.bytes + buf.length > QUEUE_MAX && q.items.length) {
            const old = q.items.shift();
            q.bytes -= old.length;
            s.stats[statKey]++;
        }
        q.items.push(buf);
        q.bytes += buf.length;
    }
    function writePcm(s, key, buf) {
        const fd = s.fd[key];
        if (fd === undefined || fd === null) return;
        // 显式按位置写：避免初始 44 字节头用了 position 参数后文件偏移仍在 0，把 PCM 覆盖到头上。
        try { fs.writeSync(fd, buf, 0, buf.length, 44 + s.pcmBytes[key]); s.pcmBytes[key] += buf.length; }
        catch (_) {}
    }
    function closeFds(s) {
        for (const key of ['admin', 'esp']) {
            const fd = s.fd[key];
            if (fd === undefined || fd === null) continue;
            try {
                // 更新 RIFF 与 data 长度（文件头固定 44 字节）
                const hdr = wavHeader(s.pcmBytes[key] || 0);
                fs.writeSync(fd, hdr, 0, 44, 0);
                fs.closeSync(fd);
            } catch (_) {}
            s.fd[key] = null;
        }
    }
    function notifyTalkStart(s, mode) {
        try {
            const c = s.caller || {};
            onTalkStart(s.deviceId, {
                token: s.token, sessionId: s.id, aec: !!s.aec, delayMs: Number(s.delayMs) || 0,
                mode: mode || 'incoming',
                number: String(c.number || '').slice(0, 16),
                name: String(c.name || '').slice(0, 40),
                ringUrl: mode === 'incoming' ? String(ringUrlFor(s.deviceId) || '') : '',
            });
        } catch (_) {}
    }
    // 主机互拨：被叫主机接听后，激活主叫侧会话并通知主叫设备领取 token 开播。
    function activatePeerCaller(s) {
        const peer = s.peerId ? activeSessionById(s.peerId) : null;
        if (!peer || peer.ended) return;
        if (peer.state !== 'active') {
            peer.state = 'active';
            peer.startedAt = s.startedAt || Date.now();
            peer.stats.lastEspDownAt = Date.now();
            peer.stats.lastEspUpAt = Date.now();
        }
        peer.allowClaim = true;
        upsertHistory(peer);
        notifyTalkStart(peer, 'outgoing');
    }
    // 主机互拨：一方结束 → 给对端一个对用户友好的结束原因/状态。
    function mapPeerEnd(s, reason, state, wasRinging) {
        if (s.role === 'callee') {
            if (wasRinging) {
                if (reason === '被叫拒接') return { reason: '对方已拒绝', state: 'failed' };
                if (reason === '超时未接听') return { reason: '无人接听', state: 'failed' };
                if (reason === '主叫挂断') return { reason: '对方已挂断', state: 'ended' };
                return { reason, state: state || 'ended' };
            }
            return { reason: '对方已挂断', state: 'ended' };
        }
        if (wasRinging) {
            if (reason === '主叫挂断') return { reason: '对方已挂断', state: 'ended' };
            return { reason, state: state || 'ended' };
        }
        return { reason: '对方已挂断', state: 'ended' };
    }
    function endSession(s, reason, state, options) {
        if (!s || s.ended) return;
        const wasRinging = s.state === 'ringing';
        s.ended = true;
        s.state = state || (wasRinging ? 'failed' : 'ended');
        s.reason = String(reason || '').slice(0, 200);
        s.endedAt = Date.now();
        if (s.startedAt) s.durationMs = s.endedAt - s.startedAt;
        if (s.timer) { clearInterval(s.timer); s.timer = null; }
        if (s.downTimer) { clearInterval(s.downTimer); s.downTimer = null; }
        for (const key of ['espDown', 'adminDown']) {
            const res = s[key];
            if (res && !res.writableEnded) { try { res.end(); } catch (_) {} }
            s[key] = null;
        }
        if (s.espUp) s.espUp._talkDone = true;
        if (s.adminUp) s.adminUp._talkDone = true;
        if (s.adminUpWs) {
            try { s.adminUpWs.close(4000, 'ended'); } catch (_) {}
            s.adminUpWs = null;
        }
        if (s.espAudioWs) {
            try { s.espAudioWs.close(4000, 'ended'); } catch (_) {}
            s.espAudioWs = null;
        }
        if (s.fd) closeFds(s);
        if (sessions.get(s.deviceId) === s) sessions.delete(s.deviceId);
        try { onTalkEnd(s.deviceId, s.id, s.reason, s.state, s.token); } catch (_) {}
        upsertHistory(s);
        log('[esp-talk] end device=' + s.deviceId + ' id=' + s.id + ' state=' + s.state
            + ' origin=' + (s.origin || '-') + ' target=' + (s.target || '-')
            + ' enc=' + (s.espAdpcm ? 'adpcm' : 'pcm')
            + ' reason=' + s.reason + ' durationMs=' + s.durationMs
            + ' downBytes=' + s.stats.downBytes + ' upBytes=' + s.stats.upBytes
            + ' realUpBytes=' + (s.stats.realUpBytes || 0)
            + ' espDrop=' + s.stats.espDrop + ' browserDrop=' + s.stats.browserDrop
            + ' adminDrop=' + (s.stats.adminDrop || 0));
        if (s.peerId && !(options && options.noPeer)) {
            const peer = activeSessionById(s.peerId);
            if (peer && !peer.ended) {
                const m = mapPeerEnd(s, s.reason, s.state, wasRinging);
                endSession(peer, m.reason, m.state, { noPeer: true });
            }
        }
    }
    function tick(s) {
        if (!s || s.ended) return;
        const now = Date.now();
        if (s.state === 'ringing' && now - s.createdAt > RING_TTL_MS) {
            return endSession(s, s.role === 'caller' ? '无人接听' : '超时未接听', 'failed');
        }
        if (s.state === 'active') {
            // 不限制通话时长，仅按链路存活判断（设备故障/主动挂断才结束）
            if (now - s.stats.lastEspDownAt > LINK_LOST_MS) return endSession(s, '设备下行链路中断', 'failed');
            if (now - s.stats.lastEspUpAt > LINK_LOST_MS) return endSession(s, '设备上行链路中断', 'failed');
            // 链路黑洞时固件自行检测下行停滞并双向重连；服务端不再主动 destroy
            // 双向流（会与设备重连竞态、形成重连风暴）。这里只给断开的连接留 5s
            // 重连宽限，超时或最后数据超过 LINK_LOST_MS 才判真断线。
            if (!s.espDown && s.espDownClosedAt && now - s.espDownClosedAt > 5000)
                return endSession(s, '设备下行链路中断', 'failed');
            if (!s.espUp && s.espUpClosedAt && now - s.espUpClosedAt > 5000)
                return endSession(s, '设备上行结束');
        }
        // 上行（设备→浏览器）维持 20ms/640B；下行由 4ms 细节拍独立泵送，见 start。
        pump(s.adminDown, s.toAdmin, s, 'up');
    }
    // 设备下行 enc=adpcm 时，把浏览器 PCM 队列按 83B/10ms 帧连续编码成 ADPCM 帧流。
    // 每帧自带起始 predictor/stepIndex，解码端不依赖前一帧，重连/丢帧/补静音都安全。
    function encodeDownToWire(s) {
        let carry = s.downPcmCarry;
        while (carry.length >= ADPCM.FRAME_PCM_BYTES
            || (s.toEsp.items.length && carry.length + s.toEsp.items[0].length >= ADPCM.FRAME_PCM_BYTES)) {
            let buf = carry;
            carry = Buffer.alloc(0);
            while (buf.length < ADPCM.FRAME_PCM_BYTES && s.toEsp.items.length) {
                const head = s.toEsp.items.shift();
                s.toEsp.bytes -= head.length;
                buf = Buffer.concat([buf, head]);
            }
            const n = Math.floor(buf.length / ADPCM.FRAME_PCM_BYTES);
            for (let i = 0; i < n; i++) {
                const frame = ADPCM.encodeFrame(buf, i * ADPCM.FRAME_PCM_BYTES, s.downEncState);
                if (s.downWire.bytes + frame.length > QUEUE_MAX && s.downWire.items.length) {
                    const old = s.downWire.items.shift();
                    s.downWire.bytes -= old.length;
                    s.stats.espDrop++;
                }
                s.downWire.items.push(frame);
                s.downWire.bytes += frame.length;
            }
            carry = buf.subarray(n * ADPCM.FRAME_PCM_BYTES);
        }
        s.downPcmCarry = carry;
    }
    function pump(res, q, s, dir) {
        if (!res || res.writableEnded || s.ended) return;
        try {
            const now = Date.now();
            const prev = s.clockAt[dir] || now;
            s.clockAt[dir] = now;
            const adpcm = dir === 'down' && !!s.espAdpcm;
            if (adpcm) encodeDownToWire(s);
            const wireQ = adpcm ? s.downWire : q;
            const rate = adpcm ? ADPCM.BYTES_PER_MS : 32;   // 8.3 B/ms 或 32 B/ms
            const silence = adpcm ? ADPCM.SILENCE_FRAME : SILENCE;
            // 恒定 1x 时钟输出：按 ms 浮点累积取整，每拍最多 80ms 额度，绝不整块突发；
            // 不足部分按差额补静音（ADPCM 全零帧解码恒 0），保证对端收到均匀连续流。
            const debt = (s.clockDebt[dir] || 0) + Math.min(100, now - prev) * rate;
            // ADPCM 下行必须整帧输出（83B/帧）：半帧或零散字节补静音会让设备端
            // 后续所有 83B 帧永久错位，解码成满幅噪音。所以按整帧累积额度、整帧补静音。
            let target;
            if (adpcm) {
                const frameBytes = ADPCM.FRAME_WIRE_BYTES;
                let framesDue = Math.floor(debt / frameBytes);
                if (framesDue > 7) framesDue = 7;
                target = framesDue * frameBytes;
                s.clockDebt[dir] = Math.max(0, debt - target);
                // 积压追赶：设备侧偶发阻塞（心跳 wsCall 等）会在 downWire 留下整帧积压；
                // 只按 1x 输出会让延迟永久保留、设备 streamRing 补不满（欠载断音）。
                // 只在明显积压（> 24 帧 = 240ms）时把多余帧补发掉并保留 4 帧抖动余量：
                // 绝不能把刚到的 20ms 成批帧立刻抽干，否则 1x 时钟下一拍无帧可发会插静音。
                const keep = frameBytes * 4;
                if (s.downWire.bytes > target + keep + frameBytes * 20) {
                    const extra = Math.min(s.downWire.bytes - target - keep, frameBytes * 100);
                    target += extra - (extra % frameBytes);
                }
            } else {
                target = Math.floor(debt);
                s.clockDebt[dir] = Math.max(0, debt - target);
                target = Math.max(0, Math.min(target, CHUNK_BYTES * 4));
                target -= target % 2;
            }
            let wrote = 0;
            while (wrote < target && wireQ.items.length && res.writableLength < RES_HIGH_WATER) {
                const head = wireQ.items[0];
                const need = target - wrote;
                if (head.length <= need) {
                    const take = head.length;
                    wireQ.items.shift();
                    wireQ.bytes -= take;
                    res.write(head);
                    wrote += take;
                    s.stats[dir + 'Bytes'] += take;
                    s.stats[dir + 'Chunks']++;
                } else if (adpcm) {
                    break;   // ADPCM 绝不拆帧输出
                } else {
                    const take = need & ~1;
                    if (take <= 0) break;
                    res.write(head.subarray(0, take));
                    wireQ.items[0] = head.subarray(take);
                    wireQ.bytes -= take;
                    wrote += take;
                    s.stats[dir + 'Bytes'] += take;
                    s.stats[dir + 'Chunks']++;
                }
            }
            if (adpcm) {
                while (wrote < target && res.writableLength < RES_HIGH_WATER / 2) {
                    res.write(silence);
                    wrote += silence.length;
                    s.stats.silenceChunks++;
                    s.stats[dir + 'Bytes'] += silence.length;
                    s.stats[dir + 'Chunks']++;
                }
            } else {
                const pad = target - wrote;
                if (pad >= 1 && res.writableLength < RES_HIGH_WATER / 2) {
                    res.write(pad <= silence.length ? silence.subarray(0, pad) : Buffer.alloc(pad));
                    s.stats.silenceChunks++;
                    s.stats[dir + 'Bytes'] += pad;
                    s.stats[dir + 'Chunks']++;
                }
            }
            s.padDebt[dir] = 0;   // 每拍已按 1x 输出完毕，不累积欠账造成下一拍突发
            if (dir === 'down') s.stats.lastEspDownAt = Date.now();
        } catch (_) {
            if (dir === 'down') endSession(s, '设备下行写入失败', 'failed');
            else endSession(s, '后台下行写入失败', 'failed');
        }
    }
    // 主机互拨：本机上行 PCM 转投对端设备的下行队列（同时写入对端 admin 轨作录音）。
    function routeUpToPeer(s, pcm) {
        const peer = s.peerId ? activeSessionById(s.peerId) : null;
        if (!peer || peer.ended) return;
        pushQueue(peer, 'toEsp', pcm, 'browserDrop');
        writePcm(peer, 'admin', pcm);
        peer.stats.lastAdminUpAt = Date.now();
    }
    // oled-12.06：设备音频 WebSocket 上行解码（83B ADPCM 帧 → PCM 转发浏览器/对端 + 落盘）。
    function ingestUpAdpcm(s, all, offset, n) {
        for (let i = 0; i < n; i++) {
            const off = offset + i * ADPCM.FRAME_WIRE_BYTES;
            let pcm = ADPCM.decodeFrame(all, undefined, off);
            let pk = 0, sq = 0, dSq = 0, prev = 0;
            for (let j = 0; j < 320; j += 2) {
                const v = pcm.readInt16LE(j);
                const av = Math.abs(v);
                if (av > pk) pk = av;
                sq += av * av; dSq += (v - prev) * (v - prev); prev = v;
            }
            const hf = sq ? Math.sqrt(dSq / 160) / Math.sqrt(sq / 160) : 0;
            if (pk > 18000 && hf > 0.5) {
                pcm = SILENCE_ADPCM_PCM;
                s.stats.adpcmBurstFrames = (s.stats.adpcmBurstFrames || 0) + 1;
                if (s.stats.adpcmBurstFrames <= 5) {
                    log('[esp-talk] adpcm burst muted hdr pred=' + all.readInt16LE(off)
                        + ' idx=' + all[off + 2] + ' ws=1 pk=' + pk + ' hf=' + hf.toFixed(2)
                        + ' total=' + s.stats.adpcmBurstFrames);
                }
            }
            if (s.peerId) routeUpToPeer(s, pcm);
            else pushQueue(s, 'toAdmin', pcm, 'adminDrop');
            writePcm(s, 'esp', pcm);
            s.stats.realUpBytes += ADPCM.FRAME_WIRE_BYTES;
        }
    }
    function talkFor(deviceId) {
        const s = sessions.get(deviceId);
        if (!s || s.ended) return '';
        tick(s);
        if (!s || s.ended) return '';
        // oled-12.14：来电页必须等设备按「接听」键才领取 token；心跳不得把未接听来电
        // 的 token 直接塞给设备自动接听（否则约 10 秒后自动接通、且来电页不退出）。
        // 只有测试台自动接听(autoAnswer)或已接听(active)才走心跳补偿。
        if (s.state === 'ringing' && !s.autoAnswer) return '';
        return s.allowClaim && !s.claimedAt && (s.state === 'ringing' || s.state === 'active') && TOKEN.test(s.token)
            ? s.token : '';
    }
    function checkDevice(body, needConfirm) {
        const device = safeDeviceId(String((body || {}).deviceId || ''));
        const machine = machineOf(device);
        if (!machine || !/^esp/i.test(device) || (machine.role || (machine.espCfg || {}).role) === 'slave')
            return { error: '请选择有效的 ESP 主机' };
        if (needConfirm && body.confirmed !== true && body.confirmed !== 'true')
            return { error: '请确认现场通话与麦克风授权' };
        const ver = /^oled-(\d+)\.(\d+)$/.exec(String(machine.appVersion || ''));
        if (!ver || Number(ver[1]) < 9 || (Number(ver[1]) === 9 && Number(ver[2]) < 90))
            return { error: '请先等待设备升级至 oled-9.90 或更新版本' };
        if (!machine.lastSeen || Date.now() - Number(machine.lastSeen) > 90000)
            return { error: '设备近期未上报，请确认在线后再拨打' };
        return { device, machine };
    }
    function makeSession(fields) {
        fsync();
        const id = fields.id || crypto.randomBytes(12).toString('hex');
        const token = fields.token || crypto.randomBytes(24).toString('hex');
        const device = fields.deviceId;
        const aec = fields.aec !== false && fields.aec !== 'false';
        const delayMs = Math.max(0, Math.min(600, Number(fields.delayMs) === 0 ? 0 : (Number(fields.delayMs) || 95)));
        const adminPath = path.join(root, id + '_admin.wav');
        const espPath = path.join(root, id + '_esp.wav');
        const now = Date.now();
        const s = {
            id, token, deviceId: device, state: 'ringing', aec, delayMs,
            origin: fields.origin || 'admin', target: fields.target || 'device', role: fields.role || '',
            caller: fields.caller || {}, callee: fields.callee || {},
            peerId: fields.peerId || '', allowClaim: fields.allowClaim === true,
            autoAnswer: fields.autoAnswer === true, answeredBy: '',
            createdAt: now, claimedAt: 0, startedAt: 0, endedAt: 0, durationMs: 0,
            reason: '', ended: false, espDownClosedAt: 0, espUpClosedAt: 0,
            espAdpcm: false,
            toEsp: { items: [], bytes: 0 }, toAdmin: { items: [], bytes: 0 },
            downWire: { items: [], bytes: 0 }, downPcmCarry: Buffer.alloc(0),
            downEncState: { pred: 0, idx: 0 }, upAdpcmCarry: Buffer.alloc(0),
            espDown: null, adminDown: null, espUp: null, adminUp: null, adminUpWs: null,
            fd: { admin: null, esp: null }, pcmBytes: { admin: 0, esp: 0 },
            padDebt: { down: 0, up: 0 }, clockAt: { down: 0, up: 0 }, clockDebt: { down: 0, up: 0 },
            files: { admin: adminPath, esp: espPath },
            stats: {
                downBytes: 0, upBytes: 0, realUpBytes: 0, downChunks: 0, upChunks: 0,
                espDrop: 0, browserDrop: 0, adminDrop: 0, silenceChunks: 0, linkResets: 0,
                lastEspDownAt: now, lastEspUpAt: now, lastAdminUpAt: now,
            },
            timer: null, downTimer: null,
        };
        try {
            s.fd.admin = fs.openSync(adminPath, 'w');
            fs.writeSync(s.fd.admin, wavHeader(0), 0, 44, 0);
            s.fd.esp = fs.openSync(espPath, 'w');
            fs.writeSync(s.fd.esp, wavHeader(0), 0, 44, 0);
        } catch (e) {
            closeFds(s);
            throw new Error('录音文件创建失败：' + e.message);
        }
        sessions.set(device, s);
        s.timer = setInterval(() => tick(s), 20);   // 20ms：状态检查 + 上行（设备→浏览器）1x 输出
        // 下行（浏览器→设备）4ms 细水长流：128B/拍，严格 1x。
        // 固件 ampI2sTask 每 16ms 读 512B，20ms 节拍会与其错相形成周期性断供（playDiag underrun 9056），
        // 4ms 泵送让 streamRing 始终有水，无需固件 OTA 即可消除喇叭侧脉冲。
        s.downTimer = setInterval(() => {
            if (s.ended) return;
            pump(s.espDown, s.toEsp, s, 'down');
        }, 4);
        upsertHistory(s);
        return s;
    }
    function normDeviceReason(raw) {
        const r = String(raw || '').trim();
        const map = {
            'mic-lost': '设备麦克风中断', 'mic-timeout': '设备麦克风超时',
            'amp-fail': '设备喇叭启动失败', 'non-http': '设备服务器地址异常',
            'down-stalled': '设备链路中断', 'up-rejected': '设备上行被拒绝',
            'server-gone': '设备连接已失效',
        };
        if (map[r]) return map[r];
        if (!r) return '设备结束通话';
        // 已经是中文原因（如固件直传）则原样保留
        return /[\u4e00-\u9fa5]/.test(r) ? r.slice(0, 200) : '设备结束通话';
    }

    // ---- 后台接口 ----
    app.post('/api/admin/esp/talk/start', requireAdmin, (req, res) => {
        const body = req.body || {};
        const chk = checkDevice(body, true);
        if (chk.error) return jsonFail(res, chk.error);
        const device = chk.device;
        if (deviceBusy(device)) {
            pushNotice(device, BUSY_NOTICE);
            return jsonFail(res, '对方正在通话中，请先挂断');
        }
        const aec = body.aec !== false && body.aec !== 'false';
        const delayMs = Math.max(0, Math.min(600, Number(body.delayMs) === 0 ? 0 : (Number(body.delayMs) || 95)));
        let s;
        try {
            s = makeSession({
                deviceId: device, origin: 'admin', target: 'device', role: '', allowClaim: true,
                autoAnswer: true,   // 后台测试台远程拨打：保持自动接听（测试用途），与 H5/主机来电区分
                caller: { kind: 'admin', number: '后台', name: '后台对讲' },
                callee: { kind: 'device', deviceId: device },
                aec, delayMs,
            });
        } catch (e) { return jsonFail(res, e.message); }
        // oled-12.14：mode=auto 仅测试台自动接听用；普通来电一律 mode=incoming，
        // 设备进来电页并等按「接听」键，心跳不再下发 token。
        notifyTalkStart(s, 'auto');
        log('[esp-talk] ringing device=' + device + ' id=' + s.id + ' origin=admin aec=' + aec + ' delayMs=' + delayMs);
        return jsonOk(res, publicSession(s), '已发起呼叫，等待设备接听（最多 60 秒）');
    });

    app.post('/api/admin/esp/talk/hangup', requireAdmin, (req, res) => {
        const body = req.body || {};
        const device = safeDeviceId(String(body.deviceId || ''));
        const s = sessions.get(device) || (ID.test(String(body.sessionId || '')) ? sessionOf(body.sessionId) : null);
        if (!s || s.ended) return jsonOk(res, { ended: false });
        endSession(s, '后台挂断');
        return jsonOk(res, { ended: true, session: publicSession(s) });
    });

    app.get('/api/admin/esp/talk/status/:deviceId', requireAdmin, (req, res) => {
        const s = sessions.get(safeDeviceId(req.params.deviceId));
        if (s) tick(s);
        return jsonOk(res, publicSession(s));
    });

    app.get('/api/admin/esp/talk/history', requireAdmin, (req, res) => {
        for (const s of sessions.values()) tick(s);
        return jsonOk(res, { items: history });
    });

    app.delete('/api/admin/esp/talk/:id', requireAdmin, (req, res) => {
        const id = String(req.params.id || '');
        if (!ID.test(id) || !sessionOf(id)) return jsonFail(res, '通话记录不存在');
        const active = activeSessionById(id);
        if (active) endSession(active, '后台删除');
        for (const key of ['admin', 'esp']) {
            try { fs.unlinkSync(path.join(root, id + '_' + key + '.wav')); } catch (_) {}
        }
        history = history.filter((h) => h && h.id !== id);
        saveHistory();
        return jsonOk(res, { removed: true });
    });

    // 浏览器麦克风上行：分块 PCM（16k/mono/16bit）直接入队给设备，同时落盘。
    app.post('/api/admin/esp/talk/admin-up', requireAdmin, (req, res) => {
        const s = sessionOf((req.query || {}).sessionId);
        if (!s || s.ended || s.state !== 'active') return jsonFail(res, '对讲会话无效或已结束', 403, 403);
        req._talkDone = false;
        s.adminUp = req;
        req.on('data', (chunk) => {
            if (s.ended || req._talkDone) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (s.peerId) routeUpToPeer(s, buf);
            else pushQueue(s, 'toEsp', buf, 'browserDrop');
            writePcm(s, 'admin', buf);
            s.stats.lastAdminUpAt = Date.now();
        });
        const reply = () => {
            if (!res.headersSent && !res.writableEnded) {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
                res.end('{"ok":true}');
            }
        };
        req.on('end', () => {
            req._talkDone = true;
            if (s.adminUp === req) s.adminUp = null;
            reply();
            if (!s.ended) endSession(s, '后台麦克风已停止');
        });
        req.on('error', () => {
            req._talkDone = true;
            if (s.adminUp === req) s.adminUp = null;
            reply();
        });
    });

    // 浏览器下行：ESP AEC 后上行 PCM，空档补静音保证流畅播放。
    app.get('/api/admin/esp/talk/admin-down', requireAdmin, (req, res) => {
        const s = sessionOf((req.query || {}).sessionId);
        if (!s || s.ended || s.state !== 'active') return jsonFail(res, '对讲会话无效或已结束', 403, 403);
        res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'no-store, no-transform',
            'X-Accel-Buffering': 'no',
        });
        s.adminDown = res;
        res.on('close', () => {
            if (s.adminDown === res) s.adminDown = null;
            if (!s.ended) endSession(s, '后台监听已断开');
        });
        pump(res, s.toAdmin, s, 'up');
    });

    // 通话结束后试听双向录音
    app.get('/api/admin/esp/talk/audio/:id/:track', requireAdmin, (req, res) => {
        const s = sessionOf(req.params.id);
        const track = String(req.params.track || '');
        // 历史记录是 publicSession 的纯数据对象，没有 files 字段；按 id 与 track 还原文件路径。
        const file = path.join(root, s ? s.id + '_' + track + '.wav' : '');
        if (!s || !ID.test(s.id) || !['admin', 'esp'].includes(track) || !fs.existsSync(file))
            return res.status(404).end();
        res.setHeader('Cache-Control', 'no-store');
        res.type('audio/wav');
        return res.sendFile(file);
    });

    // ---- 设备接口 ----
    // 一次性领取：返回 calltalk|<delayMs>|<aec>|<sessionId>
    // 来电（ringing, allowClaim）→ 设备按接听键领取后转 active；主叫侧外呼在对方接听后 allowClaim=true。
    app.get('/api/device/esp/talk/claim', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.type('text/plain');
        const device = safeDeviceId(String((req.query || {}).deviceId || ''));
        const token = String((req.query || {}).token || '');
        const s = sessions.get(device);
        if (!s || s.ended || s.token !== token || !TOKEN.test(token) || s.claimedAt || !s.allowClaim
            || (s.state !== 'ringing' && s.state !== 'active')) return res.end('');
        const now = Date.now();
        if (s.state === 'ringing') {
            s.state = 'active';
            s.answeredBy = 'device';
            s.startedAt = now;
            s.stats.lastEspDownAt = now;
            s.stats.lastEspUpAt = now;
        }
        s.claimedAt = now;
        if (!s.startedAt) s.startedAt = now;
        upsertHistory(s);
        log('[esp-talk] claimed device=' + device + ' id=' + s.id + ' origin=' + (s.origin || '-')
            + ' queueMs=' + (s.claimedAt - s.createdAt));
        if (s.role === 'callee') activatePeerCaller(s);
        return res.end('calltalk|' + s.delayMs + '|' + (s.aec ? 1 : 0) + '|' + s.id);
    });

    // 设备下行：enc=adpcm 时发 83B/10ms 的 16k/4bit ADPCM 帧流（空档补全零帧），
    // 旧固件不带 enc 参数则维持 16k/mono/16bit PCM，向下兼容。
    app.get('/api/device/esp/talk/down', (req, res) => {
        const device = safeDeviceId(String((req.query || {}).deviceId || ''));
        const token = String((req.query || {}).token || '');
        const s = sessions.get(device);
        if (!s || s.ended || s.state !== 'active' || s.token !== token) {
            log('[esp-talk] down 403 device=' + device + ' active=' + !!s + '/' + (s && s.state)
                + ' tokenMatch=' + (s && s.token === token));
            return res.status(403).end();
        }
        const adpcm = String((req.query || {}).enc || '') === 'adpcm';
        s.espAdpcm = adpcm;
        s.downWire = { items: [], bytes: 0 };
        s.downPcmCarry = Buffer.alloc(0);
        s.downEncState = { pred: 0, idx: 0 };
        s.clockAt.down = 0; s.clockDebt.down = 0;
        res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'no-store, no-transform',
            'X-Accel-Buffering': 'no',
        });
        s.espDown = res;
        s.espDownClosedAt = 0;
        s.stats.lastEspDownAt = Date.now();
        res.on('close', () => {
            if (s.espDown === res) {
                s.espDown = null;
                s.espDownClosedAt = Date.now();   // 留 5s 给设备重连，不立即判故障
            }
        });
        pump(res, s.toEsp, s, 'down');
    });

    // 设备上行：enc=adpcm 时按 83B 帧解码成 PCM 转发给浏览器并落盘（浏览器侧仍 PCM，零改动）；
    // 旧固件不带 enc 参数则维持 PCM 直转。
    app.post('/api/device/esp/talk/up', (req, res) => {
        const device = safeDeviceId(String((req.query || {}).deviceId || ''));
        const token = String((req.query || {}).token || '');
        const s = sessions.get(device);
        if (!s || s.ended || s.state !== 'active' || s.token !== token) {
            log('[esp-talk] up 403 device=' + device + ' active=' + !!s + '/' + (s && s.state)
                + ' tokenMatch=' + (s && s.token === token));
            return res.status(403).end();
        }
        const adpcm = String((req.query || {}).enc || '') === 'adpcm';
        s.espAdpcm = adpcm;
        s.upAdpcmCarry = Buffer.alloc(0);
        req._talkDone = false;
        s.espUp = req;
        s.espUpClosedAt = 0;
        // carry 绑定到单条 POST 连接：设备重连时旧 socket 的迟到 data 绝不污染新流的帧对齐
        let upCarry = Buffer.alloc(0);
        let upInBytes = 0, upInChunks = 0, upHdrLoggedAt = 0;
        log('[esp-talk] up open device=' + device + ' id=' + s.id + ' enc=' + (adpcm ? 'adpcm' : 'pcm')
            + ' ce=' + req.headers['content-length'] + ' te=' + req.headers['transfer-encoding']);
        req.on('data', (chunk) => {
            upInBytes += chunk.length; upInChunks++;
            const nowLog = Date.now();
            if (!upHdrLoggedAt || nowLog - upHdrLoggedAt >= 10000) {
                upHdrLoggedAt = nowLog;
                log('[esp-talk] up data device=' + device + ' chunks=' + upInChunks + ' bytes=' + upInBytes);
            }
            if (s.ended || req._talkDone || s.espUp !== req) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (adpcm) {
                const all = Buffer.concat([upCarry, buf]);
                const n = Math.floor(all.length / ADPCM.FRAME_WIRE_BYTES);
                upCarry = n ? all.subarray(n * ADPCM.FRAME_WIRE_BYTES) : all;
                s.upAdpcmCarry = upCarry;
                for (let i = 0; i < n; i++) {
                    const off = i * ADPCM.FRAME_WIRE_BYTES;
                    let pcm = ADPCM.decodeFrame(all, undefined, off);
                    // 与固件 oled-9.95 同标准的满幅近 Nyquist 坏帧保护：ADPCM 偶发帧内发散
                    // 会产生 peak≈32768/hf>1.3 的刺耳爆音，按整帧静音，避免进入网页与录音。
                    let pk = 0, sq = 0, dSq = 0, prev = 0;
                    for (let j = 0; j < 320; j += 2) {
                        const v = pcm.readInt16LE(j);
                        const av = Math.abs(v);
                        if (av > pk) pk = av;
                        sq += av * av; dSq += (v - prev) * (v - prev); prev = v;
                    }
                    const hf = sq ? Math.sqrt(dSq / 160) / Math.sqrt(sq / 160) : 0;
                    if (pk > 18000 && hf > 0.5) {
                        pcm = SILENCE_ADPCM_PCM;
                        s.stats.adpcmBurstFrames = (s.stats.adpcmBurstFrames || 0) + 1;
                        if (s.stats.adpcmBurstFrames <= 5) {
                            log('[esp-talk] adpcm burst muted hdr pred=' + all.readInt16LE(off)
                                + ' idx=' + all[off + 2] + ' chunk=' + buf.length
                                + ' pk=' + pk + ' hf=' + hf.toFixed(2)
                                + ' total=' + s.stats.adpcmBurstFrames);
                        }
                    }
                    if (s.peerId) routeUpToPeer(s, pcm);
                    else pushQueue(s, 'toAdmin', pcm, 'adminDrop');
                    writePcm(s, 'esp', pcm);
                    s.stats.realUpBytes += ADPCM.FRAME_WIRE_BYTES;
                }
                if (!n) return;
            } else {
                if (s.peerId) routeUpToPeer(s, buf);
                else pushQueue(s, 'toAdmin', buf, 'adminDrop');
                writePcm(s, 'esp', buf);
                s.stats.realUpBytes += buf.length;
            }
            s.stats.lastEspUpAt = Date.now();
            s.linkResetStreak = 0; s.linkResetGap = 1200;
        });
        const reply = () => {
            if (!res.headersSent && !res.writableEnded) {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
                res.end('{"ok":true}');
            }
        };
        req.on('end', () => {
            req._talkDone = true;
            log('[esp-talk] up end device=' + device + ' bytes=' + upInBytes + ' chunks=' + upInChunks);
            if (s.espUp === req) {
                s.espUp = null;
                s.espUpClosedAt = Date.now();   // 留 5s 给设备重连，不立即判上行结束
            }
            reply();
        });
        req.on('aborted', () => {
            log('[esp-talk] up aborted device=' + device + ' bytes=' + upInBytes + ' chunks=' + upInChunks);
        });
        req.on('close', () => {
            log('[esp-talk] up close device=' + device + ' bytes=' + upInBytes + ' chunks=' + upInChunks
                + ' done=' + req._talkDone + ' same=' + (s.espUp === req));
        });
        req.on('error', (err) => {
            log('[esp-talk] up error device=' + device + ' msg=' + (err && err.message || err) + ' bytes=' + upInBytes);
            req._talkDone = true;
            if (s.espUp === req) {
                s.espUp = null;
                s.espUpClosedAt = Date.now();
            }
            reply();
        });
    });

    app.post('/api/device/esp/talk/fail', (req, res) => {
        const body = req.body || {};
        const s = sessions.get(safeDeviceId(String(body.deviceId || '')));
        if (!s || s.ended || s.token !== String(body.token || '')) return jsonFail(res, '会话不匹配', 403, 403);
        endSession(s, normDeviceReason(body.reason), 'failed');
        return jsonOk(res, { accepted: true });
    });

    app.post('/api/device/esp/talk/end', (req, res) => {
        const body = req.body || {};
        const s = sessions.get(safeDeviceId(String(body.deviceId || '')));
        if (!s || s.ended || s.token !== String(body.token || '')) return jsonOk(res, { accepted: false });
        const raw = String(body.reason || '').trim();
        if (raw === 'reject') endSession(s, s.origin === 'h5' ? '对方已拒绝' : '被叫拒接', 'ended');
        else if (raw === 'hangup') endSession(s, s.state === 'ringing' ? '主叫挂断' : '已挂断', 'ended');
        else endSession(s, normDeviceReason(raw), s.state === 'ringing' ? 'failed' : 'failed');
        return jsonOk(res, { accepted: true });
    });

    // ---- 设备拨号（ESP 拨 3 位通讯录号码）----
    // 纯文本响应：ok|<token>|<name> / busy|<原因> / fail|<原因>
    app.post('/api/device/esp/call/dial', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.type('text/plain; charset=utf-8');
        const fail = (msg) => res.end('fail|' + String(msg || '拨号失败').replace(/[|\r\n]/g, ' ').slice(0, 80));
        const body = req.body || {};
        const device = safeDeviceId(String(body.deviceId || ''));
        const machine = machineOf(device);
        if (!machine || !/^esp/i.test(device) || (machine.role || (machine.espCfg || {}).role) === 'slave')
            return fail('设备无效');
        const number = String(body.number || '').trim();
        if (!/^\d{3}$/.test(number)) return fail('号码必须是3位数字');
        if (deviceBusy(device)) return res.end('busy|本机正在通话中');
        const contacts = Array.isArray(contactsOf()) ? contactsOf() : [];
        const contact = contacts.find((c) => c && c.number === number);
        if (!contact) return fail('号码不存在');
        const safeName = String(contact.name || '').replace(/[|\r\n]/g, ' ').slice(0, 30);

        if (contact.type === 'wechat') {
            const cfg = wecomPush && typeof wecomPush.read === 'function' ? (wecomPush.read() || {}) : {};
            if (cfg.enabled !== true) return fail('微信推送未启用');
            const recipient = (Array.isArray(cfg.recipients) ? cfg.recipients : []).find((r) => r.id === contact.recipientId);
            if (!recipient || !recipient.userId) return fail('联系人未配置微信接收人');
            const code = typeof codeForDevice === 'function' ? codeForDevice(device) : '';
            if (!code) return fail('未生成留言板短码');
            const base = String(wecomBase || process.env.WECOM_PUBLIC_BASE || 'https://www.potatokid.cn').replace(/\/+$/, '');
            let s;
            try {
                s = makeSession({
                    deviceId: device, origin: 'device', target: 'wechat', role: 'caller', allowClaim: false,
                    caller: { kind: 'device', number, name: safeName, deviceId: device },
                    callee: { kind: 'h5', number, name: safeName, recipientId: recipient.id, userId: recipient.userId },
                });
            } catch (e) { return fail('呼叫失败：' + e.message); }
            const link = base + '/m/' + encodeURIComponent(code) + '?call=' + s.id;
            const text = '【来电】' + (deviceNameOf(device) || 'ESP 主机') + ' 来电\n'
                + safeName + '（号码 ' + number + '）\n点击接听：' + link;
            Promise.resolve().then(() => wecomPush.sendText(recipient.userId, text, 'call')).catch((e) => {
                log('[esp-talk] wecom call notify failed: ' + (e && e.message || e));
                const cur = sessions.get(device);
                if (cur === s && !s.ended && s.state === 'ringing') endSession(s, '微信通知发送失败', 'failed');
            });
            log('[esp-talk] dial device=' + device + ' number=' + number + ' -> wechat ' + recipient.id + ' id=' + s.id);
            return res.end('ok|' + s.token + '|' + safeName);
        }

        if (contact.type === 'host') {
            const targetId = String(contact.deviceId || '');
            const target = targetId ? machineOf(targetId) : null;
            if (!target || !/^esp/i.test(targetId)) return fail('联系人目标主机不存在');
            if ((target.role || (target.espCfg || {}).role) === 'slave') return fail('目标主机是从机，不支持通话');
            if (targetId === device) return fail('不能呼叫本机');
            if (!target.lastSeen || Date.now() - Number(target.lastSeen) > 90000) return fail('对方主机不在线');
            if (!callCapable(target)) return fail('对方主机版本过旧，请先升级');
            if (deviceBusy(targetId)) {
                pushNotice(targetId, BUSY_NOTICE);
                return res.end('busy|对方正在通话中');
            }
            const caller = { kind: 'device', number, name: safeName, deviceId: device };
            let a = null, b = null;
            try {
                const idA = crypto.randomBytes(12).toString('hex');
                const tokenA = crypto.randomBytes(24).toString('hex');
                const idB = crypto.randomBytes(12).toString('hex');
                const tokenB = crypto.randomBytes(24).toString('hex');
                a = makeSession({
                    id: idA, token: tokenA, deviceId: device, origin: 'device', target: 'host',
                    role: 'caller', allowClaim: false, caller,
                    callee: { kind: 'host', deviceId: targetId, name: deviceNameOf(targetId) || targetId },
                });
                b = makeSession({
                    id: idB, token: tokenB, deviceId: targetId, origin: 'device', target: 'device',
                    role: 'callee', allowClaim: true, caller,
                    callee: { kind: 'device', deviceId: targetId },
                });
                a.peerId = b.id;
                b.peerId = a.id;
                upsertHistory(a);
                upsertHistory(b);
            } catch (e) {
                if (a && !a.ended) endSession(a, '呼叫失败', 'failed', { noPeer: true });
                if (b && !b.ended) endSession(b, '呼叫失败', 'failed', { noPeer: true });
                return fail('呼叫失败：' + e.message);
            }
            notifyTalkStart(b, 'incoming');
            log('[esp-talk] dial device=' + device + ' number=' + number + ' -> host ' + targetId
                + ' a=' + a.id + ' b=' + b.id);
            return res.end('ok|' + a.token + '|' + safeName);
        }
        return fail('联系人目标类型无效');
    });

    // 设备挂断/拒接兜底（不带 token 时按 deviceId 查活跃会话）
    app.post('/api/device/esp/call/hangup', (req, res) => {
        const body = req.body || {};
        const device = safeDeviceId(String(body.deviceId || ''));
        const s = sessions.get(device);
        if (!s || s.ended) return jsonOk(res, { ended: false });
        if (body.reject === true || body.reject === 'true' || body.reason === 'reject')
            endSession(s, '被叫拒接', 'ended');
        else if (s.state === 'ringing') endSession(s, '主叫挂断', 'ended');
        else endSession(s, '已挂断', 'ended');
        return jsonOk(res, { ended: true });
    });

    // ---- H5 留言板呼叫接口（按短码定位设备，无需 admin 登录）----
    function h5CallSession(code, callId) {
        const device = codeDevice(code);
        if (!device) return null;
        const s = sessionOf(String(callId || ''));
        if (!s || s.deviceId !== device) return null;
        // 仅 H5 参与的会话（H5 呼叫主机 / 主机拨微信号）允许 H5 侧操作
        if (!(s.origin === 'h5' || s.target === 'wechat')) return null;
        return s;
    }
    app.get('/api/m/:code/call/status', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const device = codeDevice(req.params.code);
        const machine = device && machineOf(device);
        if (!device || !machine) return jsonFail(res, '链接无效或设备不存在', undefined, 404);
        const s = sessionOf(String((req.query || {}).callId || ''));
        if (!s || s.deviceId !== device) return jsonFail(res, '通话不存在或已结束');
        if (!s.ended && sessions.get(device) === s) tick(s);
        const originH5 = s.origin === 'h5';
        return jsonOk(res, {
            id: s.id, state: s.state, reason: s.reason || '',
            direction: originH5 ? 'out' : 'in',
            role: originH5 ? 'caller' : (s.target === 'wechat' ? 'callee' : 'none'),
            canAnswer: !s.ended && s.state === 'ringing' && s.target === 'wechat',
            deviceId: device,
            deviceName: (machine.displayName || machine.name || device),
            number: (s.caller && s.caller.number) || '',
            name: (s.caller && s.caller.name) || '',
            contactName: (s.callee && s.callee.name) || '',
            createdAt: Number(s.createdAt) || 0,
            startedAt: Number(s.startedAt) || 0,
            endedAt: Number(s.endedAt) || 0,
            durationMs: Number(s.durationMs) || 0,
        });
    });
    app.post('/api/m/:code/call/start', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const device = codeDevice(req.params.code);
        const machine = device && machineOf(device);
        if (!device || !machine || !/^esp/i.test(device) || (machine.role || (machine.espCfg || {}).role) === 'slave')
            return jsonFail(res, '链接无效或设备不支持呼叫');
        if (!machine.lastSeen || Date.now() - Number(machine.lastSeen) > 90000)
            return jsonFail(res, '设备不在线，暂时无法呼叫');
        if (!callCapable(machine)) return jsonFail(res, '设备版本过旧，请先升级固件');
        if (deviceBusy(device)) {
            pushNotice(device, BUSY_NOTICE);
            return jsonFail(res, '对方正在通话中', undefined, 200, { busy: true });
        }
        let s;
        try {
            const callerName = String(h5CallerNameFor(device) || '留言板').slice(0, 30);
            s = makeSession({
                deviceId: device, origin: 'h5', target: 'device', role: '', allowClaim: true,
                caller: { kind: 'h5', number: '手机', name: callerName },
                callee: { kind: 'device', deviceId: device },
            });
        } catch (e) { return jsonFail(res, '呼叫失败：' + e.message); }
        notifyTalkStart(s, 'incoming');
        log('[esp-talk] h5 call device=' + device + ' id=' + s.id);
        return jsonOk(res, { callId: s.id, state: s.state }, '正在呼叫');
    });
    app.post('/api/m/:code/call/answer', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const device = codeDevice(req.params.code);
        const callId = String((req.body || {}).callId || '');
        const s = sessions.get(device);
        if (!device || !s || s.ended || s.id !== callId) return jsonFail(res, '来电已结束');
        if (s.target !== 'wechat' || s.state !== 'ringing') return jsonFail(res, '当前来电不可接听');
        if (Date.now() - s.createdAt > RING_TTL_MS) {
            endSession(s, '无人接听', 'failed');
            return jsonFail(res, '来电已过期');
        }
        const now = Date.now();
        s.state = 'active';
        s.answeredBy = 'h5';
        s.startedAt = now;
        s.allowClaim = true;
        s.stats.lastEspDownAt = now;
        s.stats.lastEspUpAt = now;
        upsertHistory(s);
        notifyTalkStart(s, 'outgoing');
        log('[esp-talk] h5 answered id=' + s.id + ' device=' + device);
        return jsonOk(res, { callId: s.id, state: 'active' }, '已接听');
    });
    app.post('/api/m/:code/call/hangup', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const device = codeDevice(req.params.code);
        const callId = String((req.body || {}).callId || '');
        const s = sessions.get(device);
        if (!device || !s || s.ended || s.id !== callId) return jsonOk(res, { ended: false });
        let reason = '已挂断';
        if (s.state === 'ringing') {
            if (s.origin === 'h5') reason = '对方已挂断';
            else if (s.target === 'wechat') reason = '对方已拒绝';
        }
        endSession(s, reason, 'ended');
        return jsonOk(res, { ended: true });
    });
    // H5 下行：设备 AEC 后上行 PCM（空档补静音），与后台 admin-down 同一队列。
    app.get('/api/m/talk/down', (req, res) => {
        const q = req.query || {};
        const s = h5CallSession(q.code, q.callId);
        if (!s || s.ended || s.state !== 'active') return jsonFail(res, '通话无效或已结束', 403, 403);
        res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'no-store, no-transform',
            'X-Accel-Buffering': 'no',
        });
        s.adminDown = res;
        res.on('close', () => {
            if (s.adminDown === res) s.adminDown = null;
            if (!s.ended) endSession(s, '手机端已断开');
        });
        pump(res, s.toAdmin, s, 'up');
    });

    // 浏览器上行 WebSocket：后台是 HTTP/1.1 明文，Chrome/Edge 会直接拒绝
    // body 为 ReadableStream 的 fetch（TypeError: Failed to fetch，请求甚至不会发出），
    // 因此改用同端口 WS 二进制帧传输 16k/mono/16bit PCM，固件与现有 WS 网关均不动。
    function attachWs(httpServer, wsPath) {
        if (!httpServer || !wsPath) return null;
        const { WebSocketServer } = require('ws');
        const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
        // oled-12.06：设备音频独立 WebSocket（双向二进制 ADPCM 帧），HTTP 双流保留作补偿。
        const devWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
        devWss.on('connection', (ws, s) => {
            if (!s || s.ended) { try { ws.close(4000, 'ended'); } catch (_) {} return; }
            ws.binaryType = 'nodebuffer';
            const old = s.espAudioWs;
            if (old && old !== ws) { try { old.close(4001, 'replaced'); } catch (_) {} }
            s.espAudioWs = ws;
            s.espAdpcm = true;
            s.downWire = { items: [], bytes: 0 };
            s.downPcmCarry = Buffer.alloc(0);
            s.downEncState = { pred: 0, idx: 0 };
            s.clockAt.down = 0; s.clockDebt.down = 0;
            s.espDownClosedAt = 0; s.espUpClosedAt = 0;
            s.stats.lastEspDownAt = Date.now(); s.stats.lastEspUpAt = Date.now();
            let outBuf = Buffer.alloc(0);
            const sink = {
                writableEnded: false,
                get writableLength() { return ws.bufferedAmount || 0; },
                write(buf) {
                    if (ws.readyState !== ws.OPEN) return;
                    outBuf = outBuf.length ? Buffer.concat([outBuf, buf]) : Buffer.from(buf);
                    while (outBuf.length >= 166) {
                        const chunk = outBuf.subarray(0, 166);
                        outBuf = outBuf.subarray(166);
                        try { ws.send(chunk, { binary: true }); } catch (_) {}
                    }
                },
                end() {
                    if (this.writableEnded) return;
                    this.writableEnded = true;
                    try { ws.send(JSON.stringify({ t: 'end' })); } catch (_) {}
                    try { ws.close(4000, 'ended'); } catch (_) {}
                },
            };
            s.espDown = sink;
            s.espUp = ws;
            let upCarry = Buffer.alloc(0);
            let upBytes = 0, upChunks = 0, upLogAt = 0;
            log('[esp-talk] audio ws open device=' + s.deviceId + ' id=' + s.id);
            ws.on('message', (data, isBinary) => {
                if (!isBinary || s.ended || s.espAudioWs !== ws) return;
                const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
                upBytes += buf.length; upChunks++;
                const nowLog = Date.now();
                if (!upLogAt || nowLog - upLogAt >= 10000) {
                    upLogAt = nowLog;
                    log('[esp-talk] up data device=' + s.deviceId + ' ws=1 chunks=' + upChunks + ' bytes=' + upBytes);
                }
                const all = upCarry.length ? Buffer.concat([upCarry, buf]) : buf;
                const n = Math.floor(all.length / ADPCM.FRAME_WIRE_BYTES);
                upCarry = n ? all.subarray(n * ADPCM.FRAME_WIRE_BYTES) : all;
                if (!n) return;
                ingestUpAdpcm(s, all, 0, n);
                s.stats.lastEspUpAt = Date.now();
                s.linkResetStreak = 0; s.linkResetGap = 1200;
            });
            ws.on('close', () => {
                log('[esp-talk] audio ws close device=' + s.deviceId + ' id=' + s.id + ' bytes=' + upBytes + ' chunks=' + upChunks);
                if (s.espAudioWs === ws) {
                    s.espAudioWs = null;
                    if (s.espDown === sink) { s.espDown = null; s.espDownClosedAt = Date.now(); }
                    if (s.espUp === ws) { s.espUp = null; s.espUpClosedAt = Date.now(); }
                }
            });
            ws.on('error', (err) => {
                log('[esp-talk] audio ws error device=' + s.deviceId + ' msg=' + (err && err.message || err));
            });
        });
        httpServer.on('upgrade', (request, socket, head) => {
            let url;
            try { url = new URL(request.url, 'http://localhost'); } catch (_) { return; }
            if (url.pathname === DEVICE_WS_PATH) {
                const device = safeDeviceId(String(url.searchParams.get('deviceId') || ''));
                const token = String(url.searchParams.get('token') || '');
                const sess = sessions.get(device);
                if (!sess || sess.ended || sess.state !== 'active' || sess.token !== token || !TOKEN.test(token)) {
                    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
                    socket.destroy(); return;
                }
                devWss.handleUpgrade(request, socket, head, (ws) => devWss.emit('connection', ws, sess));
                return;
            }
            // H5 留言板上行（按短码 + 通话 id 鉴权，不走 admin cookie）
            if (url.pathname === H5_WS_PATH) {
                const hs = h5CallSession(url.searchParams.get('code'), url.searchParams.get('callId'));
                if (!hs || hs.ended || hs.state !== 'active') {
                    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
                    socket.destroy(); return;
                }
                wss.handleUpgrade(request, socket, head, (ws) => {
                    wss.emit('connection', ws, request, hs);
                });
                return;
            }
            if (url.pathname !== wsPath) return;
            const cookies = {};
            String(request.headers.cookie || '').split(';').forEach((pair) => {
                const i = pair.indexOf('=');
                if (i > 0) {
                    try { cookies[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim()); }
                    catch (_) {}
                }
            });
            request.cookies = cookies;
            const admin = typeof adminOf === 'function' ? adminOf(request) : null;
            const s = sessionOf(String(url.searchParams.get('sessionId') || ''));
            if (!admin || !s || s.ended || s.state !== 'active') {
                socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
                socket.destroy();
                return;
            }
            wss.handleUpgrade(request, socket, head, (ws) => {
                wss.emit('connection', ws, request, s);
            });
        });
        wss.on('connection', (ws, request, s) => {
            ws.binaryType = 'nodebuffer';
            if (s.adminUpWs && s.adminUpWs !== ws) {
                try { s.adminUpWs.close(4001, 'replaced'); } catch (_) {}
            }
            s.adminUpWs = ws;
            s.stats.lastAdminUpAt = Date.now();
            log('[esp-talk] admin ws connected device=' + s.deviceId + ' id=' + s.id
                + ' h5=' + (s.origin === 'h5' || s.target === 'wechat' ? 1 : 0));
            ws.on('message', (data, isBinary) => {
                if (!isBinary || s.ended) return;
                const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
                if (s.peerId) routeUpToPeer(s, buf);
                else pushQueue(s, 'toEsp', buf, 'browserDrop');
                writePcm(s, 'admin', buf);
                s.stats.lastAdminUpAt = Date.now();
            });
            ws.on('close', () => {
                if (s.adminUpWs === ws) s.adminUpWs = null;
                if (!s.ended) endSession(s, (s.origin === 'h5' || s.target === 'wechat') ? '手机端已断开' : '后台麦克风已停止');
            });
            ws.on('error', () => {});
        });
        return wss;
    }

    return { talkFor, sessions, endSession, attachWs, H5_WS_PATH };
}

module.exports = { attachEspTalk, H5_WS_PATH };
