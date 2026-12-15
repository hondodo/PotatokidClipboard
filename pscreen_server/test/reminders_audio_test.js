'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSequence, silencePcm, pcmSeconds, RATE } = require('../server/reminders_audio');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rem-audio-')); }

// 假的 ffmpeg：解码分支（输出 .pcm）写 2 秒 PCM；编码分支（输出 .mp3）写占位。
function fakeRun(calls) {
    return async (args) => {
        calls.push(args);
        const out = args[args.length - 1];
        if (String(out).endsWith('.pcm')) {
            fs.writeFileSync(out, Buffer.alloc(RATE * 2 * 2)); // 2 秒 PCM
        } else {
            fs.writeFileSync(out, Buffer.alloc(4096, 7)); // mp3 占位
        }
    };
}

test('静音时长精确，秒数与字节一致', () => {
    assert.equal(silencePcm(1).length, RATE * 2);
    assert.equal(pcmSeconds(silencePcm(3)), 3);
    assert.equal(silencePcm(0).length, 0);
});

test('缺少依赖直接返回错误', async () => {
    const r = await buildSequence({ kind: 'reminder', text: 'x' }, {});
    assert.ok(r.error);
});

test('提醒：(TTS+停顿)×M，M 次越多音频越长', async () => {
    const dir = tmpDir();
    const dep = {
        outDir: dir,
        tts: async () => Buffer.alloc(2048, 3),
        runFfmpeg: fakeRun([]),
        log: () => {},
    };
    const r3 = await buildSequence({ kind: 'reminder', text: '刷牙', gapSec: 1, repeat: 3 }, dep);
    const r1 = await buildSequence({ kind: 'reminder', text: '刷牙', gapSec: 1, repeat: 1 }, dep);
    assert.ok(r3.file && r1.file);
    assert.equal(r3.kind, 'reminder');
    // 次数多的编码输入 PCM 更大 → 输出占位相同但可通过 durationMs 区分
    assert.ok(r3.durationMs > r1.durationMs, `r3=${r3.durationMs} r1=${r1.durationMs}`);
});

test('闹钟：循环到接近 durationSec，且带 alarm 标记返回', async () => {
    const dir = tmpDir();
    const dep = {
        outDir: dir,
        tts: async () => Buffer.alloc(2048, 3),
        ringResolver: () => null,
        runFfmpeg: fakeRun([]),
        log: () => {},
    };
    const r = await buildSequence({ kind: 'alarm', text: '起床', gapSec: 1, durationSec: 30 }, dep);
    assert.ok(r.file);
    assert.equal(r.kind, 'alarm');
    assert.ok(r.durationMs >= 30000 - 3000, `duration=${r.durationMs}`);
});

test('TTS 与铃声都不可用时返回错误', async () => {
    const dir = tmpDir();
    const dep = {
        outDir: dir,
        tts: async () => Buffer.alloc(0),
        ringResolver: () => null,
        runFfmpeg: fakeRun([]),
        log: () => {},
    };
    const r = await buildSequence({ kind: 'reminder', text: 'x', gapSec: 1, repeat: 2 }, dep);
    assert.ok(r.error);
});
