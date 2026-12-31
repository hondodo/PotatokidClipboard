'use strict';
// ESP 全双工对讲（oled-9.90+）：单麦 + 喇叭播放 PCM 参考做 esp_aec，
// 浏览器与 ESP 主机之间经 HTTP 分块流实时双向传输 16k/mono/16bit PCM，不经 STT/LLM/TTS。
//
// 链路（全部复用现有 HTTP 端口，不动 WebSocket 网关、不新增固件常驻任务）：
//   后台拨打 → 心跳 config.callTalk 下发 48 字符一次性 token
//   → 固件领取 calltalk|<delayMs>|<aec>|<sessionId>
//   → 固件 GET  /api/device/esp/talk/down  接收后台下行 PCM（空档补静音，保证 I2S 不断供）
//   → 固件 POST /api/device/esp/talk/up    非阻塞回传 AEC 后上行 PCM
//   → 浏览器 WS   /api/admin/esp/talk/ws-up 发送麦克风 PCM（HTTP/1.1 明文下 Chrome 拒绝
//     ReadableStream 流式 POST，所以浏览器上行走 WebSocket；兼容的旧流式 POST 仍保留）
//   → 浏览器 GET  /api/admin/esp/talk/admin-down 接收 ESP 上行 PCM 并播放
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
const CLAIM_TTL_MS = 90000;
const LINK_LOST_MS = 15000;
const TALK_MAX_MS = 10 * 60 * 1000;
const HISTORY_MAX = 20;
const SILENCE = Buffer.alloc(CHUNK_BYTES);
const SILENCE_ADPCM_PCM = Buffer.alloc(ADPCM.FRAME_PCM_BYTES);   // 320B，坏帧静音替换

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
        onTalkEnd = () => {}, onTalkStart = () => {}, log = () => {},
    } = opts;
    const root = path.join(datasDir, 'esp_talk');
    const historyFile = path.join(root, 'history.json');
    const fsync = () => { try { fs.mkdirSync(root, { recursive: true }); } catch (_) {} };
    const sessions = new Map();   // deviceId -> session（每台主机仅一条）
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
            createdAt: s.createdAt, claimedAt: s.claimedAt || 0, startedAt: s.startedAt || 0,
            endedAt: s.endedAt || 0, durationMs: s.durationMs || 0, reason: s.reason || '',
            stats: { ...s.stats },
            adminUrl: s.files.admin ? '/api/admin/esp/talk/audio/' + s.id + '/admin' : '',
            espUrl: s.files.esp ? '/api/admin/esp/talk/audio/' + s.id + '/esp' : '',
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
    function endSession(s, reason, state) {
        if (!s || s.ended) return;
        s.ended = true;
        s.state = state || (s.state === 'ringing' ? 'failed' : 'ended');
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
        try { onTalkEnd(s.deviceId, s.id, s.reason, s.state); } catch (_) {}
        upsertHistory(s);
        log('[esp-talk] end device=' + s.deviceId + ' id=' + s.id + ' state=' + s.state
            + ' enc=' + (s.espAdpcm ? 'adpcm' : 'pcm')
            + ' reason=' + s.reason + ' durationMs=' + s.durationMs
            + ' downBytes=' + s.stats.downBytes + ' upBytes=' + s.stats.upBytes
            + ' realUpBytes=' + (s.stats.realUpBytes || 0)
            + ' espDrop=' + s.stats.espDrop + ' browserDrop=' + s.stats.browserDrop
            + ' adminDrop=' + (s.stats.adminDrop || 0));
    }
    function tick(s) {
        if (!s || s.ended) return;
        const now = Date.now();
        if (s.state === 'ringing' && now - s.createdAt > CLAIM_TTL_MS) {
            return endSession(s, '超时未接听', 'failed');
        }
        if (s.state === 'active') {
            if (s.startedAt && now - s.startedAt > TALK_MAX_MS)
                return endSession(s, '通话达到最大时长', 'ended');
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
    // oled-12.06：设备音频 WebSocket 上行解码（83B ADPCM 帧 → PCM 转发浏览器 + 落盘）。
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
            pushQueue(s, 'toAdmin', pcm, 'adminDrop');
            writePcm(s, 'esp', pcm);
            s.stats.realUpBytes += ADPCM.FRAME_WIRE_BYTES;
        }
    }
    function talkFor(deviceId) {
        const s = sessions.get(deviceId);
        if (!s || s.ended) return '';
        tick(s);
        return s.state === 'ringing' && TOKEN.test(s.token) ? s.token : '';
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

    // ---- 后台接口 ----
    app.post('/api/admin/esp/talk/start', requireAdmin, (req, res) => {
        const body = req.body || {};
        const chk = checkDevice(body, true);
        if (chk.error) return jsonFail(res, chk.error);
        const device = chk.device;
        const old = sessions.get(device);
        if (old && !old.ended) return jsonFail(res, '该主机已有对讲进行中，请先挂断');
        fsync();
        const id = crypto.randomBytes(12).toString('hex');
        const token = crypto.randomBytes(24).toString('hex');
        const aec = body.aec !== false && body.aec !== 'false';
        const delayMs = Math.max(0, Math.min(600, Number(body.delayMs) === 0 ? 0 : (Number(body.delayMs) || 95)));
        const adminPath = path.join(root, id + '_admin.wav');
        const espPath = path.join(root, id + '_esp.wav');
        const s = {
            id, token, deviceId: device, state: 'ringing', aec, delayMs,
            createdAt: Date.now(), claimedAt: 0, startedAt: 0, endedAt: 0, durationMs: 0,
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
                lastEspDownAt: Date.now(), lastEspUpAt: Date.now(), lastAdminUpAt: Date.now(),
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
            return jsonFail(res, '录音文件创建失败：' + e.message);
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
        // oled-12.05：控制 WS 立刻推送来电 token，设备秒接听；离线时仍靠心跳 config.callTalk 补偿。
        try { onTalkStart(device, { token, sessionId: id, aec, delayMs }); } catch (_) {}
        log('[esp-talk] ringing device=' + device + ' id=' + id + ' aec=' + aec + ' delayMs=' + delayMs);
        return jsonOk(res, publicSession(s), '已发起对讲，等待设备自动接听（最多 90 秒）');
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
        const active = sessions.get(id);
        if (active && !active.ended) endSession(active, '后台删除');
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
            pushQueue(s, 'toEsp', buf, 'browserDrop');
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
    app.get('/api/device/esp/talk/claim', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.type('text/plain');
        const device = safeDeviceId(String((req.query || {}).deviceId || ''));
        const token = String((req.query || {}).token || '');
        const s = sessions.get(device);
        if (!s || s.ended || s.state !== 'ringing' || s.token !== token || !TOKEN.test(token)) return res.end('');
        s.state = 'active';
        s.claimedAt = Date.now();
        s.startedAt = Date.now();
        s.stats.lastEspDownAt = Date.now();
        s.stats.lastEspUpAt = Date.now();
        upsertHistory(s);
        log('[esp-talk] claimed device=' + device + ' id=' + s.id + ' queueMs=' + (s.claimedAt - s.createdAt));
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
                    pushQueue(s, 'toAdmin', pcm, 'adminDrop');
                    writePcm(s, 'esp', pcm);
                    s.stats.realUpBytes += ADPCM.FRAME_WIRE_BYTES;
                }
                if (!n) return;
            } else {
                pushQueue(s, 'toAdmin', buf, 'adminDrop');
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
        endSession(s, String(body.reason || '设备端异常').slice(0, 200), 'failed');
        return jsonOk(res, { accepted: true });
    });

    app.post('/api/device/esp/talk/end', (req, res) => {
        const body = req.body || {};
        const s = sessions.get(safeDeviceId(String(body.deviceId || '')));
        if (!s || s.ended || s.token !== String(body.token || '')) return jsonOk(res, { accepted: false });
        endSession(s, String(body.reason || '设备结束通话').slice(0, 200));
        return jsonOk(res, { accepted: true });
    });

    // 浏览器上行 WebSocket：后台目前是 HTTP/1.1 明文，Chrome/Edge 会直接拒绝
    // body 为 ReadableStream 的 fetch（TypeError: Failed to fetch，请求甚至不会发出），
    // 因此改用同端口 WS 二进制帧传输 16k/mono/16bit PCM，固件与现有 WS 网关均不动。
    function attachWs(httpServer, wsPath) {
        if (!httpServer || !wsPath) return null;
        const { WebSocketServer } = require('ws');
        const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
        // oled-12.06：设备音频独立 WebSocket（双向二进制 ADPCM 帧），HTTP 双流保留作补偿。
        const DEVICE_WS_PATH = '/api/device/esp/talk/audio';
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
            log('[esp-talk] admin ws connected device=' + s.deviceId + ' id=' + s.id);
            ws.on('message', (data, isBinary) => {
                if (!isBinary || s.ended) return;
                const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
                pushQueue(s, 'toEsp', buf, 'browserDrop');
                writePcm(s, 'admin', buf);
                s.stats.lastAdminUpAt = Date.now();
            });
            ws.on('close', () => {
                if (s.adminUpWs === ws) s.adminUpWs = null;
                if (!s.ended) endSession(s, '后台麦克风已停止');
            });
            ws.on('error', () => {});
        });
        return wss;
    }

    return { talkFor, sessions, endSession, attachWs };
}

module.exports = { attachEspTalk };
