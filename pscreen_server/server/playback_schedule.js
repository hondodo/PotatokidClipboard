'use strict';

// Scheduling is server-owned. Dispatch is an injected, idempotent operation keyed by run.id.
// Firmware acknowledgement, rather than HTTP delivery, confirms that the command was applied.
const crypto = require('node:crypto');
const DAY = 86400000;
const OFFSET = 8 * 3600000;
const isoDate = ms => new Date(ms + OFFSET).toISOString().slice(0, 10);
const uid = () => crypto.randomBytes(12).toString('hex');
function integer(value, min, max, label) {
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(label + '无效');
    return value;
}
function dateValue(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('日期无效');
    const ms = Date.parse(value + 'T00:00:00+08:00');
    if (!Number.isFinite(ms) || isoDate(ms) !== value) throw new Error('日期无效');
    return ms;
}
function normalizeSchedule(input) {
    if (!input || !['once', 'weekly'].includes(input.mode)) throw new Error('请选择一次或按星期重复');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.at || '')) throw new Error('时间必须为HH:MM');
    if (input.mode === 'once') { dateValue(input.date); return { mode: 'once', date: input.date, at: input.at }; }
    if (!Array.isArray(input.days) || !input.days.length) throw new Error('请选择星期');
    const days = [...new Set(input.days.map(d => integer(d, 0, 6, '星期')))].sort();
    const intervalWeeks = integer(input.intervalWeeks ?? 1, 1, 52, '周间隔');
    dateValue(input.anchorDate);
    return { mode: 'weekly', at: input.at, days, intervalWeeks, anchorDate: input.anchorDate };
}
function monday(ms) {
    const weekday = new Date(ms + OFFSET).getUTCDay();
    return ms - ((weekday + 6) % 7) * DAY;
}
function nextOccurrence(schedule, after) {
    const [h, m] = schedule.at.split(':').map(Number);
    const clock = (h * 60 + m) * 60000;
    if (schedule.mode === 'once') {
        const candidate = dateValue(schedule.date) + clock;
        return candidate > after ? candidate : null;
    }
    const anchor = monday(dateValue(schedule.anchorDate));
    const start = Math.max(dateValue(isoDate(after)), anchor);
    for (let n = 0; n <= 370; n++) {
        const day = start + n * DAY;
        const week = Math.round((monday(day) - anchor) / (7 * DAY));
        const candidate = day + clock;
        if (candidate > after && week >= 0 && week % schedule.intervalWeeks === 0
            && schedule.days.includes(new Date(day + OFFSET).getUTCDay())) return candidate;
    }
    return null;
}

