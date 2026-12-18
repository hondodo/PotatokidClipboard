'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const wake = require('../server/talk_wake');

test('setWake 后 takeWake 返回该 sid 并消费', () => {
    wake.setWake('dev_a', 12345);
    const got = wake.takeWake('dev_a');
    assert.equal(got.sid, 12345);
    assert.equal(typeof got.at, 'number');
    assert.equal(wake.takeWake('dev_a'), null);
});

test('不同设备互不干扰', () => {
    wake.setWake('dev_c', 1);
    wake.setWake('dev_d', 2);
    assert.equal(wake.takeWake('dev_c').sid, 1);
    assert.equal(wake.takeWake('dev_d').sid, 2);
});

test('空 deviceId 被拒绝', () => {
    assert.equal(wake.setWake('', 5), false);
    assert.equal(wake.takeWake(''), null);
});

test('过期标记返回 null 且被清除', () => {
    wake.setWake('dev_expired', 99);
    const now = Date.now();
    const origNow = Date.now;
    Date.now = () => now + wake.WAKE_TTL_MS + 1000;
    try {
        assert.equal(wake.takeWake('dev_expired'), null);
    } finally {
        Date.now = origNow;
    }
    assert.equal(wake.takeWake('dev_expired'), null);
});
