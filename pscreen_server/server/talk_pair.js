'use strict';
// oled-talk 现场配对：设备按键生成 8 位数字短码显示在 OLED 上，
// 手机打开 /pair 输码 → 后端校验一次性作废 → 签发 30 天绑定 cookie。
// 短码与失败计数均为进程内单例（同一 Express 实例、短时消费），无需落库；
// cookie 用 HMAC 签名防伪造。防暴力破解靠 8 位(1亿组合)+2分钟时效+按 IP 失败限流。
const crypto = require('crypto');

const CODE_TTL_MS = 2 * 60 * 1000;              // 短码 2 分钟有效
const BIND_TTL_MS = 30 * 24 * 60 * 60 * 1000;   // 绑定 cookie 30 天
const MAX_WRONG = 5;                            // 同一 IP 连续错 5 次，短暂锁定
const WRONG_LOCK_MS = 10 * 60 * 1000;           // 锁定 10 分钟

// deviceId -> { code, expire }；code -> deviceId（反查，输码时用）
const byDevice = new Map();
const byCode = new Map();
// ip -> { count, until }：输错失败限流
const wrongByIp = new Map();

function cleanExpired() {
    const now = Date.now();
    for (const [id, rec] of byDevice) {
        if (rec.expire <= now) {
            if (rec.code) byCode.delete(rec.code);
            byDevice.delete(id);
        }
    }
}

// 生成 8 位数字码（10000000~99999999，避免前导 0 带来的位数混淆）。
function randomCode() {
    return String(crypto.randomInt(10000000, 100000000));
}

// 为设备签发新码；同一设备旧码立即作废（「再按作废，重新生成」）。
function issueCode(deviceId) {
    const id = String(deviceId || '');
    if (!id) return null;
    cleanExpired();
    const prev = byDevice.get(id);
    if (prev && prev.code) byCode.delete(prev.code);
    let code = randomCode();
    let guard = 0;
    while (byCode.has(code) && guard++ < 20) code = randomCode();
    byCode.set(code, id);
    byDevice.set(id, { code, expire: Date.now() + CODE_TTL_MS });
    return code;
}

// 主动作废设备当前码（不改 cookie 绑定）。返回是否确有码被作废。
function revokeCode(deviceId) {
    const id = String(deviceId || '');
    const rec = byDevice.get(id);
    if (!rec) return false;
    if (rec.code) byCode.delete(rec.code);
    byDevice.delete(id);
    return true;
}

// 校验手机输入的码。成功一次性消费并返回 deviceId。
// 返回 { ok, deviceId|null, reason }  reason: ok|not-found|expired
function consumeCode(codeInput) {
    const code = String(codeInput || '').replace(/\D/g, '').slice(0, 8);
    if (code.length !== 8) return { ok: false, deviceId: null, reason: 'not-found' };
    cleanExpired();
    const id = byCode.get(code);
    if (!id) return { ok: false, deviceId: null, reason: 'not-found' };
    const rec = byDevice.get(id);
    if (!rec || rec.expire <= Date.now()) {
        byCode.delete(code);
        byDevice.delete(id);
        return { ok: false, deviceId: null, reason: 'expired' };
    }
    // 输对：一次性消费，立即删除，杜绝同一码重复使用。
    byCode.delete(code);
    byDevice.delete(id);
    return { ok: true, deviceId: id, reason: 'ok' };
}

// ---- 按 IP 失败限流（防暴力试码） ----

// 该 IP 是否被锁定
function isBlocked(ip) {
    const rec = wrongByIp.get(String(ip || ''));
    if (!rec) return false;
    if (rec.until && rec.until > Date.now()) return true;
    if (rec.until && rec.until <= Date.now()) { wrongByIp.delete(String(ip)); return false; }
    return false;
}

// 记一次输错；达到上限则锁定，返回是否已被锁定
function noteWrong(ip) {
    const key = String(ip || '');
    const rec = wrongByIp.get(key) || { count: 0, until: 0 };
    rec.count += 1;
    if (rec.count >= MAX_WRONG) {
        rec.until = Date.now() + WRONG_LOCK_MS;
        rec.count = 0;
    }
    wrongByIp.set(key, rec);
    return !!rec.until && rec.until > Date.now();
}

// 配对成功后清零该 IP 的失败计数
function clearWrong(ip) {
    wrongByIp.delete(String(ip || ''));
}

// ---- 绑定 cookie：HMAC 签名 设备列表+exp，防伪造；滑动续期由调用方重签 ----
// 格式：id1,id2,id3.过期时间.签名（多设备逗号分隔）。
// 关键兼容：单设备时「id.过期.签名」与老格式完全一致，且签名 payload 规则不变
// （talk-bind:<第一段>.<exp>），故老 cookie 无需迁移即可通过新校验，反之亦然。

function signBindings(secret, deviceIds, expMs) {
    const ids = (Array.isArray(deviceIds) ? deviceIds : [deviceIds])
        .map(function(x){ return String(x || '').trim(); }).filter(Boolean);
    if (!ids.length) return '';
    const uniq = [];
    for (const id of ids) if (uniq.indexOf(id) === -1) uniq.push(id); // 去重保序
    const list = uniq.join(',');
    const exp = String(expMs || 0);
    if (!/^\d+$/.test(exp)) return '';
    const payload = list + '.' + exp;
    const sig = crypto.createHmac('sha256', String(secret || ''))
        .update('talk-bind:' + payload).digest('base64url').slice(0, 24);
    return payload + '.' + sig;
}

// 兼容老调用：签单个设备（签名与多设备格式单设备时完全一致）
function signBinding(secret, deviceId, expMs) {
    return signBindings(secret, [deviceId], expMs);
}

function verifyBindings(secret, token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    // deviceId 不含点（形如 esp32s3-xxx），逗号列表也不含点，故固定 3 段
    if (parts.length !== 3) return null;
    const [list, expStr, sig] = parts;
    const ids = list.split(',').map(function(x){ return String(x || '').trim(); }).filter(Boolean);
    if (!ids.length || !/^\d+$/.test(expStr) || !sig) return null;
    const expected = crypto.createHmac('sha256', String(secret || ''))
        .update('talk-bind:' + list + '.' + expStr).digest('base64url').slice(0, 24);
    const a = Buffer.from(sig), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return null;
    return { deviceIds: ids, exp };
}

// 兼容老调用：返回 deviceId（列表第一个）并附带完整 deviceIds
function verifyBinding(secret, token) {
    const v = verifyBindings(secret, token);
    if (!v) return null;
    return { deviceId: v.deviceIds[0], deviceIds: v.deviceIds, exp: v.exp };
}

// 仅供测试/诊断
function pendingCount() {
    return byDevice.size;
}

module.exports = {
    issueCode, revokeCode, consumeCode,
    isBlocked, noteWrong, clearWrong,
    signBinding, verifyBinding, signBindings, verifyBindings,
    pendingCount, CODE_TTL_MS, MAX_WRONG, WRONG_LOCK_MS, BIND_TTL_MS,
};
