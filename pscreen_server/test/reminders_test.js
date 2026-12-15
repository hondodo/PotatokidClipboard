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

test('铃声绑定：有对应组铃声自动用第一首；明确空/空组仅TTS；无效id回落', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-rem-ring-'));
    try {
        const store = createRemindersStore({
            adminDir: dir,
            readJson: (p, fallback) => fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback,
            writeJson: (p, value) => fs.writeFileSync(p, JSON.stringify(value)),
        });
        // 后台没有铃声：只能仅 TTS
        const noRing = store.create({ kind: 'alarm', name: 'A', at: '07:00', text: '起床', deviceId: 'd1' });
        assert.equal(noRing.ringId, '', 'empty ring library must leave ringId empty');

        store.addRing('alarm', { id: 'ring_a1', name: '起床铃', url: '/api/admin/reminders/rings/alarm/ring_alarm_a1.mp3' });
        store.addRing('alarm', { id: 'ring_a2', name: '第二首', url: '/api/admin/reminders/rings/alarm/ring_alarm_a2.mp3' });
        // 语音创建不传 ringId → 自动绑定对应组第一首
        const auto = store.create({ kind: 'alarm', name: 'B', at: '07:05', text: '起床', deviceId: 'd1' });
        assert.equal(auto.ringId, 'ring_a1', 'alarm create without ringId must auto-bind first alarm ring');
        // 提醒组没有铃声 → 仍仅 TTS
        const remind = store.create({ kind: 'reminder', name: '喝水', at: '09:00', text: '喝水', deviceId: 'd1' });
        assert.equal(remind.ringId, '', 'reminder group empty must stay TTS-only');
        // 后台明确选择「不用铃声，仅 TTS」→ 显式空字符串保持为空
        const explicit = store.create({ kind: 'alarm', name: 'C', at: '07:10', text: '起床', deviceId: 'd1', ringId: '' });
        assert.equal(explicit.ringId, '', 'explicit ringId="" (backend opt-out) must stay empty');
        // 指定存在的铃声 id → 用指定
        const picked = store.create({ kind: 'alarm', name: 'D', at: '07:15', text: '起床', deviceId: 'd1', ringId: 'ring_a2' });
        assert.equal(picked.ringId, 'ring_a2');
        // 指定不存在的铃声 id → 回落对应组第一首，不静默失声
        const invalid = store.create({ kind: 'alarm', name: 'E', at: '07:20', text: '起床', deviceId: 'd1', ringId: 'no-such-ring' });
        assert.equal(invalid.ringId, 'ring_a1');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('重复创建去重：同名同时间同内容同重复配置只保留一条并标记 deduped', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-rem-dup-'));
    try {
        const store = createRemindersStore({
            adminDir: dir,
            readJson: (p, fallback) => fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback,
            writeJson: (p, value) => fs.writeFileSync(p, JSON.stringify(value)),
        });
        const a = store.create({ kind: 'alarm', name: '夜晚提醒闹钟', at: '23:15', text: '夜晚十一点十五分啦',
            repeatMode: 'once', deviceId: 'd1', enabled: true });
        assert(!a.deduped);
        const b = store.create({ kind: 'alarm', name: '夜晚提醒闹钟', at: '23:15', text: '夜晚十一点十五分啦',
            repeatMode: 'once', deviceId: 'd1', enabled: true });
        assert.equal(b.deduped, true, 'second identical create must be deduped');
        assert.equal(b.id, a.id, 'deduped create must return the existing item');
        assert.equal(store.list().filter((r) => r.name === '夜晚提醒闹钟').length, 1, 'duplicate must not be inserted');
        // 不同时间/不同重复方式不算重复
        const c = store.create({ kind: 'alarm', name: '夜晚提醒闹钟', at: '23:20', text: '夜晚十一点十五分啦',
            repeatMode: 'once', deviceId: 'd1', enabled: true });
        assert(!c.deduped);
        const d = store.create({ kind: 'alarm', name: '夜晚提醒闹钟', at: '23:15', text: '夜晚十一点十五分啦',
            days: [0, 1, 2, 3, 4, 5, 6], repeatMode: 'daily', deviceId: 'd1', enabled: true });
        assert(!d.deduped, 'different repeat config is a distinct alarm');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('update 合并原条目：未传铃声/重复周期时保留原值，不被默认值覆盖', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-rem-upd-'));
    try {
        const store = createRemindersStore({
            adminDir: dir,
            readJson: (p, fallback) => fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback,
            writeJson: (p, value) => fs.writeFileSync(p, JSON.stringify(value)),
        });
        store.addRing('alarm', { id: 'ring_u1', name: '铃声', url: '/api/admin/reminders/rings/alarm/ring_alarm_u1.mp3' });
        const a = store.create({ kind: 'alarm', name: '起床', at: '07:00', text: '起床啦',
            days: [1, 2, 3, 4, 5], deviceId: 'd1', enabled: true });
        assert.equal(a.ringId, 'ring_u1');
        const u = store.update(a.id, { op: 'update', id: a.id, at: '07:30', text: '该起床啦' });
        assert.equal(u.at, '07:30');
        assert.equal(u.ringId, 'ring_u1', 'update without ringId must keep existing ring');
        assert.deepEqual(u.days, [1, 2, 3, 4, 5], 'update without days must keep existing weekdays');
        assert.equal(u.repeatMode, 'daily', 'update must not reset repeatMode');
        assert.equal(u.text, '该起床啦');
        // 明确传空 → 后台改为不用铃声
        const u2 = store.update(a.id, { op: 'update', id: a.id, ringId: '' });
        assert.equal(u2.ringId, '', 'explicit empty ringId on update means TTS only');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('未指定日期的一次性闹钟自动落到下一次到达日（已过则明天，不再静默永不触发）', () => {
    const now = new Date();
    const atNow = clockKey(now);
    const r = normalizeReminder({ kind: 'alarm', at: atNow, repeatMode: 'once' }, null);
    assert.equal(r.onceDate, dateKeyOf(new Date(now.getTime() + 24 * 60 * 60 * 1000)),
        'once alarm created at/after its HH:MM must land on tomorrow');
    assert.equal(shouldFire(r, now, ''), false, 'expired same-minute entry must not fire silently later');
});
