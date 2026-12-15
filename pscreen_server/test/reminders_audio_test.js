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

test('闹钟：长单元（铃声174.8s+文案）必须严格截到 durationSec，不再多播整单元', async () => {
    const dir = tmpDir();
    const ringFile = path.join(dir, 'ring_long.mp3');
    fs.writeFileSync(ringFile, Buffer.alloc(64, 1));
    const run = async (args) => {
        const out = String(args[args.length - 1]);
        if (out.endsWith('.pcm')) {
            const src = args.join(' ');
            // 文案解码 5 秒，铃声解码 175 秒（复现线上 174.8s 铃声场景）
            const sec = src.includes('tts_') ? 5 : 175;
            fs.writeFileSync(out, Buffer.alloc(RATE * 2 * sec));
        } else {
            fs.writeFileSync(out, Buffer.alloc(4096, 7));
        }
    };
    const dep = {
        outDir: dir,
        tts: async () => Buffer.alloc(2048, 3),
        ringResolver: () => ({ file: ringFile }),
        runFfmpeg: run,
        log: () => {},
    };
    const r = await buildSequence({ kind: 'alarm', text: '闹钟响啦', gapSec: 1, durationSec: 300, ringId: 'r1' }, dep);
    assert.ok(r.file, 'alarm sequence should build');
    assert.equal(r.durationMs, 300000, `must cut exactly at 300s, got ${r.durationMs}ms`);
    // 旧实现 ceil(300/181)=2 → 361s；上方断言直接拦截。
    const r30 = await buildSequence({ kind: 'alarm', text: '闹钟响啦', gapSec: 1, durationSec: 30, ringId: 'r1' }, dep);
    assert.equal(r30.durationMs, 30000, `must cut exactly at 30s, got ${r30.durationMs}ms`);
});
