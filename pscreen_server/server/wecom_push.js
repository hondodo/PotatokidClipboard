// 企业微信自建应用推送（ESP 主机录音 -> 指定家人微信）。
//
// 配置落 datas/admin/wecom_push.json（不进 git）：
//   enabled, corpId, agentId, secret, token, encodingAesKey,
//   recipients: [{ id, name, userId }], targets: { <deviceId>: <recipientId> }
//
// 提供两件事：
//   1. GET/POST /api/wecom/verify：企业微信「接收消息服务器 URL」验签回调。
//      新应用解锁「企业可信 IP」前必须先通过此回调；未认证团队可直接用 IP，无需备案域名。
//   2. notifyRecording()：录音上传成功后异步推送文字提醒 + 公网收听链接，不阻塞设备 HTTP 响应。

const crypto = require('crypto');
const https = require('https');
const express = require('express');

const WECOM_API = 'qyapi.weixin.qq.com';
// 回调验签默认凭证：后台未配置时用于解锁「企业可信 IP」，须与企微后台「接收消息服务器 URL」处填的一致。
const DEFAULT_TOKEN = '65a11745f6e30d53c2e907aa';
const DEFAULT_AES_KEY = 'okMtwVd5Cat7FjS4ynQ54xNOKxME0hNwviwLNHlmKNY';

function httpGetJson(url) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { timeout: 8000 }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
                try { resolve(JSON.parse(body)); }
                catch (e) { reject(new Error(`响应不是 JSON: ${body.slice(0, 120)}`)); }
            });
        });
        req.on('timeout', () => req.destroy(new Error('请求超时')));
        req.on('error', reject);
    });
}

function httpPostJson(url, data) {
    return new Promise((resolve, reject) => {
        const payload = Buffer.from(JSON.stringify(data), 'utf8');
        const req = https.request(url, {
            method: 'POST',
            timeout: 8000,
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': payload.length,
            },
        }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
                try { resolve(JSON.parse(body)); }
                catch (e) { reject(new Error(`响应不是 JSON: ${body.slice(0, 120)}`)); }
            });
        });
        req.on('timeout', () => req.destroy(new Error('请求超时')));
        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}

/** 极简 XML 字段提取（企微回调 XML 结构固定，不引入额外依赖）。 */
function xmlField(xml, tag) {
    const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(String(xml || ''));
    if (!m) return '';
    return m[1]
        .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

/** 企业微信回调消息解密（AES-256-CBC，PKCS7，16 字节随机前缀 + 4 字节长度 + 消息 + corpId）。 */
function decryptEchostr(token, encodingAesKey, echostr, msgSignature, timestamp, nonce) {
    const sign = crypto.createHash('sha1')
        .update([token, timestamp, nonce, echostr].sort().join('')).digest('hex');
    if (sign !== msgSignature) throw new Error('msg_signature 校验失败');
    const aesKey = Buffer.from(String(encodingAesKey || '') + '=', 'base64');
    if (aesKey.length !== 32) throw new Error('EncodingAESKey 长度非法');
    const decipher = crypto.createDecipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16));
    decipher.setAutoPadding(false);
    let plain = Buffer.concat([
        decipher.update(Buffer.from(echostr, 'base64')),
        decipher.final(),
    ]);
    const pad = plain.length ? plain[plain.length - 1] : 0;
    if (pad >= 1 && pad <= 32) plain = plain.subarray(0, plain.length - pad);
    if (plain.length < 20) throw new Error('解密后数据过短');
    const len = plain.readUInt32BE(16);
    if (len > plain.length - 20) throw new Error('解密后消息长度非法');
    return {
        message: plain.subarray(20, 20 + len).toString('utf8'),
        corpId: plain.subarray(20 + len).toString('utf8'),
    };
}

