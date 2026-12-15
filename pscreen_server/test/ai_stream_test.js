'use strict';
// Standalone protocol test for oled-9.1+ chunked streaming. No TTS/network calls.
// Run: node pscreen_server/test/ai_stream_test.js
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../server/ai_reply.js'), 'utf8');
const { planReplyPages, prepareChunkedReply } = require('../server/ai_reply');

const slack = {
    commandMachineOf: () => ({ appVersion: version }),
    readReplies: () => replies,
    traceDelivery: () => {},
    clean: (s) => String(s || '').replace(/[|~^]/g, ' ').replace(/[\r\n]/g, '').slice(0, 120),
};
let version = 'oled-9.0';
let replies = {};

// Extract supportsStreamChunks + replyFor + chunk route verbatim from source.
const guards = source.slice(source.indexOf('    const STREAM_CHUNK_PAGES ='), source.indexOf('    // Provider budgets'));
const replyFn = source.slice(source.indexOf('    function streamDurationCeiling('), source.indexOf('    function clearReply('));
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
    // duration must be the ceiling (maxChunk*chunkTotal=5000*3=15000), not the
    // mid-merge totalMs=5000 — otherwise a subtitle at t>=5000 gets rejected.
    assert(raw.startsWith('9|9|@stream:15000^3^1^6^/audio/chunk0.wav^'), raw);
    const pages = raw.split('^').pop().split('~');
    assert.equal(pages.length, 5, 'first screen carries 5 pages like @page:');
    assert.equal(pages[0], '0:甲');
    assert.equal(pages[4], '3600:戊');

    // 1b. REGRESSION (sid=1666617958, card at 10/28): device grabbed reply mid-merge,
    // when totalMs=71570 (blocks 0+1) exactly equalled starts[10]=71570. Firmware
    // rejects subtitle at `at >= duration`, so page 10 froze. The ceiling must be
    // >= the full timeline end even from this mid-merge snapshot.
    const mid = streamReply();
    mid.sentences = Array.from({ length: 28 }, (_, i) => s('句' + i));
    mid.streamMeta.chunkTotal = 6;
    mid.streamMeta.chunkReady = 2;
    mid.streamMeta.chunks = [
        { u: '/audio/chunk0.wav', durationMs: 39244 },
        { u: '/audio/chunk1.wav', durationMs: 32326 },
    ];
    mid.streamMeta.totalMs = 71570; // = 39244+32326, mid-merge snapshot
    mid.streamMeta.starts = Array.from({ length: 28 }, (_, i) => i * 2500); // last=67500-ish timeline
    replies = { esp1: mid };
    const midRaw = ctx.reply('esp1');
    const midDuration = Number(midRaw.split('|')[2].split('^')[0].slice('@stream:'.length));
    assert(midDuration > 71570, `mid-merge duration ${midDuration} must exceed frozen timestamp 71570`);
    assert(midDuration >= 39244 * 6, `ceiling ${midDuration} must be maxChunk*chunkTotal`);

    // 2. Old firmware still receives legacy @page protocol, never @stream.
    version = 'oled-9.0'; replies = { esp1: streamReply() };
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

    // 4b. /pages route: chunked reply must use streamMeta.starts (full timeline),
    //     NOT continuous.starts (first block only). Regression for subtitle stuck at page 5
    //     while audio keeps playing through chunks (sid 1666617954, 2026-12-15).
    const pagesRoute = source.slice(source.indexOf("    app.get('/api/device/esp/ai-reply/pages'"),
        source.indexOf("    app.get('/api/device/esp/ai-reply/chunk'"));
    let pageFn;
    const pctx = vm.createContext(Object.assign({ app: { get: (_p, fn) => { pageFn = fn; } } }, slack));
    vm.runInContext(pagesRoute + '\nthis.pages = null;', pctx);
    // Simulate real chunked reply: continuous.starts only 5 entries, streamMeta.starts full 15.
    const full = streamReply();
    full.sentences = Array.from({ length: 15 }, (_, i) => s('句' + (i + 1)));
    full.continuous.starts = [0, 900, 1800, 2700, 3600];
    full.streamMeta.starts = Array.from({ length: 15 }, (_, i) => i * 1000);
    replies = { esp1: full };
    let pr = res(); pageFn({ query: { deviceId: 'esp1', sid: '9', seq: '9', start: '5' } }, pr);
    assert.equal(pr.code, 200, 'pages start=5 should be 200');
    assert(!pr.body.includes('undefined'), 'start=5 must use streamMeta.starts, got: ' + pr.body.slice(0, 60));
    assert(pr.body.split('|')[3].startsWith('5000:'), 'page 5 timestamp should be 5000: ' + pr.body.slice(0, 60));
    pr = res(); pageFn({ query: { deviceId: 'esp1', sid: '9', seq: '9', start: '10' } }, pr);
    assert.equal(pr.code, 200);
    assert(!pr.body.includes('undefined'), 'start=10 must use streamMeta.starts');
    assert(pr.body.split('|')[3].startsWith('10000:'), 'page 10 timestamp should be 10000:');
    // Non-chunked reply without streamMeta still uses continuous.starts (backward compat).
    replies = { esp1: { sid: 9, seq: 9, sentences: Array.from({ length: 10 }, (_, i) => s('句' + (i + 1))),
        continuous: { u: '/a.wav', starts: Array.from({ length: 10 }, (_, i) => i * 700) } } };
    pr = res(); pageFn({ query: { deviceId: 'esp1', sid: '9', seq: '9', start: '5' } }, pr);
    assert.equal(pr.code, 200);
    assert(pr.body.split('|')[3].startsWith('3500:'), 'legacy reply uses continuous.starts[5]=3500');

    // 4c. Newlines from LLM-generated subtitle text must be DELETED, not replaced by a space.
    //     "茅草都\n卷走了" -> "茅草都卷走了" (no mid-word gap on the OLED). Bug: "卷" wrapped alone.
    version = 'oled-9.1';
    const nlReply = streamReply();
    nlReply.sentences[0] = s('茅草都\n卷走了');
    replies = { esp1: nlReply };
    raw = ctx.reply('esp1');
    assert(!raw.includes('\n') && !raw.includes('\r'), 'replyFor must strip CR/LF from subtitle');
    assert(raw.includes('0:茅草都卷走了'), 'newline deleted not spaced: ' + raw.slice(0, 90));
    // /pages continuation applies the same treatment on later pages.
    const nlFull = streamReply();
    nlFull.sentences = Array.from({ length: 15 }, (_, i) => s(i === 5 ? '第\n六句' : '句' + (i + 1)));
    nlFull.continuous.starts = [0, 900, 1800, 2700, 3600];
    nlFull.streamMeta.starts = Array.from({ length: 15 }, (_, i) => i * 1000);
    replies = { esp1: nlFull };
    pr = res(); pageFn({ query: { deviceId: 'esp1', sid: '9', seq: '9', start: '5' } }, pr);
    assert.equal(pr.code, 200);
    assert(!pr.body.includes('\n'), '/pages must strip CR/LF from subtitle');
    assert(pr.body.includes('5000:第六句'), 'pages newline deleted not spaced: ' + pr.body.slice(0, 90));

    // 4c2. Incremental synthesis: next block not yet ready -> /pages must return 202 pending,
    //      never 200 with zero timestamps (firmware would burn retries on invalid at<=prev).
    const partial = streamReply();
    partial.sentences = Array.from({ length: 15 }, (_, i) => s('句' + (i + 1)));
    partial.continuous.starts = [0, 900, 1800, 2700, 3600];
    partial.streamMeta.starts = [0, 900, 1800, 2700, 3600]; // block 1 starts not filled yet
    replies = { esp1: partial };
    pr = res(); pageFn({ query: { deviceId: 'esp1', sid: '9', seq: '9', start: '5' } }, pr);
    assert.equal(pr.code, 202, 'pages for un-synthesized chunk must be 202 pending');

    // 4. Source-level check: background merge accumulates base from prior block durations.
    assert(/chunks\.reduce\(\(sum, c\) => sum \+ \(c\.durationMs \|\| 0\), 0\)/.test(source), 'chunk base offset accumulation missing');
    assert(/streamMeta\.starts\[baseIdx \+ k\]/.test(source), 'per-block page timeline write missing');
    assert(source.indexOf("    app.get('/api/device/esp/ai-reply/chunk'") > 0, 'chunk route missing');
    // 真·首块即播：分块分支必须先走 prepareChunkedReply（只合成/合并首块），后台 runRest
    // 必须在 commit/history 完成后才启动；提交前不得再出现全量 texts.map TTS。
    const streamFlow = source.slice(source.indexOf('const streamOn = intent'), source.indexOf('// Legacy per-segment fallback'));
    assert(/prepareChunkedReply\(sentences/.test(streamFlow), 'stream flow must use prepareChunkedReply');
    assert(/startBackground = \(\) =>/.test(streamFlow) && /inc\.runRest\(\)/.test(streamFlow), 'rest blocks must run in background via runRest');
    const beforeCommit = source.slice(source.indexOf('const streamOn = intent'), source.indexOf('commitReply(deviceId, Object.assign({ sid, sentences, continuous'));
    assert(!/Promise\.all\(texts\.map/.test(beforeCommit), 'must not synthesize all pages before commit');
    assert(source.indexOf('if (startBackground) startBackground();') > source.indexOf('commitReply(deviceId, Object.assign({ sid, sentences, continuous'), 'background rest must start after commit');

    // followup（/sys）在应答到达瞬间就要判定；分块应答后续页尚未合成，不能按 every(u) 拒绝。
    assert(/const allAudio = r\.streamMeta\?\.streaming \? r\.sentences\?\.length > 0 : r\.sentences\?\.every\(s => !!s\.u\)/.test(source),
        'streaming followup must not require all sentences synthesized yet');

    // 4a. Pure planning: page texts are decided before any TTS; already-synthesized pages keep audio.
    const plannedNew = planReplyPages([{ t: '第一页内容' }, { t: '第二页内容' }], 10);
    assert.equal(plannedNew.length, 2);
    assert(plannedNew.every(p => p.t && p.d && !p.u), 'pre-TTS pages stay synth-pending');
    const plannedOld = planReplyPages([{ t: '你好', d: '你好', u: '/a.mp3' }, { t: '世界', d: '世界', u: '/b.mp3' }], 10);
    assert.equal(plannedOld[0].u, '/a.mp3');
    assert.equal(plannedOld[1].u, '/b.mp3');

    // 4b. Incremental timing: first block (5 pages) synth+merge only; rest is NOT synthesized
    //     until runRest() after commit. Proves "只请求前5页TTS" ordering on real helper.
    const events = [];
    const plan12 = Array.from({ length: 12 }, (_, i) => ({ t: '页' + i, d: '页' + i }));
    const inc = await prepareChunkedReply(plan12, {
        blockSize: 5,
        synthesizeBlock: async (block, idx) => {
            events.push('synth' + idx + ':' + block.length);
            return block.map((slot) => Object.assign({}, slot, { u: '/audio/b' + idx + '.mp3' }));
        },
        merge: async (block, idx) => {
            events.push('merge' + idx);
            return { u: '/audio/chunk' + idx + '.wav', durationMs: 1000, starts: block.map((_, k) => k * 200) };
        },
        onBlock: async (i, block) => { events.push('onBlock' + i + ':' + block.length); return true; },
        isCancelled: () => false,
        onError: (e) => { throw e; },
    });
    assert.equal(inc.blockCount, 3);
    assert.deepEqual(events, ['synth0:5', 'merge0'], 'before commit only first 5 pages are synthesized/merged');
    assert.equal(inc.first.length, 5);
    assert.equal(inc.firstMerged.u, '/audio/chunk0.wav');
    await inc.runRest();
    assert.deepEqual(events, ['synth0:5', 'merge0', 'synth1:5', 'merge1', 'onBlock1:5', 'synth2:2', 'merge2', 'onBlock2:2'],
        'background synthesizes remaining blocks one by one after first commit');

    // 5. Regression: streamMeta must be persisted as a NESTED object. replyFor/chunk/background
    //    merge all read r.streamMeta.*; Object.assign(reply, streamMeta) flattens it away on disk,
    //    so @stream: was never emitted and chunkReady stayed at 1.
    assert(/streamMeta \? \{ streamMeta \} : \{\}/.test(source), 'streamMeta must be committed nested, not flattened');
    const commit = source.slice(source.indexOf('    function commitReply('), source.indexOf('    // 主流程'));
    assert(!/Object\.assign\(\{[^}]*\}, streamMeta \|\| \{\}\)/.test(commit), 'flattened streamMeta commit regressed');
    // Regression: injection sid must stay inside uint32 so device toInt/strtoul round-trips.
    assert(/Date\.now\(\) >>> 0/.test(source), 'text-ask sid must be masked to uint32');

    // Regression (critical): seq must be DECOUPLED from sid and globally monotonic.
    // Bug: seq=sid meant a test-console injection with sid=2147483651 pushed the device's
    // persisted aiLastSeq to 21e8; a later real button question (sid=16e8) was treated as
    // stale by BOTH commitReply (`sid < prevSid`) and firmware (`seq <= aiLastSeq`) -> timeout.
    const seqHelpers = source.slice(source.indexOf('    const SEQ_FLOOR ='), source.indexOf('    // 主流程'));
    assert(/SEQ_FLOOR\s*=\s*2147483652/.test(seqHelpers), 'seq floor must clear known polluted aiseq 2147483651');
    assert(!/reply\.seq\s*=\s*sid\b/.test(seqHelpers), 'seq must not be tied to sid');
    assert(!/sid < prevSid/.test(seqHelpers), 'commitReply must not drop real questions by sid magnitude');
    let store = {};
    let seqDisk = null;   // mock 独立 seq 水位文件
    const seqCtx = vm.createContext({
        readReplies: () => store,
        saveReplies: (d) => { store = d; },
        fs: { readFileSync: () => { if (seqDisk === null) throw new Error('ENOENT'); return JSON.stringify(seqDisk); } },
        writeJson: (_p, v) => { seqDisk = v; },
        seqFile: '/mock/seq_state.json',
        Date: Date, Number: Number, Math: Math, JSON: JSON,
        log: () => {}, deviceId: 'd',
    });
    vm.runInContext(seqHelpers + '\nthis.commit = commitReply;', seqCtx);
    // Scenario: injection (21e8 sid) first, then a REAL question with much smaller sid.
    seqCtx.commit('d', { sid: 2147483651, sentences: [{ u: '/a' }] });
    const seqAfterInject = store.d.seq;
    seqCtx.commit('d', { sid: 1666617942, sentences: [{ u: '/b' }] });
    const real = store.d;
    assert(real.sid === 1666617942, 'real question sid must be kept verbatim for poll matching');
    assert(real.seq > seqAfterInject, 'real question seq must be NEWER than injection seq despite smaller sid');
    assert(real.seq >= 2147483652, 'seq must clear polluted device aiseq so firmware accepts it');
    // Clearing the reply (prev=undefined) must NOT reset seq below what device already stored.
    const seqBeforeClear = real.seq;
    store = {}; // simulate operator clearing a stale test reply
    seqCtx.commit('d', { sid: 1666617943, sentences: [{ u: '/c' }] });
    assert(store.d.seq > seqBeforeClear, 'seq must not fall back after reply cleared (independent water-mark)');

    console.log('PASS chunked stream protocol, page timeline, old-firmware fallback, chunk route 404/202/410/200, nested commit + uint32 sid + decoupled monotonic seq + no-fallback watermark + incremental first-5-only TTS ordering');
})().catch((e) => { console.error(e); process.exitCode = 1; });
