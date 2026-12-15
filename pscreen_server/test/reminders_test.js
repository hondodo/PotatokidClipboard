'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    createRemindersStore, normalizeReminder, shouldFire, computeNextAt, playSpec,
    clockKey, weekdayOf, dateKeyOf, validAt, validDays,
} = require('../server/reminders');

// 时钟函数内部统一 +08 换算；测试把"北京时间字符串"标成 +08:00 传进去。
const bj = (s) => new Date(s + '+08:00');

test('北京时间换算：UTC 01:30 = 北京 09:30，周日星期为 0', () => {
    assert.equal(clockKey(new Date('2026-12-15T01:30:00Z')), '09:30');
    assert.equal(dateKeyOf(new Date('2026-12-15T16:00:00Z')), '2026-12-16');
    assert.equal(weekdayOf(bj('2026-12-20T07:30:00')), 0); // 周日
});

test('HH:MM 校验拒绝非法时间', () => {
    assert.equal(validAt('07:30'), true);
    assert.equal(validAt('23:59'), true);
    assert.equal(validAt('25:00'), false);
    assert.equal(validAt('7:3'), false);
    assert.equal(validAt(''), false);
});

test('归一化：提醒响 N 次、闹钟持续秒数各有边界', () => {
    const r = normalizeReminder({ kind: 'reminder', at: '21:30', repeat: 999, gapSec: 999, days: [1, 1, 2] }, null);
    assert.equal(r.kind, 'reminder');
    assert.equal(r.repeat, 20);
    assert.equal(r.gapSec, 60);
    assert.deepEqual(r.days, [1, 2]);
    assert.equal(r.durationSec, 0);
    const a = normalizeReminder({ kind: 'alarm', at: '07:00', durationSec: 99999, repeat: 5 }, null);
    assert.equal(a.kind, 'alarm');
    assert.equal(a.durationSec, 15 * 60);
    assert.equal(a.repeat, 0);
});

test('每天重复：只有到了 HH:MM 那一分钟才触发', () => {
    const r = normalizeReminder({ kind: 'reminder', at: '07:30', days: [0, 1, 2, 3, 4, 5, 6], enabled: true }, null);
    assert.equal(shouldFire(r, bj('2026-12-15T07:30:00'), ''), true);
    assert.equal(shouldFire(r, bj('2026-12-15T07:31:00'), ''), false);
    assert.equal(shouldFire(r, bj('2026-12-15T07:29:00'), ''), false);
});

test('工作日闹钟：周末不触发', () => {
    const a = normalizeReminder({ kind: 'alarm', at: '07:00', days: [1, 2, 3, 4, 5], enabled: true }, null);
    assert.equal(shouldFire(a, bj('2026-12-16T07:00:00'), ''), true); // 周三
    assert.equal(shouldFire(a, bj('2026-12-20T07:00:00'), ''), false); // 周日
});

test('一分钟内去重：firedKey 相同不再触发', () => {
    const a = normalizeReminder({ kind: 'alarm', at: '07:00', enabled: true }, null);
    const now = bj('2026-12-16T07:00:00');
    const key = `${dateKeyOf(now)} ${clockKey(now)}`;
    assert.equal(shouldFire(a, now, key), false);
    assert.equal(shouldFire(a, now, ''), true);
});

test('停用不触发；单次日期仅当天触发', () => {
    const off = normalizeReminder({ kind: 'reminder', at: '07:30', enabled: false }, null);
    assert.equal(shouldFire(off, bj('2026-12-16T07:30:00'), ''), false);
    const once = normalizeReminder({ kind: 'alarm', at: '08:00', onceDate: '2026-12-16' }, null);
    assert.equal(shouldFire(once, bj('2026-12-16T08:00:00'), ''), true);
    assert.equal(shouldFire(once, bj('2026-12-17T08:00:00'), ''), false);
});

test('跳过本次：仅压掉当天当时那一次', () => {
    const a = normalizeReminder({ kind: 'alarm', at: '07:00', enabled: true }, null);
    const now = bj('2026-12-16T07:00:00');
    a.lastSkipAt = now.getTime();
    assert.equal(shouldFire(a, now, ''), false);
    assert.equal(shouldFire(a, bj('2026-12-17T07:00:00'), ''), true);
});

test('validDays 拒绝空数组与非法星期', () => {
    assert.equal(validDays([]), false);
    assert.equal(validDays([0, 6]), true);
    assert.equal(validDays([7]), false);
});

test('playSpec：闹钟带 alarm 标记，提醒带重复次数', () => {
    const a = normalizeReminder({ kind: 'alarm', at: '07:00', text: '起床', durationSec: 300, ringId: 'r1', gapSec: 3 }, null);
    const spec = playSpec(a);
    assert.equal(spec.flag, 'alarm');
    assert.equal(spec.durationSec, 300);
    assert.equal(spec.ringId, 'r1');
    const r = normalizeReminder({ kind: 'reminder', at: '21:30', text: '刷牙', repeat: 3 }, null);
    const rs = playSpec(r);
    assert.equal(rs.flag, 'reminder');
    assert.equal(rs.repeat, 3);
});

test('computeNextAt：停用为空，单次过期为空', () => {
    const off = normalizeReminder({ kind: 'reminder', at: '07:30', enabled: false }, null);
    assert.equal(computeNextAt(off, bj('2026-12-16T06:00:00')), '');
    const old = normalizeReminder({ kind: 'alarm', at: '07:00', onceDate: '2026-01-01' }, null);
    assert.equal(computeNextAt(old, bj('2026-12-16T06:00:00')), '');
    const daily = normalizeReminder({ kind: 'alarm', at: '07:00' }, null);
    assert.equal(computeNextAt(daily, bj('2026-12-16T06:00:00')), '07:00');
});

test('一次性提醒：真实触发后自动停用，试播不会停用，周期提醒不受影响', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-rem-test-'));
    try {
        const store = createRemindersStore({
            adminDir: dir,
            readJson: (p, fallback) => fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback,
            writeJson: (p, value) => fs.writeFileSync(p, JSON.stringify(value)),
        });
        const once = store.create({
            kind: 'reminder', name: '一次性', at: '12:34', repeatMode: 'once',
            onceDate: '2026-12-15', text: '到点啦', deviceId: 'd1', enabled: true,
        });
        store.writeResult(once.id, { ok: true, trial: true });
        assert.equal(store.find(once.id).enabled, true, '试播不应提前停用一次性提醒');
        store.writeResult(once.id, { ok: true });
        assert.equal(store.find(once.id).enabled, false, '真实触发后应自动停用');

        const daily = store.create({
            kind: 'alarm', name: '每天', at: '07:00', repeatMode: 'daily', enabled: true,
        });
        store.writeResult(daily.id, { ok: true });
        assert.equal(store.find(daily.id).enabled, true, '周期闹钟继续生效');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