function createPlaybackScheduler({ read, write, validateTarget, dispatch, now = Date.now, token = uid }) {
    const loaded = read();
    if (loaded !== null && loaded !== undefined && (!loaded || loaded.version !== 1 || !Array.isArray(loaded.tasks) || !Array.isArray(loaded.runs))) {
        throw new Error('播放定时任务存储损坏，已停止调度');
    }
    let data = loaded || { version: 1, tasks: [], runs: [] };
    let ticking = false;
    const clone = value => JSON.parse(JSON.stringify(value));
    function save(next) { write(next); data = next; }
    function find(id, deviceId) {
        const task = data.tasks.find(t => t.id === id && (!deviceId || t.deviceId === deviceId));
        if (!task) throw new Error('任务不存在或不属于本设备');
        return task;
    }
    function list(deviceId) { return clone(data.tasks.filter(t => !deviceId || t.deviceId === deviceId)); }
    function history(deviceId) { return clone(data.runs.filter(r => !deviceId || r.deviceId === deviceId)); }
    function normalize(src, existing, origin) {
        if (!src || !['play', 'stop'].includes(src.action)) throw new Error('播放任务动作无效');
        if (typeof src.deviceId !== 'string' || !src.deviceId) throw new Error('请选择设备');
        if (existing && src.deviceId !== existing.deviceId) throw new Error('任务不能更换目标设备，请新建');
        let requested = src.schedule, immediate = false;
        if (src.afterMin !== undefined) {
            // 0 = 立即执行（现在就开始，由 durationMin 决定何时自动停止），用于「播放X，N分钟后结束」这类连续任务。
            const minutes = integer(src.afterMin, 0, 525600, '相对分钟');
            immediate = minutes === 0;
            const local = new Date(now() + minutes * 60000 + OFFSET).toISOString();
            requested = { mode: 'once', date: local.slice(0, 10), at: local.slice(11, 16) };
        }
        const schedule = normalizeSchedule(requested);
        const durationMin = src.durationMin == null ? 0 : integer(src.durationMin, 0, 1440, '播放时长');
        // 立即执行任务触发前被编辑（如改时长）时没有 afterMin，需继承其立即属性；显式改回定时则拒绝。
        if (existing?.immediate && src.afterMin !== undefined && !immediate) throw new Error('立即执行任务不能改成定时任务，请新建');
        const runNow = immediate || !!existing?.immediate;
        if (src.action === 'stop' && durationMin) throw new Error('停止任务不能设置播放时长');
        if (immediate && src.action !== 'play') throw new Error('立即执行只支持播放任务');
        if (runNow && !durationMin) throw new Error('立即播放必须设置播放时长');
        if (runNow && src.enabled === false) throw new Error('立即执行任务不能停用，请直接新建定时任务');
        const command = src.action === 'play' ? validateTarget(src.deviceId, src.command, origin) : null;
        // validateTarget also validates host identity for stop-only tasks.
        if (src.action === 'stop') validateTarget(src.deviceId, null, origin);
        const nextAt = runNow ? now() : nextOccurrence(schedule, now() - 1);
        if (src.enabled !== false && nextAt === null) throw new Error('执行时间已过');
        return { id: existing?.id || token(), deviceId: src.deviceId,
            name: String(src.name || (src.action === 'play' ? '定时播放' : '定时停止')).trim().slice(0, 80),
            action: src.action, command, durationMin, schedule, ...(runNow ? { immediate: true } : {}),
            enabled: src.enabled !== false, origin, createdAt: existing?.createdAt || now(),
            updatedAt: now(), nextAt: src.enabled === false ? null : nextAt };
    }
    function create(src, origin = 'admin') {
        if (!['admin', 'voice'].includes(origin)) throw new Error('来源无效');
        if (data.tasks.length >= 300) throw new Error('定时任务数量已达上限');
        const item = normalize(src, null, origin);
        if (data.tasks.some(t => t.id === item.id)) throw new Error('任务ID冲突');
        const next = clone(data); next.tasks.push(item); save(next); return clone(item);
    }
    function cancelUnsent(next, id) {
        for (const run of next.runs) if (run.taskId === id && ['queued', 'retry', 'dispatching', 'sent'].includes(run.status)) {
            run.status = 'cancelled'; run.updatedAt = now();
        }
    }
    function update(id, patch, deviceId) {
        const old = find(id, deviceId);
        const item = normalize({ ...old, ...patch }, old, old.origin);
        const next = clone(data); next.tasks[next.tasks.findIndex(t => t.id === id)] = item;
        cancelUnsent(next, id); save(next); return clone(item);
    }
    function remove(id, deviceId) {
        find(id, deviceId); const next = clone(data);
        next.tasks = next.tasks.filter(t => t.id !== id); cancelUnsent(next, id); save(next);
    }
    // 删除单条执行记录（含它派生出的倒计时记录）。执行中的记录必须先取消，
    // 否则调度器还在等设备 ACK，删掉会让状态机失去对应关系。
    function removeRun(id) {
        const active = r => ['queued', 'retry', 'dispatching', 'sent'].includes(r.status);
        const run = data.runs.find(r => r.id === id);
        if (!run) throw new Error('执行记录不存在');
        if (active(run)) throw new Error('执行中的记录不能删除，请先取消');
        if (data.runs.some(r => r.parentRunId === id && active(r))) throw new Error('这条记录还有待执行的倒计时，请先取消');
        const next = clone(data);
        next.runs = next.runs.filter(r => r.id !== id && r.parentRunId !== id);
        save(next);
    }
    async function tick() {
        if (ticking) return;
        ticking = true;
        try {
            const time = now(), next = clone(data);
            let changed = false;
            for (const task of next.tasks) {
                if (!task.enabled || task.nextAt === null || task.nextAt > time) continue;
                const dueAt = task.nextAt;
                const id = task.id + ':' + dueAt;
                if (!next.runs.some(r => r.id === id)) {
                    next.runs.push({ id, taskId: task.id, deviceId: task.deviceId, action: task.action,
                        command: task.command, origin: task.origin, durationMin: task.durationMin,
                        dueAt, expiresAt: dueAt + (task.action === 'play' ? 120000 : 86400000),
                        status: time > dueAt + (task.action === 'play' ? 120000 : 86400000) ? 'missed' : 'queued', updatedAt: time });
                }
                if (task.immediate) {
                    // 立即执行任务只负责触发这一次（之后由 run 记录跟踪）；任务本身不再保留，避免占满任务列表。
                    next.tasks = next.tasks.filter(t => t !== task);
                } else {
                    task.nextAt = nextOccurrence(task.schedule, time);
                    if (task.schedule.mode === 'once') task.enabled = false;
                }
                changed = true;
            }
            if (changed) save(next); // Persist occurrence before attempting delivery.
            for (const original of data.runs.filter(r => r.dueAt <= now() && ['queued', 'retry', 'dispatching', 'sent'].includes(r.status))) {
                // A previous asynchronous dispatch can allow removal/update of another run.
                const current = data.runs.find(r => r.id === original.id);
                if (!current || !['queued', 'retry', 'dispatching', 'sent'].includes(current.status)) continue;
                const run = clone(current);
                if (now() > run.expiresAt) { setRun(run.id, { status: 'missed', reason: '超过执行宽限时间' }); continue; }
                if (run.status === 'sent') continue;
                setRun(run.id, { status: 'dispatching' });
                try {
                    validateTarget(run.deviceId, run.action === 'play' ? run.command : null, run.origin);
                    const result = await dispatch(run);
                    const latest = data.runs.find(r => r.id === run.id);
                    // ACK and cancellation are authoritative; never overwrite them after await.
                    if (latest?.status === 'applied' && result?.job) {
                        const next = clone(data);
                        next.runs.find(r => r.id === run.id).job = result.job;
                        const child = next.runs.find(r => r.parentRunId === run.id);
                        if (child) child.parentJob = result.job;
                        save(next);
                    } else if (latest?.status === 'dispatching') {
                        setRun(run.id, result?.retry ? { status: 'retry', reason: result.reason || '等待设备就绪' }
                            : { status: 'sent', job: result?.job || run.id, reason: '指令已下发，等待设备确认' });
                    }
                } catch (e) {
                    if (data.runs.find(r => r.id === run.id)?.status === 'dispatching') {
                        setRun(run.id, { status: 'failed', reason: String(e.message).slice(0, 200) });
                    }
                }
            }
        } finally { ticking = false; }
    }
    function setRun(id, patch) {
        const next = clone(data), run = next.runs.find(r => r.id === id);
        if (!run) throw new Error('执行记录不存在');
        Object.assign(run, patch, { updatedAt: now() });
        // Bound completed history, never discard an outstanding command.
        const active = new Set(['queued', 'retry', 'dispatching', 'sent']);
        const finished = next.runs.filter(r => !active.has(r.status)).slice(-500);
        next.runs = [...next.runs.filter(r => active.has(r.status)), ...finished];
        save(next);
    }
    function acknowledge(id, deviceId, ok, reason = '') {
        const run = data.runs.find(r => r.id === id && r.deviceId === deviceId);
        if (!run || !['dispatching', 'sent'].includes(run.status) || now() > run.expiresAt) return false;
        const next = clone(data), target = next.runs.find(r => r.id === id);
        Object.assign(target, { status: ok === true ? 'applied' : 'failed', reason, updatedAt: now() });
        if (ok === true && run.action === 'play' && run.durationMin) {
            for (const prior of next.runs) if (prior.deviceId === deviceId && prior.parentRunId &&
                ['queued', 'retry', 'dispatching', 'sent'].includes(prior.status)) prior.status = 'cancelled';
            const dueAt = now() + run.durationMin * 60000;
            next.runs.push({ id: run.id + ':stop', taskId: run.taskId, deviceId, action: 'stop',
                origin: run.origin, dueAt, expiresAt: dueAt + DAY, status: 'queued',
                parentRunId: run.id, parentJob: run.job || run.id, updatedAt: now() });
        }
        save(next); return true;
    }
    function cancelCountdown(deviceId) {
        const next = clone(data);
        for (const run of next.runs) if (run.deviceId === deviceId && run.parentRunId &&
            ['queued', 'retry', 'dispatching', 'sent'].includes(run.status)) {
            run.status = 'cancelled'; run.updatedAt = now(); run.reason = '倒计时被停止或替换';
        }
        save(next);
    }
    function voice(deviceId, command) {
        const c = command || {};
        if (c.op === 'list') return list(deviceId);
        if (c.op === 'create') {
            if (c.task?.deviceId) throw new Error('只允许控制本机');
            return create({ ...c.task, deviceId }, 'voice');
        }
        const matches = list(deviceId).filter(t => c.id ? t.id === c.id : c.name && t.name === c.name);
        if (matches.length !== 1) throw new Error(matches.length ? '有多个同名任务，请明确任务编号' : '未找到唯一任务，请先查询任务列表');
        if (c.op === 'update') {
            if (c.patch?.deviceId) throw new Error('不能更换目标设备');
            return update(matches[0].id, c.patch || {}, deviceId);
        }
        if (c.op === 'cancel') return update(matches[0].id, { enabled: false }, deviceId);
        if (c.op === 'remove') { remove(matches[0].id, deviceId); return { removed: true }; }
        throw new Error('不支持的任务操作');
    }
    return { list, history, create, update, remove, removeRun, tick, acknowledge, cancelCountdown, voice };
}
// HTTP wiring is deliberately independent of music delivery. The caller must supply
// a capability-gated dispatch implementation before starting the timer.
function attachPlaybackSchedule(app, { scheduler, requireAdmin, jsonOk, jsonFail, machineOf }) {
    const wrap = fn => (req, res) => {
        try { fn(req, res); } catch (error) { jsonFail(res, error.message); }
    };
    app.get('/api/admin/playback-schedule', requireAdmin, wrap((req, res) => {
        const deviceId = String(req.query.deviceId || '');
        jsonOk(res, { tasks: scheduler.list(deviceId), runs: scheduler.history(deviceId) });
    }));
    app.post('/api/admin/playback-schedule', requireAdmin, wrap((req, res) => {
        jsonOk(res, scheduler.create(req.body || {}, 'admin'));
    }));
    app.put('/api/admin/playback-schedule/:id', requireAdmin, wrap((req, res) => {
        jsonOk(res, scheduler.update(req.params.id, req.body || {}));
    }));
    app.delete('/api/admin/playback-schedule/runs/:id', requireAdmin, wrap((req, res) => {
        scheduler.removeRun(req.params.id); jsonOk(res, { removed: true });
    }));
    app.delete('/api/admin/playback-schedule/:id', requireAdmin, wrap((req, res) => {
        scheduler.remove(req.params.id); jsonOk(res, { removed: true });
    }));
    app.post('/api/device/esp/playback-schedule/ack', wrap((req, res) => {
        const body = req.body || {}, deviceId = String(body.deviceId || '');
        if (!machineOf(deviceId)) throw new Error('未知设备');
        if (typeof body.ok !== 'boolean') throw new Error('执行结果无效');
        jsonOk(res, { accepted: scheduler.acknowledge(String(body.runId || ''), deviceId,
            body.ok, String(body.reason || '').slice(0, 200)) });
    }));
    return scheduler;
}
module.exports = { normalizeSchedule, nextOccurrence, createPlaybackScheduler, attachPlaybackSchedule };
