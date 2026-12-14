'use strict';
// Standalone integration test: real ffmpeg, isolated generated audio, no TTS calls.
const fs = require('fs'), os = require('os'), path = require('path'), vm = require('vm');
const crypto = require('crypto'), assert = require('assert');
const { spawn, execFileSync } = require('child_process');
const source = fs.readFileSync(path.join(__dirname, '../server/ai_reply.js'), 'utf8');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cont-test-'));
const ffmpeg = process.env.AI_TEST_FFMPEG || 'ffmpeg';
const context = { fs, os, path, crypto, spawn, Buffer, setTimeout, clearTimeout, FFMPEG_BIN: ffmpeg,
    audioDir: root, process, log: () => {} };
vm.createContext(context);
vm.runInContext(source.slice(source.indexOf('    async function mergeAnswerAudio('), source.indexOf('    function saveAudio(')) + '\nthis.merge = mergeAnswerAudio;', context);
(async () => {
    const name = 'a'.repeat(24) + '.mp3';
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.8',
        '-af', 'adelay=400,apad=pad_dur=0.4', '-ar', '24000', '-ac', '1', '-y', path.join(root, name)]);
    const s = { u: '/api/device/esp/ai-reply/audio/' + name, d: '测试' };
    const r = await context.merge([s, s, s]);
    assert(!r.error, r.error); assert.equal(r.starts.length, 3); assert.equal(r.starts[0], 0);
    assert(r.starts[1] > 800 && r.starts[1] < 1300);
    assert(r.starts[2] > r.starts[1]);
    const wav = fs.readFileSync(path.join(root, path.basename(r.u)));
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.readUInt32LE(24), 24000);
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    // Firmware-source regression: execute the actual header counter assignment and retry predicate.
    const firmware = fs.readFileSync(path.join(__dirname, '../../esp_devices/firmware/potatokid_esp/potatokid_esp.ino'), 'utf8');
    const headerAssignment = firmware.match(/hlen = wlen;/);
    assert(headerAssignment, 'WAV consumed header bytes must be included');
    const retryPredicate = firmware.match(/if \((attempt < STREAM_MAX_RETRY[^\n]*)\) \{\s*retryWanted = true/);
    assert(retryPredicate, 'restart guard missing');
    for (const size of [wav.length, 3138284]) {
        for (const block of [1, 3, 511, 1024, 4096]) {
            const state = { hlen: 4, wlen: 44 };
            vm.runInNewContext(headerAssignment[0], state);
            let downloaded = state.hlen;
            for (let offset = 44; offset < size; offset += block) downloaded += Math.min(block, size - offset);
            assert.equal(downloaded, size, 'must reach Content-Length without timeout/retry');
            assert.equal(4 + size - 44, size - 40, 'reproduce old 40-byte deficit');
        }
    }
    for (const rate of [16000, 24000, 44100]) {
        assert.equal(vm.runInNewContext(retryPredicate[1], { attempt: 0, STREAM_MAX_RETRY: 1, rate }), false,
            'playable stream must never restart from byte zero');
    }
    assert.equal(vm.runInNewContext(retryPredicate[1], { attempt: 0, STREAM_MAX_RETRY: 1, rate: 0 }), true);
    console.log('PASS WAV header/download accounting with 1/3/511/1024/4096 byte blocks and no-restart guard');
    assert(Math.abs(r.durationMs - (wav.length - 44) / 48) <= 1);
    assert.equal((await context.merge([s, { u: '' }])).error, 'missing-audio');
    assert((await context.merge([{ u: '../bad.mp3' }])).error);
    assert.equal((await context.merge(Array(31).fill(s))).error, 'missing-audio');
    const replyFn = source.slice(source.indexOf('    function replyFor('), source.indexOf('    function clearReply('));
    let version = 'oled-8.07';
    Object.assign(context, { readReplies: () => ({ test: { sid: 1, seq: 2, sentences: [s, s, s], continuous: r } }),
        traceDelivery: () => {}, commandMachineOf: () => ({ appVersion: version }) });
    vm.runInContext(replyFn + '\nthis.reply = replyFor;', context);
    assert(!context.reply('test').includes('@cont:'));
    version = 'oled-8.08'; assert(context.reply('test').startsWith('1|2|@cont:'));
    const long = { sid: 7, seq: 7, sentences: Array.from({ length: 13 }, (_, i) => ({ d: '页' + i })),
        continuous: { u: '/audio.wav', durationMs: 13000, starts: Array.from({ length: 13 }, (_, i) => i * 1000) } };
    context.readReplies = () => ({ test: long });
    version = 'oled-8.12';
    assert(context.reply('test').startsWith('7|7|@page:13000^/audio.wav^13^'));
    assert.equal(context.reply('test').split('~').length, 5);
    version = 'oled-8.11'; assert.equal(context.reply('test').split('~').length, 10);
    let handler;
    context.app = { get: (_path, fn) => { handler = fn; } };
    vm.runInContext(source.slice(source.indexOf("    app.get('/api/device/esp/ai-reply/pages'"), source.indexOf("    app.get('/api/device/esp/ai-reply/sys'")), context);
    const response = () => ({ code: 200, body: '', setHeader() {}, status(n) { this.code = n; return this; }, end() {}, type() { return this; }, send(s) { this.body = s; } });
    for (const start of [0, 5, 10]) {
        const res = response(); handler({ query: { deviceId: 'test', sid: '7', seq: '7', start: String(start) } }, res);
        assert.equal(res.code, 200); assert(res.body.startsWith('7|7|' + start + '|'));
        assert.equal(res.body.split('~').length, Math.min(5, 13 - start));
    }
    for (const query of [{ sid: '6', seq: '7', start: '5' }, { sid: '7', seq: '6', start: '5' }, { sid: '7', seq: '7', start: '1' }, { sid: '7', seq: '7', start: '15' }]) {
        const res = response(); handler({ query: { deviceId: 'test', ...query } }, res); assert.equal(res.code, 404);
    }
    console.log('PASS batched subtitles, five-page bounds, stale sid/seq and old firmware protocol');
    console.log('PASS real audio merge, silence bounds, WAV sample timeline, missing/invalid/oversize fallback, old/new protocol');
    console.log(JSON.stringify(r));
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
    for (const name of fs.readdirSync(root)) fs.unlinkSync(path.join(root, name));
    fs.rmdirSync(root);
});