function attachWecomPush(app, options = {}) {
    const { adminDir, requireAdmin, readJson, writeJson, jsonOk, jsonFail, log = console.log } = options;
    const configFile = require('path').join(adminDir, 'wecom_push.json');
    // 短链映射独立存文件：后台保存配置时只写白名单字段，避免把短链冲掉。
    const linkFile = require('path').join(adminDir, 'wecom_links.json');
    const MAX_LOGS = 80;
    let tokenCache = { token: '', expiresAt: 0 };
    let onMessage = null;
    const seenMessages = new Map(); // MsgId -> 到达时间，企微重试去重

    function read() {
        const raw = readJson(configFile, {});
        const cfg = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        if (!cfg.token) cfg.token = DEFAULT_TOKEN;
        if (!cfg.encodingAesKey) cfg.encodingAesKey = DEFAULT_AES_KEY;
        return cfg;
    }
    function save(cfg) {
        writeJson(configFile, cfg);
        tokenCache = { token: '', expiresAt: 0 };
    }
    function logEvent(kind, detail) {
        const cfg = read();
        const list = Array.isArray(cfg.logs) ? cfg.logs : [];
        list.unshift({ at: Date.now(), kind, ...detail });
        cfg.logs = list.slice(0, MAX_LOGS);
        writeJson(configFile, cfg);
        log(`[wecom] ${kind} ${JSON.stringify(detail)}`);
    }

    // 每台 ESP 主机一个固定的 8 位短码，用于 https://www.potatokid.cn/m/<code> 留言页。
    const LINK_ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    function readLinks() {
        const raw = readJson(linkFile, {});
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    }
    function codeForDevice(deviceId) {
        if (!deviceId) return '';
        const links = readLinks();
        for (const [code, item] of Object.entries(links)) {
            if (item && item.deviceId === deviceId) return code;
        }
        let code;
        do {
            code = Array.from(crypto.randomBytes(8))
                .map((b) => LINK_ALPHABET[b % LINK_ALPHABET.length]).join('');
        } while (links[code]);
        links[code] = { deviceId, createdAt: Date.now() };
        writeJson(linkFile, links);
        return code;
    }
    function deviceForCode(code) {
        const clean = String(code || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
        const item = clean && readLinks()[clean];
        return item && item.deviceId ? item.deviceId : '';
    }

    async function getAccessToken(force) {
        const cfg = read();
        if (!cfg.corpId || !cfg.secret) throw new Error('未配置 CorpID 或 Secret');
        if (!force && tokenCache.token && Date.now() < tokenCache.expiresAt) return tokenCache.token;
        const res = await httpGetJson(
            `https://${WECOM_API}/cgi-bin/gettoken?corpid=${encodeURIComponent(cfg.corpId)}`
            + `&corpsecret=${encodeURIComponent(cfg.secret)}`);
        if (res.errcode !== 0 || !res.access_token) {
            throw new Error(`获取 access_token 失败: ${res.errcode} ${res.errmsg || ''}`);
        }
        tokenCache = { token: res.access_token, expiresAt: Date.now() + (Number(res.expires_in) || 7200) * 1000 - 300000 };
        return tokenCache.token;
    }

    async function sendText(userId, content, label) {
        const cfg = read();
        if (!cfg.enabled) throw new Error('微信推送未启用');
        if (!userId) throw new Error('未配置接收人 UserID');
        const token = await getAccessToken(false);
        const payload = {
            touser: String(userId),
            msgtype: 'text',
            agentid: Number(cfg.agentId) || 0,
            text: { content: String(content).slice(0, 2000) },
            safe: 0,
        };
        let res = await httpPostJson(`https://${WECOM_API}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, payload);
        if (res.errcode === 40014 || res.errcode === 42001) {
            tokenCache = { token: '', expiresAt: 0 };
            const fresh = await getAccessToken(true);
            res = await httpPostJson(`https://${WECOM_API}/cgi-bin/message/send?access_token=${encodeURIComponent(fresh)}`, payload);
        }
        if (res.errcode !== 0) throw new Error(`发送消息失败: ${res.errcode} ${res.errmsg || ''}`);
        logEvent('sent', { label, userId, msgid: res.msgid || '' });
        return res;
    }

    // 企业微信「设置接收消息服务器 URL」保存时的 GET 验签（必须 1 秒内回显明文 echostr）。
    app.get('/api/wecom/verify', (req, res) => {
        const cfg = read();
        const q = req.query || {};
        try {
            const out = decryptEchostr(cfg.token, cfg.encodingAesKey,
                String(q.echostr || ''), String(q.msg_signature || ''),
                String(q.timestamp || ''), String(q.nonce || ''));
            if (cfg.corpId && out.corpId && out.corpId !== cfg.corpId) {
                throw new Error('corpId 不匹配');
            }
            logEvent('verify', { ok: true });
            return res.type('text/plain').send(out.message);
        } catch (e) {
            logEvent('verify', { ok: false, error: e.message });
            return res.status(400).type('text/plain').send('verify failed');
        }
    });

    /** 下载企微临时素材（语音 AMR 等），返回 { buffer, contentType }。 */
    function downloadMedia(mediaId) {
        return getAccessToken(false).then((token) => new Promise((resolve, reject) => {
            const url = `https://${WECOM_API}/cgi-bin/media/get?access_token=${encodeURIComponent(token)}`
                + `&media_id=${encodeURIComponent(mediaId)}`;
            const req = https.get(url, { timeout: 15000 }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    const buf = Buffer.concat(chunks);
                    const ct = String(res.headers['content-type'] || '');
                    if (/application\/json/i.test(ct)) {
                        try {
                            const j = JSON.parse(buf.toString('utf8'));
                            return reject(new Error(`下载素材失败: ${j.errcode} ${j.errmsg || ''}`));
                        } catch (_) { /* 落到下面 */ }
                    }
                    if (!buf.length) return reject(new Error('素材为空'));
                    return resolve({ buffer: buf, contentType: ct });
                });
            });
            req.on('timeout', () => req.destroy(new Error('下载素材超时')));
            req.on('error', reject);
        }));
    }

    // 成员通过微信插件回复时的回调：解密后异步交给 onMessage 转成设备留言，
    // 必须 5 秒内回空串，否则企微会重试（用 MsgId 去重）。
    app.post('/api/wecom/verify', express.text({ type: '*/*', limit: '1mb' }), (req, res) => {
        const cfg = read();
        const q = req.query || {};
        try {
            const body = String(req.body || '');
            const enc = xmlField(body, 'Encrypt');
            if (!enc) throw new Error('缺少 Encrypt 字段');
            const out = decryptEchostr(cfg.token, cfg.encodingAesKey, enc,
                String(q.msg_signature || ''), String(q.timestamp || ''), String(q.nonce || ''));
            const xml = out.message;
            const msgType = xmlField(xml, 'MsgType');
            const msgId = xmlField(xml, 'MsgId') || `${xmlField(xml, 'FromUserName')}_${xmlField(xml, 'CreateTime')}`;
            if (seenMessages.has(msgId)) {
                return res.type('text/plain').send('');
            }
            seenMessages.set(msgId, Date.now());
            if (seenMessages.size > 500) {
                for (const [k, t] of seenMessages) if (Date.now() - t > 3600000) seenMessages.delete(k);
            }
            const fromUser = xmlField(xml, 'FromUserName');
            const recipients = Array.isArray(cfg.recipients) ? cfg.recipients : [];
            const recipient = recipients.find((r) => r.userId === fromUser);
            const deviceIds = [];
            if (recipient) {
                for (const [deviceId, rid] of Object.entries(cfg.targets || {})) {
                    if (rid === recipient.id) deviceIds.push(deviceId);
                }
            }
            const text = xmlField(xml, 'Content').trim();
            const mediaId = xmlField(xml, 'MediaId');
            const format = xmlField(xml, 'Format') || 'amr';
            logEvent('incoming', { msgType, fromUser, deviceIds: deviceIds.length, text: text.slice(0, 40), hasMedia: !!mediaId });
            if (onMessage && deviceIds.length && (msgType === 'text' || msgType === 'voice')) {
                Promise.resolve().then(() => onMessage({
                    msgType, text, mediaId, format, fromUser, deviceIds,
                    recipientName: recipient ? recipient.name : '',
                })).catch((err) => {
                    logEvent('error', { label: 'incoming', fromUser, error: err.message });
                });
            }
            return res.type('text/plain').send('');
        } catch (e) {
            logEvent('verify', { ok: false, error: e.message });
            return res.status(400).type('text/plain').send('verify failed');
        }
    });

    // 后台配置：Secret 只回显脱敏值，留空保存表示不改。
    app.get('/api/admin/wecom/config', requireAdmin, (req, res) => {
        const cfg = read();
        const secret = String(cfg.secret || '');
        const base = process.env.WECOM_PUBLIC_BASE || 'https://www.potatokid.cn';
        const pageLinks = {};
        for (const id of Object.keys(cfg.targets || {})) {
            const code = codeForDevice(id);
            if (code) pageLinks[id] = `${base}/m/${code}`;
        }
        return jsonOk(res, {
            enabled: cfg.enabled === true,
            corpId: cfg.corpId || '',
            agentId: cfg.agentId || '',
            hasSecret: !!secret,
            secretMasked: secret ? `${'*'.repeat(Math.max(0, secret.length - 4))}${secret.slice(-4)}` : '',
            token: cfg.token || '',
            encodingAesKey: cfg.encodingAesKey || '',
            recipients: Array.isArray(cfg.recipients) ? cfg.recipients : [],
            targets: cfg.targets || {},
            pageLinks,
            logs: Array.isArray(cfg.logs) ? cfg.logs.slice(0, 30) : [],
        });
    });

    app.post('/api/admin/wecom/config', requireAdmin, (req, res) => {
        const body = req.body || {};
        const cfg = read();
        cfg.enabled = body.enabled === true;
        cfg.corpId = String(body.corpId || '').trim();
        cfg.agentId = String(body.agentId || '').trim();
        const secret = String(body.secret || '').trim();
        if (secret) cfg.secret = secret;
        cfg.token = String(body.token || '').trim();
        cfg.encodingAesKey = String(body.encodingAesKey || '').trim();
        const recipients = Array.isArray(body.recipients) ? body.recipients : [];
        cfg.recipients = recipients.slice(0, 50).map((r, i) => ({
            id: String(r.id || `r${i + 1}`).slice(0, 40),
            name: String(r.name || '').trim().slice(0, 40),
            userId: String(r.userId || '').trim().slice(0, 64),
        })).filter((r) => r.name && r.userId);
        const targets = body.targets && typeof body.targets === 'object' ? body.targets : {};
        cfg.targets = {};
        for (const [k, v] of Object.entries(targets)) {
            const id = String(k).replace(/[^A-Za-z0-9_-]/g, '');
            if (id) cfg.targets[id] = String(v || '').slice(0, 40);
        }
        save(cfg);
        return jsonOk(res, { saved: true, enabled: cfg.enabled }, '已保存');
    });

    app.post('/api/admin/wecom/test', requireAdmin, async (req, res) => {
        const body = req.body || {};
        const cfg = read();
        const recipientId = String(body.recipientId || '');
        const recipient = (cfg.recipients || []).find((r) => r.id === recipientId);
        if (!recipient) return jsonFail(res, '请选择已配置的接收人');
        try {
            await sendText(recipient.userId,
                `【留言提醒测试】${recipient.name}， ESP 主机微信推送已连通。`,
                'test');
            return jsonOk(res, { sent: true }, '已发送测试消息');
        } catch (e) {
            logEvent('error', { label: 'test', userId: recipient.userId, error: e.message });
            return jsonFail(res, e.message);
        }
    });

    /** 录音上传成功后调用：按设备配置的接收人推送文字提醒 + 留言页短链。绝不抛错阻塞调用方。 */
    async function notifyRecording({ deviceId, ms, url, pageUrl, name }) {
        try {
            const cfg = read();
            if (cfg.enabled !== true) return { sent: false, reason: 'disabled' };
            const recipientId = cfg.targets && cfg.targets[deviceId];
            const recipient = (cfg.recipients || []).find((r) => r.id === recipientId);
            if (!recipient) return { sent: false, reason: 'no-target' };
            const link = pageUrl || url;
            if (!link || !/^https?:\/\//i.test(link)) {
                logEvent('error', { label: 'recording', userId: recipient.userId, error: '没有公网收听链接' });
                return { sent: false, reason: 'no-public-url' };
            }
            const secs = Math.max(0, Math.round((Number(ms) || 0) / 1000));
            const who = String(name || 'ESP 主机').slice(0, 40);
            const content = `【新留言】${who} 有一条 ${secs} 秒语音留言\n收听并回复：${link}`;
            await sendText(recipient.userId, content, 'recording');
            return { sent: true };
        } catch (e) {
            logEvent('error', { label: 'recording', error: e.message });
            return { sent: false, reason: e.message };
        }
    }

    /** 该设备是否配置了接收人且推送已启用。 */
    function hasTarget(deviceId) {
        const cfg = read();
        if (cfg.enabled !== true || !deviceId) return false;
        const recipientId = cfg.targets && cfg.targets[deviceId];
        return !!(recipientId && (cfg.recipients || []).some((r) => r.id === recipientId));
    }

    return {
        notifyRecording, hasTarget, read, sendText, codeForDevice, deviceForCode, downloadMedia,
        setOnMessage(fn) { onMessage = fn; },
    };
}

module.exports = { attachWecomPush, decryptEchostr };
