'use strict';
// Static consistency checks for oled-9.1 firmware chunked playback. No hardware needed.
// Run: node pscreen_server/test/ai_stream_firmware_test.js
const fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict');
const fw = fs.readFileSync(path.join(__dirname, '../../esp_devices/firmware/potatokid_esp/potatokid_esp.ino'), 'utf8');

const has = (re, msg) => assert(re.test(fw), msg);

(async () => {
    // Version gate must be at least oled-9.1 so server sends @stream to capable firmware.
    has(/APP_VER\s*=\s*"oled-9\.[1234]"/, 'firmware version below oled-9.1');

    // oled-9.3: @stream: field extraction must start at p2+9, NOT p2+8.
    // "@stream:" is 8 chars (p2+1..p2+8), so the duration digits begin at p2+9.
    // Using p2+8 yields ":93170" -> toInt()==0 -> `if (!duration) return` -> silent drop.
    has(/duration = raw\.substring\(p2 \+ 9, f1\)\.toInt\(\)/, '@stream duration offset wrong (must be p2+9, not p2+8)');
    has(/int f1 = raw\.indexOf\('\^', p2 \+ 9\)/, '@stream first separator search offset should align to p2+9');
    // f1..f5 must form a forward chain: each searches from the PREVIOUS index +1.
    // A typo like `int f4 = ...indexOf('^', f4+1)` self-references an uninitialized
    // variable (UB) and silently breaks parsing — must be caught here, not in a diff review.
    has(/int f2 = f1 < 0 \? -1 : raw\.indexOf\('\^', f1 \+ 1\)/, 'f2 must chain from f1');
    has(/int f3 = f2 < 0 \? -1 : raw\.indexOf\('\^', f2 \+ 1\)/, 'f3 must chain from f2');
    has(/int f4 = f3 < 0 \? -1 : raw\.indexOf\('\^', f3 \+ 1\)/, 'f4 must chain from f3 (self-reference f4 is UB)');
    has(/int f5 = f4 < 0 \? -1 : raw\.indexOf\('\^', f4 \+ 1\)/, 'f5 must chain from f4');

    // oled-9.2: heartbeat sid/seq must be parsed as uint32 via strtoul, not 32-bit signed toInt.
    // 2147483648 (INT32_MAX+1) would saturate to 2147483647 and fail dedup / sid match.
    has(/uint32_t sid = \(uint32_t\)strtoul\(raw\.substring\(0, p1\)\.c_str\(\), nullptr, 10\)/, 'reply sid not parsed with strtoul');
    has(/uint32_t seq = \(uint32_t\)strtoul\(raw\.substring\(p1 \+ 1, p2\)\.c_str\(\), nullptr, 10\)/, 'reply seq not parsed with strtoul');
    has(/strtoul\(body\.substring\(0, p1\)\.c_str\(\), nullptr, 10\) == aiSubtitleSid/, 'subtitle-page sid not parsed with strtoul');
    has(/strtoul\(body\.substring\(p1 \+ 1, p2\)\.c_str\(\), nullptr, 10\) == aiLastSeq/, 'subtitle-page seq not parsed with strtoul');

    // Protocol recognition + field extraction.
    has(/streamMode = raw\.substring\(p2 \+ 1\)\.startsWith\("@stream:"\)/, '@stream: not recognized');
    has(/bool paged = raw\.substring\(p2 \+ 1\)\.startsWith\("@page:"\) \|\| streamMode/, 'stream not folded into paged subtitle logic');
    has(/chunkTotal = raw\.substring\(f1 \+ 1, f2\)\.toInt\(\)/, 'chunkTotal not parsed');
    has(/chunkReady = raw\.substring\(f2 \+ 1, f3\)\.toInt\(\)/, 'chunkReady not parsed');
    has(/firstChunkUrl = raw\.substring\(f4 \+ 1, f5\)/, 'first chunk URL not parsed');

    // State init + abort cleanup.
    has(/aiStreamMode = streamMode;[\s\S]{0,160}aiChunkIdx = 0; aiChunkTotal = streamMode \? chunkTotal : 0;/, 'stream state not initialized on parse');
    has(/aiStreamMode = false; aiChunkIdx = 0; aiChunkTotal = 0; aiChunkFailReason = 0;/, 'stream state not cleared on abort');

    // Chunk fetch helper: correct route, 202 pending / 410 failed / 200 ready semantics.
    has(/static int aiFetchChunk\(uint8_t idx, String &urlOut\)/, 'aiFetchChunk missing');
    has(/ai-reply\/chunk\?deviceId=[\s\S]{0,120}&idx=" \+ String\(idx\)/, 'chunk route wrong');
    has(/if \(code == 202\) return 0;\s*\/\/ pending/, '202 pending handling missing');
    has(/if \(code == 410\) return 2;\s*\/\/ failed/, '410 failed handling missing');
    has(/body\.substring\(p2 \+ 1, p3\) == String\(idx\)/, 'chunk response idx not validated');

    // Seamless continuation: retry loop converted to while, next chunk appended to SAME ring,
    // attempt reset per block, and streamEof only set on last/failed block.
    has(/uint8_t attempt = 0;\s*while \(attempt <= STREAM_MAX_RETRY\)/, 'retry loop not converted to controllable while');
    has(/attempt\+\+;\s*\/\/ while 循环：手动递增/, 'retry branch does not bump attempt (would loop forever)');
    has(/if \(aiStreamMode && \(aiChunkIdx \+ 1\) < aiChunkTotal\)/, 'no next-chunk branch');
    has(/aiFetchChunk\(aiChunkIdx \+ 1, nextUrl\)/, 'next chunk not fetched');
    has(/attempt = 0;\s*\/\/ 每块独立重试预算/, 'attempt not reset per block');
    has(/continue;\s*\/\/ 下载下一块，续写同一个 ring/, 'does not continue into next block on same ring');
    // streamEof must come AFTER the continuation branch (only last block reaches it).
    const nextBranch = fw.indexOf('if (aiStreamMode && (aiChunkIdx + 1) < aiChunkTotal)');
    const eofSet = fw.indexOf('streamEof = true;             // ampI2sTask 播完缓冲后置 ampPlayDone 收尾');
    assert(nextBranch > 0 && eofSet > nextBranch, 'streamEof must be set only after continuation branch');

    // I2S/ring state machine untouched: no end/clear on block boundary.
    has(/while \(ampI2sRun && ampI2sOpen && ampStreaming && !streamAbort/, 'I2S task loop changed unexpectedly');

    // Explicit forward declaration for Arduino auto-prototype safety.
    has(/static int aiFetchChunk\(uint8_t idx, String &urlOut\);\s*\/\/ oled-9\.1/, 'aiFetchChunk forward declaration missing');

    // ------------------------------------------------------------------
    // oled-9.3 新增：把服务端真实生成的 @stream: 协议串喂进固件解析逻辑的
    // JS 复刻，逐字段断言。静态"字符串在不在"检查无法捕获 p2+8/p2+9 这类
    // 一位偏移错误——它必须靠"真协议串跑一遍解码"才能发现。
    // 固件源码片段：f1=indexOf('^',p2+9); duration=substring(p2+9,f1).toInt()
    // ------------------------------------------------------------------
    const decodeStream = (raw) => {
        const p1 = raw.indexOf('|');
        const p2 = raw.indexOf('|', p1 + 1);
        if (!raw.substring(p2 + 1).startsWith('@stream:')) return { streamMode: false };
        // 与固件 oled-9.3 完全一致的偏移
        const f1 = raw.indexOf('^', p2 + 9);
        const f2 = f1 < 0 ? -1 : raw.indexOf('^', f1 + 1);
        const f3 = f2 < 0 ? -1 : raw.indexOf('^', f2 + 1);
        const f4 = f3 < 0 ? -1 : raw.indexOf('^', f3 + 1);
        const f5 = f4 < 0 ? -1 : raw.indexOf('^', f4 + 1);
        if ([f1, f2, f3, f4, f5].some((x) => x < 0)) return { streamMode: true, fail: 'sep' };
        const toInt = (s) => { const m = /^\s*(\d+)/.exec(s); return m ? Number(m[1]) : 0; }; // 复刻 String::toInt
        return {
            streamMode: true,
            duration: toInt(raw.substring(p2 + 9, f1)),
            chunkTotal: toInt(raw.substring(f1 + 1, f2)),
            chunkReady: toInt(raw.substring(f2 + 1, f3)),
            totalPages: toInt(raw.substring(f3 + 1, f4)),
            url: raw.substring(f4 + 1, f5),
            pages: raw.substring(f5 + 1),
        };
    };
    // 与线上真实协议同构：sid|seq|@stream:totalMs^chunkTotal^chunkReady^totalPages^url^ms:text~...
    const sample = '2147483651|2147483651|@stream:93170^3^3^13^/api/device/esp/ai-reply/audio/ecab2de77bde3f65fbc60513.wav^0:第一句~9966:第二句~18732:第三句~28050:第四句~40626:第五句';
    const d = decodeStream(sample);
    assert.equal(d.streamMode, true, '@stream not recognized in simulated decode');
    assert.equal(d.duration, 93170, `duration decode wrong: ${d.duration} (p2+8 冒号偏移会得 0)`);
    assert.equal(d.chunkTotal, 3, 'chunkTotal decode wrong');
    assert.equal(d.chunkReady, 3, 'chunkReady decode wrong');
    assert.equal(d.totalPages, 13, 'totalPages decode wrong');
    assert(d.url.startsWith('/api/device/esp/ai-reply/audio/'), 'first chunk url decode wrong');
    assert(d.pages.startsWith('0:第一句'), 'subtitle pages decode wrong');
    // 反例：确认旧的 p2+8 写法确实会解析成 0（证明这个测试对回归敏感）
    const badDuration = (() => {
        const p2 = sample.indexOf('|', sample.indexOf('|') + 1);
        const f1 = sample.indexOf('^', p2 + 8);
        const m = /^\s*(\d+)/.exec(sample.substring(p2 + 8, f1));
        return m ? Number(m[1]) : 0;
    })();
    assert.equal(badDuration, 0, 'regression probe: old p2+8 offset should decode duration to 0');

    // ------------------------------------------------------------------
    // oled-9.4 新增：长按「重播」分块应答必须重建 @stream: 协议（不是老 @page:）。
    // 老实现把首块 wav 塞进 @page:、chunkTotal 归零 → 只播首块 5 句就 finished，
    // 字幕卡 5/15。修复：aiChunkTotal>0 走 @stream:，chunkReady 填 aiChunkTotal，
    // 复用 start=0 首屏 5 页（ms:text 格式对两种协议通用）；非分块回落 @page:。
    // ------------------------------------------------------------------
    has(/void aiReplay\(\)/, 'aiReplay() missing');
    has(/if \(aiChunkTotal > 0\)[\s\S]{0,120}"\|@stream:" \+ String\(aiDurationMs\)/, 'replay does not build @stream: for chunked reply');
    has(/\+ "\^" \+ String\(aiChunkTotal\) \+ "\^" \+ String\(aiChunkTotal\)/, 'replay chunkReady not set to chunkTotal (would wait forever)');
    has(/\|@page:" \+ String\(aiDurationMs\)[\s\S]{0,120}aiPagedUrl \+ "\^" \+ String\(aiPageTotal\)/, 'replay non-chunked fallback @page: missing');

    // 端到端：把重播重建的 @stream: 串喂进同一套解码器，确认能还原全篇块数/页数。
    const replaySid = '1666617954', replaySeq = '2147483662';
    const replayPages = '0:第一句~5876:第二句~14694:第三句~25078:第四句~27814:第五句';
    const replayRaw = replaySid + '|' + replaySeq + '|@stream:' + '104832' + '^' + '3'
        + '^' + '3' + '^' + '15' + '^' + '/api/device/esp/ai-reply/audio/first.wav' + '^' + replayPages;
    const rd = decodeStream(replayRaw);
    assert.equal(rd.streamMode, true, 'replayed raw not recognized as @stream:');
    assert.equal(rd.duration, 104832, 'replay duration (full length) decode wrong');
    assert.equal(rd.chunkTotal, 3, 'replay chunkTotal decode wrong (must be full 3, not 0)');
    assert.equal(rd.chunkReady, 3, 'replay chunkReady decode wrong');
    assert.equal(rd.totalPages, 15, 'replay totalPages decode wrong');
    assert.equal(rd.pages, replayPages, 'replay subtitle pages carried over wrong');

    console.log('PASS firmware oled-9.x static consistency: protocol, state, fetch, seamless ring continuation, uint32 sid/seq parse, @stream field decode (p2+9), replay @stream rebuild (9.4), version gate');
})().catch((e) => { console.error(e); process.exitCode = 1; });
