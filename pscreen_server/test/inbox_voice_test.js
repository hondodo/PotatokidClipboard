'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createInboxVoice } = require('../server/inbox_voice');
// Execute the actual voice reply fallback, not the separate text-test endpoint.
function finalizeVoiceAnswer(answer, raw, cmdObj) {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const source = fs.readFileSync(require.resolve('../server/ai_reply'), 'utf8');
    const end = source.indexOf('            finishSession(deviceId, answer, ctx, ctx.sessions, lang, echo);');
    const start = source.lastIndexOf('            if (!sentences', end);
    assert.ok(start >= 0 && end > start);
    const state = { answer, raw, cmdObj, sentences: null, cfg: { cmdEnabled: true, maxChars: 500 },
        mark: {}, echo: 'execution-result', lang: 'zh-HK', questionScope: { getStore: () => null },
        cleanAnswer: s => s, parseLangMark: s => ({ text: s }), speak: s => s || '',
        commandEcho: (intent, text) => JSON.stringify({ intent, say: text }) };
    vm.runInNewContext(source.slice(start, end), state);
    return state;
}
test('voice fallback preserves real inbox result instead of speaking raw JSON', () => {
    const { service } = setup();
    for (const id of ['a', 'b']) {
        const result = service.execute(id, { op: 'status' });
        const cmd = { intent: 'inbox', inbox: { op: 'status' } };
        const state = finalizeVoiceAnswer(result.message, JSON.stringify(cmd), cmd);
        assert.equal(state.answer, result.message);
        assert.equal(state.echo, 'execution-result');
        assert.equal(state.sentences, null); // Normal pagination/TTS still follows.
    }
    const cmd = { intent: 'chat', say: '你好' };
    assert.equal(finalizeVoiceAnswer('', JSON.stringify(cmd), cmd).answer, '你好');
    assert.equal(finalizeVoiceAnswer('动作未授权，我没有执行', '{}', {}).answer, '动作未授权，我没有执行');
});
test('inbox confirmation enables followup only while enabled, audible and pending', () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const source = fs.readFileSync(require.resolve('../server/ai_reply'), 'utf8');
    const listenExpr = "!ended && inboxVoice.context(deviceId).awaitingConfirmation === true";
    const allowedExpr = source.match(/const allowed = f\.enabled([\s\S]*?);/)[0];
    const { service, advance } = setup();
    service.execute('a', { op: 'status' });
    const state = { ended: false, intent: 'inbox', cmdObj: {}, inboxVoice: service, deviceId: 'a', id: 'a',
        f: { enabled: true, strategy: 'model' }, allAudio: true,
        r: { intent: 'inbox', listenNext: true, ended: false, fallback: false } };
    const listen = () => vm.runInNewContext(listenExpr, state);
    const allowed = () => vm.runInNewContext('(() => { ' + allowedExpr + '\nreturn allowed; })()', state);
    assert.equal(listen(), true); assert.equal(allowed(), true);
    state.f.enabled = false; assert.equal(allowed(), false); state.f.enabled = true;
    state.allAudio = false; assert.equal(allowed(), false); state.allAudio = true;
    state.r.fallback = true; assert.equal(allowed(), false); state.r.fallback = false;
    state.r.ended = true; assert.equal(allowed(), false); state.r.ended = false;
    advance(60001); assert.equal(listen(), false); assert.equal(allowed(), false);
    service.execute('a', { op: 'status' }); service.execute('a', { op: 'cancel' });
    assert.equal(listen(), false); assert.equal(allowed(), false);
    state.r.intent = 'music'; state.f.strategy = 'always'; assert.equal(allowed(), false);
    state.r.intent = 'chat'; state.r.listenNext = false; assert.equal(allowed(), true);
});
test('conversation ending uses explicit intent or whole-utterance farewell only', () => {
    const source = require('node:fs').readFileSync(require.resolve('../server/ai_reply'), 'utf8');
    const expression = source.match(/result\.ended = ([\s\S]*?);/)[1].replace('farewell', source.match(/const farewell = ([\s\S]*?);/)[1]);
    const ended = (question, cmdObj) => require('node:vm').runInNewContext(expression, { question, cmdObj });
    assert.equal(ended('哦，不用了，谢谢。呃，帮我放那个广播吧。', { listenNext: true }), false);
    assert.equal(ended('停止播放，然后告诉我天气。', {}), false);
    assert.equal(ended('不用了，谢谢。', {}), true);
    assert.equal(ended('再见！', null), true);
    assert.equal(ended('我们下次聊吧', { endConversation: true }), true);
    assert.equal(ended('不用了', { endConversation: false }), false);
    assert.equal(ended('播放再见这首歌', {}), false);
});
test('missing followup fields get one classification; valid fields and inbox need none', async () => {
    const source = require('node:fs').readFileSync(require.resolve('../server/ai_reply'), 'utf8');
    const start = source.indexOf('    async function resolveFollowup(');
    const end = source.indexOf('    // 模型可能返回', start);
    let calls = 0, response = '{"listenNext":true,"endConversation":false}';
    const state = { commandsOf: () => ({ followup: { enabled: true } }),
        inboxVoice: { context: () => ({ awaitingConfirmation: true }) }, parseCommand: JSON.parse,
        llm: async () => { calls++; if (response instanceof Error) throw response; return response; } };
    const resolve = require('node:vm').runInNewContext(source.slice(start, end) + '\nresolveFollowup', state);
    const run = (cmd = {}, intent = 'chat') => resolve('我想听广播', '想听哪个台？', cmd, intent, 'a', {});
    assert.equal((await run()).listenNext, true); assert.equal(calls, 1);
    assert.equal((await run({ listenNext: true, endConversation: false })).source, 'original'); assert.equal(calls, 1);
    assert.equal((await run({}, 'inbox')).listenNext, true); assert.equal(calls, 1);
    assert.equal((await run({}, 'music')).listenNext, false); assert.equal(calls, 1);
    response = new Error('timeout'); assert.equal((await run()).blocked, true); assert.equal(calls, 2);
    response = '{}'; assert.equal((await run()).blocked, true);
    response = '{"listenNext":true,"endConversation":true}'; assert.equal((await run()).blocked, true);
    state.commandsOf = () => ({ followup: { enabled: false } });
    const before = calls; assert.equal((await run()).source, 'disabled'); assert.equal(calls, before);
});
function setup() {
    let time = 1000, seq = 0;
    const data = { a: [{ id: '1', createdAt: 1, read: false }, { id: '2', createdAt: 2, read: false }], b: [] };
    const marks = [];
    const service = createInboxVoice({ list: id => data[id], now: () => time, token: () => String(++seq),
        markRead: (id, msg) => { marks.push([id, msg]); data[id].find(r => r.id === msg).read = true; } });
    return { service, data, marks, advance: ms => { time += ms; } };
}
test('status uses device data without marking read', () => {
    const { service, marks } = setup();
    assert.equal(service.execute('a', { op: 'status' }).unread, 2);
    assert.equal(service.execute('b', { op: 'status' }).total, 0);
    assert.deepEqual(marks, []);
    assert.equal(service.context('a').awaitingConfirmation, true);
    assert.equal(service.context('b').awaitingConfirmation, false);
});
test('confirmation expires and cancel clears it', () => {
    const { service, advance } = setup();
    service.execute('a', { op: 'status' }); advance(60001);
    assert.throws(() => service.execute('a', { op: 'confirm' }), /过期/);
    service.execute('a', { op: 'status' }); service.execute('a', { op: 'cancel' });
    assert.throws(() => service.execute('a', { op: 'confirm' }));
});
test('unread snapshot excludes arrivals; successful completion alone marks read', () => {
    const { service, data, marks } = setup();
    service.execute('a', { op: 'status' });
    const first = service.execute('a', { op: 'confirm' });
    data.a.push({ id: '3', createdAt: 3, read: false });
    assert.equal(first.id, '1'); assert.deepEqual(marks, []);
    const result = service.done('a', first.job, true);
    assert.equal(result.next.id, '2'); assert.equal(result.next.count, 2);
    assert.equal(service.done('a', first.job, true).accepted, false);
    assert.equal(service.done('a', result.next.job, true).complete, true);
    assert.equal(data.a[2].read, false);
    assert.equal(service.execute('a', { op: 'previous' }).id, '1');
});
test('skip, stop, failure and stale completion never mark read', () => {
    const { service, marks } = setup();
    const first = service.execute('a', { op: 'play' });
    const second = service.execute('a', { op: 'next' });
    assert.equal(service.done('a', first.job, true).accepted, false);
    service.execute('a', { op: 'stop' });
    assert.equal(service.done('a', second.job, true).accepted, false);
    const replay = service.execute('a', { op: 'replay' });
    service.done('a', replay.job, false);
    assert.deepEqual(marks, []);
});
test('empty unread does not play historical messages; generic play uses latest', () => {
    const { service, data } = setup(); data.a.forEach(r => { r.read = true; });
    assert.equal(service.execute('a', { op: 'play', scope: 'unread' }).action, undefined);
    assert.equal(service.execute('a', { op: 'play' }).id, '2');
    assert.match(service.execute('a', { op: 'status' }).message, /2 条记录/);
});
test('missing data fails rather than reporting an empty inbox', () => {
    const { service } = setup();
    assert.throws(() => service.execute('missing', { op: 'status' }), /读不到/);
});
test('interruption preserves unread and cursor; stop acknowledgement releases pending', () => {
    const { service, marks } = setup();
    const first = service.execute('a', { op: 'play' });
    assert.equal(service.pending('a').job, first.job);
    assert.equal(service.interrupt('a', first.job), true);
    assert.equal(service.pending('a'), null);
    assert.equal(service.done('a', first.job, true).accepted, false);
    assert.equal(service.execute('a', { op: 'next' }).id, '2');
    const stop = service.execute('a', { op: 'stop' });
    assert.equal(service.pending('a').stopped, true);
    assert.equal(service.interrupt('a', stop.job), true);
    assert.equal(service.pending('a'), null);
    assert.deepEqual(marks, []);
});
test('history starts at latest and keeps previous items accessible', () => {
    const { service, data } = setup(); data.a.forEach(r => { r.read = true; });
    assert.equal(service.execute('a', { op: 'play' }).id, '2');
    assert.equal(service.execute('a', { op: 'previous' }).id, '1');
});
test('deleted next item stops batch without marking it read', () => {
    const { service, data, marks } = setup();
    const first = service.execute('a', { op: 'play' }); data.a.pop();
    assert.match(service.done('a', first.job, true).error, /不存在/);
    assert.deepEqual(marks, [['a', '1']]);
});
