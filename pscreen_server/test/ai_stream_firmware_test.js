'use strict';
// Static consistency checks for oled-9.1 firmware chunked playback. No hardware needed.
// Run: node pscreen_server/test/ai_stream_firmware_test.js
const fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict');
const fw = fs.readFileSync(path.join(__dirname, '../../esp_devices/firmware/potatokid_esp/potatokid_esp.ino'), 'utf8');

const has = (re, msg) => assert(re.test(fw), msg);

(async () => {
    // Version gate must be at least oled-9.1 so server sends @stream to capable firmware.
    has(/APP_VER\s*=\s*"oled-9\.[12]"/, 'firmware version below oled-9.1');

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

    console.log('PASS firmware oled-9.x static consistency: protocol, state, fetch, seamless ring continuation, uint32 sid/seq parse, version gate');
})().catch((e) => { console.error(e); process.exitCode = 1; });
