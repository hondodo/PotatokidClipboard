'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSchedule, nextOccurrence, createPlaybackScheduler } = require('../server/playback_schedule');
const at = s => Date.parse(s + '+08:00');
const once = { mode: 'once', date: '2026-12-17', at: '07:00' };
function setup() {
    let time = at('2026-12-17T06:59:00'), stored = null, seq = 0, calls = [];
    let handler = async r => { calls.push(r); return { job: 'job1' }; };
    const options = { read: () => stored, write: d => { stored = JSON.parse(JSON.stringify(d)); }, now: () => time,
        token: () => 'task' + ++seq, validateTarget: (id, c) => { if (id !== 'host') throw Error('host'); return c; },
        dispatch: r => handler(r) };
    return { service: createPlaybackScheduler(options), restart: () => createPlaybackScheduler(options), calls,
        setTime: v => { time = v; }, setHandler: h => { handler = h; } };
}
const task = (extra = {}) => ({ deviceId: 'host', action: 'play', command: { op: 'play', source: 'radio', id: 'radio' }, schedule: once, ...extra });
test('relative time, voice updates and ambiguous names remain device scoped', () => {
    const { service } = setup();
    const first = service.create(task({ name: '晨间', afterMin: 60 }));
    assert.equal(first.nextAt, at('2026-12-17T07:59:00'));
    assert.equal(service.voice('host', { op: 'update', name: '晨间', patch: { afterMin: 30 } }).nextAt, at('2026-12-17T07:29:00'));
    service.create(task({ name: '晨间' }));
    assert.throws(() => service.voice('host', { op: 'cancel', name: '晨间' }), /多个/);
    assert.equal(service.voice('host', { op: 'cancel', id: first.id }).enabled, false);
    assert.throws(() => service.voice('other', { op: 'remove', id: first.id }), /未找到/);
});
test('manual stop clears duration countdown without removing recurring task', async () => {
    const { service, setTime } = setup();
    service.create(task({ durationMin: 10 }));
    setTime(at('2026-12-17T07:00:00')); await service.tick();
    const run = service.history()[0]; service.acknowledge(run.id, 'host', true);
    service.cancelCountdown('host');
    assert.equal(service.history().find(r => r.parentRunId).status, 'cancelled');
    assert.equal(service.list().length, 1);
});
test('weekly schedule computes actual next occurrence and interval weeks in Beijing time', () => {
    const s = normalizeSchedule({ mode: 'weekly', days: [1, 3, 5], at: '07:00', intervalWeeks: 2, anchorDate: '2026-12-14' });
    assert.equal(nextOccurrence(s, at('2026-12-16T08:00:00')), at('2026-12-18T07:00:00'));
    assert.equal(nextOccurrence(s, at('2026-12-18T07:00:00')), at('2026-12-28T07:00:00'));
    assert.throws(() => normalizeSchedule({ ...once, date: '2026-02-30' }));
});
test('persists occurrence before dispatch and does not duplicate after restart', async () => {
    const f = setup(); f.service.create(task()); f.setTime(at('2026-12-17T07:00:00'));
    await f.service.tick(); await f.restart().tick();
    assert.equal(f.calls.length, 1); assert.equal(f.service.history()[0].status, 'sent');
});
test('expired playback is missed, offline retry is bounded', async () => {
    const f = setup(); f.service.create(task()); f.setTime(at('2026-12-17T07:03:00')); await f.service.tick();
    assert.equal(f.calls.length, 0); assert.equal(f.service.history()[0].status, 'missed');
    const g = setup(); g.service.create(task()); g.setHandler(async () => ({ retry: true, reason: 'offline' }));
    g.setTime(at('2026-12-17T07:00:00')); await g.service.tick(); assert.equal(g.service.history()[0].status, 'retry');
    g.setTime(at('2026-12-17T07:03:00')); await g.service.tick(); assert.equal(g.service.history()[0].status, 'missed');
});
test('duration stop begins after device acknowledgement and never fires early', async () => {
    const f = setup(); f.service.create(task({ durationMin: 30 })); f.setTime(at('2026-12-17T07:00:00')); await f.service.tick();
    const run = f.service.history()[0]; assert.equal(f.service.acknowledge(run.id, 'other', true), false);
    assert.equal(f.service.acknowledge(run.id, 'host', true), true);
    assert.equal(f.service.acknowledge(run.id, 'host', true), false);
    await f.service.tick(); assert.equal(f.calls.length, 1);
    f.setTime(at('2026-12-17T07:30:00')); await f.service.tick(); assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].parentJob, 'job1');
});
test('sent commands expire and reject late acknowledgements after restart', async () => {
    const f = setup(); f.service.create(task()); f.setTime(at('2026-12-17T07:00:00'));
    await f.service.tick(); const id = f.service.history()[0].id;
    f.setTime(at('2026-12-17T07:03:00')); const restarted = f.restart();
    assert.equal(restarted.acknowledge(id, 'host', true), false);
    await restarted.tick(); assert.equal(restarted.history()[0].status, 'missed');
    assert.equal(f.calls.length, 1);
});
test('synchronous ACK during dispatch is retained with duration job fencing', async () => {
    const f = setup(); f.service.create(task({ durationMin: 10 }));
    f.setHandler(async run => {
        assert.equal(f.service.acknowledge(run.id, 'host', true), true);
        return { job: 'actual-job' };
    });
    f.setTime(at('2026-12-17T07:00:00')); await f.service.tick();
    const rows = f.service.history();
    assert.equal(rows.find(r => r.action === 'play').status, 'applied');
    assert.equal(rows.find(r => r.action === 'stop').parentJob, 'actual-job');
});
test('removal during asynchronous dispatch cannot resurrect a cancelled command', async () => {
    const f = setup(); const t = f.service.create(task());
    f.setHandler(async () => { f.service.remove(t.id, 'host'); return { job: 'old-job' }; });
    f.setTime(at('2026-12-17T07:00:00')); await f.service.tick();
    assert.equal(f.service.history()[0].status, 'cancelled');
    assert.equal(f.service.acknowledge(f.service.history()[0].id, 'host', true), false);
});
test('cancelled sibling is not dispatched from stale tick snapshot', async () => {
    const f = setup(); f.service.create(task()); const sibling = f.service.create(task()); let count = 0;
    f.setHandler(async () => { count++; f.service.remove(sibling.id, 'host'); return { job: 'one' }; });
    f.setTime(at('2026-12-17T07:00:00')); await f.service.tick(); assert.equal(count, 1);
});
test('future weekly anchor remains schedulable beyond one year', () => {
    const schedule = normalizeSchedule({ mode: 'weekly', days: [1], at: '07:00', intervalWeeks: 52, anchorDate: '2030-12-16' });
    assert.equal(nextOccurrence(schedule, at('2026-12-16T08:00:00')), at('2030-12-16T07:00:00'));
});
test('ownership, disabled tasks and corrupted storage fail closed', async () => {
    const f = setup(); const t = f.service.create(task({ enabled: false }));
    assert.throws(() => f.service.update(t.id, {}, 'other'));
    f.setTime(at('2026-12-17T07:00:00')); await f.service.tick(); assert.equal(f.calls.length, 0);
    assert.throws(() => createPlaybackScheduler({ read: () => ({}), write() {} }));
});
test('afterMin:0 runs immediately and auto-stops after durationMin (连续任务)', async () => {
    const f = setup();
    const created = f.service.create({ deviceId: 'host', action: 'play', command: { op: 'play', source: 'radio', id: 'radio' },
        afterMin: 0, durationMin: 1, name: '立即播放一分钟' });
    assert.equal(created.immediate, true);
    assert.equal(created.nextAt, at('2026-12-17T06:59:00'));
    assert.equal(created.schedule.at, '06:59');
    await f.service.tick();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].action, 'play');
    assert.equal(f.calls[0].dueAt, at('2026-12-17T06:59:00'));
    // 立即执行任务触发后不留在任务列表里，避免占满 300 条上限
    assert.equal(f.service.list().length, 0);
    const run = f.service.history()[0];
    assert.equal(run.status, 'sent');
    assert.equal(f.service.acknowledge(run.id, 'host', true), true);
    await f.service.tick();
    f.setTime(at('2026-12-17T06:59:59')); await f.service.tick();
    assert.equal(f.calls.length, 1, '未到时长不得提前停止');
    f.setTime(at('2026-12-17T07:00:00')); await f.service.tick();
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].action, 'stop');
    assert.equal(f.calls[1].parentRunId, run.id);
    assert.equal(f.service.history().find(r => r.parentRunId).status, 'sent');
});
test('afterMin:0 rejects stop tasks and play tasks without durationMin', () => {
    const f = setup();
    const base = { deviceId: 'host', action: 'play', command: { op: 'play', source: 'radio', id: 'radio' }, afterMin: 0 };
    assert.throws(() => f.service.create({ ...base, durationMin: 0 }), /播放时长/);
    assert.throws(() => f.service.create(base), /播放时长/);
    assert.throws(() => f.service.create({ ...base, action: 'stop', command: null }), /立即执行只支持播放任务/);
    assert.throws(() => f.service.create({ ...base, durationMin: 1, action: 'stop', command: null }), /停止任务不能设置播放时长/);
    assert.throws(() => f.service.create({ ...base, durationMin: 1.5 }), /播放时长无效/);
    assert.throws(() => f.service.voice('host', { op: 'create', task: { ...base, durationMin: 1, deviceId: 'host', schedule: once } }), /只允许控制本机/);
    assert.equal(f.service.list().length, 0);
    const immediate = f.service.create({ ...base, durationMin: 1, name: '立即' });
    assert.throws(() => f.service.update(immediate.id, { enabled: false }, 'host'), /立即执行任务不能停用/);
    assert.throws(() => f.service.update(immediate.id, { afterMin: 5 }, 'host'), /立即执行任务不能改成定时任务/);
    const edited = f.service.update(immediate.id, { durationMin: 3 }, 'host');
    assert.equal(edited.durationMin, 3);
    assert.equal(edited.immediate, true);
    assert.equal(edited.nextAt, at('2026-12-17T06:59:00'));
});
