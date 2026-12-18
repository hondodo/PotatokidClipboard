'use strict';
// oled-talk 远程提问唤醒：手机经 HTTPS 上传音频后，后端无法主动连 NAT 后的 ESP，
// 于是挂一个「待唤醒」标记；设备空闲时每 1.2s 拉 music/pending，响应里搭车带回
// wake|<sid>，设备据此进入思考态并用该 sid 走 500ms 快速轮询取应答。
// 进程内单例 Map 即可（同一 Express 实例、短时消费），无需落库。

const WAKE_TTL_MS = 60000;   // 标记有效期：超过 60s 未取视为过期，防止陈旧 sid 误唤醒
const wakes = new Map();     // deviceId -> { sid, at }

function setWake(deviceId, sid) {
    const id = String(deviceId || '');
    if (!id) return false;
    wakes.set(id, { sid: Number(sid) || 0, at: Date.now() });
    return true;
}

// 取出并消费唤醒标记；过期返回 null。设备拉到一次即清，避免重复唤醒。
function takeWake(deviceId) {
    const id = String(deviceId || '');
    const w = wakes.get(id);
    if (!w) return null;
    wakes.delete(id);
    if (Date.now() - w.at > WAKE_TTL_MS) return null;
    return w;
}

// 仅供测试/诊断：查看未消费的标记数量
function pendingCount() {
    return wakes.size;
}

module.exports = { setWake, takeWake, pendingCount, WAKE_TTL_MS };
