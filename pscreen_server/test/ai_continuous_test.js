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
    assert(Math.abs(r.durationMs - (wav.length - 44) / 48) <= 1);
    assert.equal((await context.merge([s, { u: '' }])).error, 'missing-audio');
    assert((await context.merge([{ u: '../bad.mp3' }])).error);
    assert.equal((await context.merge(Array(11).fill(s))).error, 'missing-audio');
    const replyFn = source.slice(source.indexOf('    function replyFor('), source.indexOf('    function clearReply('));
    let version = 'oled-8.07';
    Object.assign(context, { readReplies: () => ({ test: { sid: 1, seq: 2, sentences: [s, s, s], continuous: r } }),
        traceDelivery: () => {}, commandMachineOf: () => ({ appVersion: version }) });
    vm.runInContext(replyFn + '\nthis.reply = replyFor;', context);
    assert(!context.reply('test').includes('@cont:'));
    version = 'oled-8.08'; assert(context.reply('test').startsWith('1|2|@cont:'));
    console.log('PASS real audio merge, silence bounds, WAV sample timeline, missing/invalid/oversize fallback, old/new protocol');
    console.log(JSON.stringify(r));
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
    for (const name of fs.readdirSync(root)) fs.unlinkSync(path.join(root, name));
    fs.rmdirSync(root);
});
