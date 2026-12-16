'use strict';
const crypto = require('crypto');

// Device-scoped snapshots survive AI reply UI changes. No read marks on dispatch.
function createInboxVoice({ list, markRead, now = Date.now, token = () => crypto.randomBytes(12).toString('hex') }) {
    const sessions = new Map();
    const confirmations = new Map();
    const ops = new Set(['status', 'play', 'confirm', 'cancel', 'previous', 'next', 'replay', 'stop']);
    function rows(deviceId) {
        if (!deviceId) throw new Error('缺少主机标识');
        const items = list(deviceId);
        if (!Array.isArray(items)) throw new Error('暂时读不到留言箱');
        return items.slice().sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
    }
    function validate(cmd) {
        if (!cmd || !ops.has(cmd.op)) throw new Error('不支持的留言操作');
        if (cmd.scope && !['unread', 'all'].includes(cmd.scope)) throw new Error('不支持的留言范围');
    }
    function context(deviceId) {
        const c = confirmations.get(deviceId);
        const s = sessions.get(deviceId);
        return { awaitingConfirmation: !!c && c.expires > now(), hasSession: !!s,
            playing: !!s && !s.stopped && !s.finished };
    }
    function clearConfirmation(deviceId) { confirmations.delete(deviceId); }
    function dispatch(deviceId, s) {
        const item = rows(deviceId).find(r => r.id === s.ids[s.index]);
        if (!item) throw new Error('这条留言已不存在，请重新打开留言箱');
        s.job = token(); s.stopped = false; s.finished = false;
        sessions.set(deviceId, s);
        return { ok: true, message: '正在准备播放留言', action: 'play', job: s.job, id: item.id,
            index: s.index, count: s.ids.length };
    }
    function execute(deviceId, cmd) {
        validate(cmd);
        if (!deviceId) throw new Error('缺少主机标识');
        if (cmd.op === 'status') {
            const items = rows(deviceId), unread = items.filter(r => r.read !== true).length;
            if (unread) confirmations.set(deviceId, { expires: now() + 60000 });
            else confirmations.delete(deviceId);
            return { ok: true, total: items.length, unread, message: unread
                ? `有 ${unread} 条新留言，要我播放吗？`
                : items.length ? `暂时没有新留言，留言箱一共有 ${items.length} 条记录。` : '留言箱还是空的，暂时没有留言。' };
        }
        if (cmd.op === 'confirm') {
            if (!context(deviceId).awaitingConfirmation) throw new Error('播放确认已过期或不存在，请说播放新留言');
            return execute(deviceId, { op: 'play', scope: 'unread' });
        }
        confirmations.delete(deviceId);
        if (cmd.op === 'cancel') return { ok: true, message: '好的，不播放留言。' };
        if (cmd.op === 'play') {
            const items = rows(deviceId);
            const unread = items.filter(r => r.read !== true);
            const selected = cmd.scope === 'all' ? items : unread.length ? unread : cmd.scope === 'unread' ? [] : items;
            if (!selected.length) return { ok: true, message: cmd.scope === 'unread' ? '暂时没有新留言。' : '留言箱还是空的。' };
            return dispatch(deviceId, { ids: selected.map(r => r.id), index: !cmd.scope && !unread.length ? selected.length - 1 : 0, auto: selected === unread });
        }
        const old = sessions.get(deviceId);
        if (cmd.op === 'stop') {
            if (!old || old.stopped) return { ok: true, message: '当前没有正在播放的语音留言。' };
            old.job = token(); old.stopped = true;
            return { ok: true, action: 'stop', job: old.job, message: '已提交停止留言播放。' };
        }
        if (!old) throw new Error('还没有留言播放列表，请先说播放留言');
        const index = old.index + (cmd.op === 'next' ? 1 : cmd.op === 'previous' ? -1 : 0);
        if (index < 0 || index >= old.ids.length) return { ok: true, message: index < 0 ? '已经是第一条留言。' : '已经是最后一条留言。' };
        return dispatch(deviceId, { ...old, index });
    }
    function done(deviceId, job, ok) {
        const s = sessions.get(deviceId);
        if (!s || s.job !== job || s.stopped || s.finished) return { accepted: false };
        if (ok !== true) { s.finished = true; s.stopped = true; return { accepted: true, failed: true }; }
        // Only a successful completion of the current generation can mark read.
        markRead(deviceId, s.ids[s.index]);
        s.finished = true;
        if (s.auto && s.index + 1 < s.ids.length) {
            try { return { accepted: true, next: dispatch(deviceId, { ...s, index: s.index + 1 }) }; }
            catch (e) { s.stopped = true; return { accepted: true, error: e.message }; }
        }
        s.stopped = true;
        return { accepted: true, complete: true };
    }
    function pending(deviceId) {
        const s = sessions.get(deviceId);
        if (!s || s.finished) return null;
        return { job: s.job, stopped: s.stopped, id: s.ids[s.index], index: s.index, count: s.ids.length };
    }
    function interrupt(deviceId, job) {
        const s = sessions.get(deviceId);
        if (!s || s.job !== job || s.finished) return false;
        s.stopped = true; s.finished = true;
        return true;
    }
    return { execute, done, pending, interrupt, context, clearConfirmation, validate };
}
module.exports = { createInboxVoice };
