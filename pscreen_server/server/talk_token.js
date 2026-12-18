'use strict';
// oled-talk 局域网语音面板的配对 token：用会话密钥对 deviceId 做 HMAC，
// 确定性生成、无需落库。短链生成与固件命令路由校验共用同一套算法。
const crypto = require('crypto');

function tokenFor(secret, deviceId) {
    return crypto.createHmac('sha256', secret).update('talk:' + String(deviceId)).digest('base64url').slice(0, 16);
}

function tokenOk(secret, deviceId, token) {
    if (typeof token !== 'string' || !token) return false;
    const expected = tokenFor(secret, deviceId);
    const a = Buffer.from(token), b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { tokenFor, tokenOk };
