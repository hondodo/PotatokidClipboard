'use strict';
// Standalone protocol test for oled-9.1+ chunked streaming. No TTS/network calls.
// Run: node pscreen_server/test/ai_stream_test.js
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../server/ai_reply.js'), 'utf8');

const slack = {
    commandMachineOf: () => ({ appVersion: version }),
    readReplies: () => replies,
    traceDelivery: () => {},
    clean: (s) => String(s || '').replace(/[|~^]/g, ' ').slice(0, 120),
};
let version = 'oled-9.0';
let replies = {};

// Extract supportsStreamChunks + replyFor + chunk route verbatim from source.
const guards = source.slice(source.indexOf('    const STREAM_CHUNK_PAGES ='), source.indexOf('    // Provider budgets'));
const replyFn = source.slice(source.indexOf('    function replyFor('), source.indexOf('    function clearReply('));
const chunkRoute = source.slice(source.indexOf("    app.get('/api/device/esp/ai-reply/chunk'"), source.indexOf("    app.get('/api/device/esp/ai-reply/sys'"));
let route;
const ctx = vm.createContext(Object.assign({ app: { get: (_p, fn) => { route = fn; } } }, slack));
vm.runInContext(guards + '\n' + replyFn + '\n' + chunkRoute
    + '\nthis.supports = supportsStreamChunks; this.reply = replyFor;', ctx);

const s = (d) => ({ d, t: d, u: '/audio.wav' });
const streamReply = () => ({ sid: 9, seq: 9, sentences: [s('甲'), s('乙'), s('丙'), s('丁'), s('戊'), s('己')],
    continuous: { u: '/audio/chunk0.wav', durationMs: 5000, starts: [0, 900, 1800, 2700, 3600, 4300] },
    streamMeta: { streaming: true, chunkTotal: 3, chunkReady: 1,
        chunks: [{ u: '/audio/chunk0.wav', durationMs: 5000 }],
        starts: [0, 900, 1800, 2700, 3600, 4300, 0, 800, 1600, 2400, 3200, 0, 700, 1400], totalMs: 5000 } });

(async () => {
    assert.equal(ctx.supports('x'), false, 'oled-9.0 must not use chunk protocol');
    const res = () => ({ code: 200, body: '', setHeader() {}, status(n) { this.code = n; return this; },
        end(v) { this.body = v || ''; }, type() { return this; }, send(v) { this.body = v; } });

    // 1. New firmware gets @stream protocol with first block URL and full page timeline.
    version = 'oled-9.1'; replies = { esp1: streamReply() };
    let raw = ctx.reply('esp1');
    assert(raw.startsWith('9|9|@stream:5000^3^1^6^/audio/chunk0.wav^'), raw);
    const pages = raw.split('^').pop().split('~');
    assert.equal(pages.length, 5, 'first screen carries 5 pages like @page:');
    assert.equal(pages[0], '0:甲');
    assert.equal(pages[4], '3600:戊');

    // 2. Old firmware still receives legacy @page protocol, never @stream.
    version = 'oled-9.0';
    raw = ctx.reply('esp1');
    assert(raw.startsWith('9|9|@page:5000^/audio/chunk0.wav^6^'), raw);
    assert(!raw.includes('@stream'));

    // 3. chunk route: 404 for stale sid/seq or bad idx; 202 pending; 410 failed; 200 ready.
    version = 'oled-9.1'; replies = { esp1: streamReply() };
    let r = res(); route({ query: { deviceId: 'esp1', sid: '9', seq: '9', idx: '1' } }, r);
    assert.equal(r.code, 202, 'block 1 not merged yet -> pending');
    for (const q of [{ sid: '8' }, { seq: '8' }, { idx: '0' }, { idx: '3' }, { idx: 'x' }]) {
        r = res(); route({ query: { deviceId: 'esp1', sid: '9', seq: '9', idx: '1', ...q } }, r);
        assert.equal(r.code, 404, 'stale/invalid -> 404: ' + JSON.stringify(q));
    }
    replies.esp1.streamMeta.chunks[1] = { error: 'tts failed' };
    r = res(); route({ query: { deviceId: 'esp1', sid: '9', seq: '9', idx: '1' } }, r);
    assert.equal(r.code, 410, 'failed block -> 410');
    replies.esp1.streamMeta.chunks[1] = { u: '/audio/chunk1.wav', durationMs: 4900 };
    r = res(); route({ query: { deviceId: 'esp1', sid: '9', seq: '9', idx: '1' } }, r);
    assert.equal(r.code, 200); assert.equal(r.body, '9|9|1|/audio/chunk1.wav');
    version = 'oled-8.12';
    r = res(); route({ query: { deviceId: 'esp1', sid: '9', seq: '9', idx: '1' } }, r);
    assert.equal(r.code, 404, 'old firmware must not use chunk route');

    // 4. Source-level check: background merge accumulates base from prior block durations.
    assert(/reduce\(\(s, c\) => s \+ \(c\.durationMs \|\| 0\), 0\)/.test(source), 'chunk base offset accumulation missing');
    assert(/streamMeta\.starts\[i \* STREAM_CHUNK_PAGES \+ k\]/.test(source), 'per-block page timeline write missing');
    assert(source.indexOf("    app.get('/api/device/esp/ai-reply/chunk'") > 0, 'chunk route missing');

    // 5. Regression: streamMeta must be persisted as a NESTED object. replyFor/chunk/background
    //    merge all read r.streamMeta.*; Object.assign(reply, streamMeta) flattens it away on disk,
    //    so @stream: was never emitted and chunkReady stayed at 1.
    assert(/streamMeta \? \{ streamMeta \} : \{\}/.test(source), 'streamMeta must be committed nested, not flattened');
    const commit = source.slice(source.indexOf('    function commitReply('), source.indexOf('    // 主流程'));
    assert(!/Object\.assign\(\{[^}]*\}, streamMeta \|\| \{\}\)/.test(commit), 'flattened streamMeta commit regressed');
    // Regression: injection sid must stay inside uint32 so device toInt/strtoul round-trips.
    assert(/Date\.now\(\) >>> 0/.test(source), 'text-ask sid must be masked to uint32');

    console.log('PASS chunked stream protocol, page timeline, old-firmware fallback, chunk route 404/202/410/200, nested commit + uint32 sid');
})().catch((e) => { console.error(e); process.exitCode = 1; });
