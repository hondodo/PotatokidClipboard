'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tokenFor, tokenOk } = require('../server/talk_token');

const SECRET = 'test-secret-key';

test('talk token 确定性生成，同 deviceId 同密钥恒定、只含 URL 安全字符', () => {
    const a = tokenFor(SECRET, 'esp32s3-aabbcc');
    assert.equal(a, tokenFor(SECRET, 'esp32s3-aabbcc'));
    assert.equal(a.length, 16);
    assert.match(a, /^[A-Za-z0-9_-]+$/);
});

test('不同设备或不同密钥 token 不同', () => {
    assert.notEqual(tokenFor(SECRET, 'dev-a'), tokenFor(SECRET, 'dev-b'));
    assert.notEqual(tokenFor(SECRET, 'dev-a'), tokenFor('other-key', 'dev-a'));
});

test('token 校验：正确通过，篡改/空/错误设备一律拒绝', () => {
    const id = 'esp32s3-aabbcc';
    const tok = tokenFor(SECRET, id);
    assert.equal(tokenOk(SECRET, id, tok), true);
    assert.equal(tokenOk(SECRET, id, ''), false);
    assert.equal(tokenOk(SECRET, id, null), false);
    assert.equal(tokenOk(SECRET, id, tok.slice(1)), false);
    assert.equal(tokenOk(SECRET, 'another-dev', tok), false);
    assert.equal(tokenOk('wrong-key', id, tok), false);
});
