'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const pair = require('../server/talk_pair');

test('issueCode 生成 8 位纯数字码', () => {
    const code = pair.issueCode('dev-A');
    assert.match(code, /^\d{8}$/);
    assert.ok(Number(code) >= 10000000);
    pair.revokeCode('dev-A');
});

test('同一设备再按生成新码，旧码立即作废（再按作废重新生成）', () => {
    const old = pair.issueCode('dev-B');
    const fresh = pair.issueCode('dev-B');
    assert.notEqual(old, fresh);
    assert.equal(pair.consumeCode(old).reason, 'not-found');
    assert.equal(pair.consumeCode(fresh).ok, true);
    assert.equal(pair.consumeCode(fresh).reason, 'not-found'); // 输对后再用=作废
});

test('code 反查到正确 deviceId', () => {
    const code = pair.issueCode('esp32s3-xyz');
    const r = pair.consumeCode(code);
    assert.equal(r.ok, true);
    assert.equal(r.deviceId, 'esp32s3-xyz');
});

test('不同设备的码互不干扰', () => {
    const c1 = pair.issueCode('dev-C1');
    const c2 = pair.issueCode('dev-C2');
    assert.notEqual(c1, c2);
    assert.equal(pair.consumeCode(c2).deviceId, 'dev-C2');
    assert.equal(pair.consumeCode(c1).deviceId, 'dev-C1');
});

test('revokeCode 作废旧码', () => {
    const code = pair.issueCode('dev-D');
    assert.equal(pair.revokeCode('dev-D'), true);
    assert.equal(pair.consumeCode(code).reason, 'not-found');
    assert.equal(pair.revokeCode('dev-D'), false);
});

test('非 8 位输入直接拒绝', () => {
    assert.equal(pair.consumeCode('123').reason, 'not-found');
    assert.equal(pair.consumeCode('abcdefgh').reason, 'not-found');
});

test('IP 失败限流：连续错 MAX_WRONG 次后锁定', () => {
    const ip = '1.2.3.4-test';
    pair.clearWrong(ip);
    assert.equal(pair.isBlocked(ip), false);
    let blocked = false;
    for (let i = 0; i < pair.MAX_WRONG; i += 1) blocked = pair.noteWrong(ip);
    assert.equal(blocked, true);
    assert.equal(pair.isBlocked(ip), true);
    pair.clearWrong(ip);
    assert.equal(pair.isBlocked(ip), false);
});

test('cookie 签名/校验正确', () => {
    const secret = 'unit-test-secret';
    const exp = Date.now() + 30 * 24 * 3600 * 1000;
    const token = pair.signBinding(secret, 'esp32s3-abc', exp);
    assert.ok(token);
    const v = pair.verifyBinding(secret, token);
    assert.equal(v.deviceId, 'esp32s3-abc');
    assert.equal(v.exp, exp);
});

test('cookie 伪造/篡改/过期被拒', () => {
    const secret = 'unit-test-secret';
    const exp = Date.now() + 100000;
    const token = pair.signBinding(secret, 'dev-E', exp);
    assert.equal(pair.verifyBinding('other-secret', token), null);        // 密钥不对
    assert.equal(pair.verifyBinding(secret, token + 'x'), null);          // 篡改签名
    const expired = pair.signBinding(secret, 'dev-E', Date.now() - 1000);
    assert.equal(pair.verifyBinding(secret, expired), null);              // 过期
    assert.equal(pair.verifyBinding(secret, 'garbage'), null);
});

test('多设备 cookie：编码/解码全部设备', () => {
    const secret = 'unit-test-secret';
    const exp = Date.now() + 30 * 24 * 3600 * 1000;
    const token = pair.signBindings(secret, ['dev-A', 'dev-B', 'dev-C'], exp);
    const v = pair.verifyBindings(secret, token);
    assert.deepEqual(v.deviceIds, ['dev-A', 'dev-B', 'dev-C']);
    assert.equal(v.exp, exp);
});

test('多设备 cookie：去重保序', () => {
    const secret = 's';
    const exp = Date.now() + 100000;
    const token = pair.signBindings(secret, ['dev-A', 'dev-B', 'dev-A'], exp);
    assert.deepEqual(pair.verifyBindings(secret, token).deviceIds, ['dev-A', 'dev-B']);
});

test('老格式单设备 cookie 能被新 verify 解开（兼容已绑定用户）', () => {
    const secret = 'unit-test-secret';
    const exp = Date.now() + 100000;
    // 模拟老版本签出的 token：旧 signBinding 逻辑 == 新 signBindings([单设备])
    const oldToken = pair.signBinding(secret, 'esp32s3-legacy', exp);
    const v = pair.verifyBindings(secret, oldToken);
    assert.deepEqual(v.deviceIds, ['esp32s3-legacy']);
    // 新签的单设备 token，老 verifyBinding 也能解开（双向兼容）
    const newToken = pair.signBindings(secret, ['esp32s3-legacy'], exp);
    assert.equal(newToken, oldToken);
    assert.equal(pair.verifyBinding(secret, newToken).deviceId, 'esp32s3-legacy');
});

test('多设备 cookie：篡改设备列表被拒', () => {
    const secret = 's';
    const exp = Date.now() + 100000;
    const token = pair.signBindings(secret, ['dev-A', 'dev-B'], exp);
    const parts = token.split('.');
    const forged = ['dev-A,dev-C', parts[1], parts[2]].join('.'); // 塞入未授权设备
    assert.equal(pair.verifyBindings(secret, forged), null);
});
