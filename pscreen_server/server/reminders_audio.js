// 「提醒与闹钟」播放序列合成：把 TTS 文案 + 铃声 + 停顿拼成一段固件可播的音频。
//
// 固件播放固定 44100Hz / 单声道 / 16bit PCM 的 MP3（见 esp_audio_transcode.js）。
// 本模块统一解码各来源到 44100/mono/s16le，按规则拼接，再编码回 44.1k mono mp3。
//
// 依赖全部注入（tts / ringResolver / ffmpeg / tmpDir / log），便于单测与移植：
// - tts(text, lang) -> Promise<Buffer>  (mp3，由 ai_reply.speak 提供)
// - ringResolver(ringId) -> { file, url } | null  (铃声文件本地路径)
// - runFfmpeg(args) -> Promise<void>  (spawn ffmpeg)
//
// 序列规则（用户 2026-12-15 确认）：
// - 提醒 reminder：(TTS 提醒声 → 停顿 N 秒) × M 次
// - 闹钟 alarm：(TTS 文案 + 闹钟铃声 → 停顿 N 秒) 循环，总时长约 durationSec（默认 5 分钟）
//   闹钟「按任意键停止」由固件处理；服务端只生成足够长的一段音频，固件可按键提前打断。

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RATE = 44100;             // 与 esp_audio_transcode.OUTPUT_RATE 一致
const BYTES_PER_SAMPLE = 2;     // s16le mono
const MAX_TOTAL_SEC = 15 * 60;  // 合成总时长硬上限，防误配
const MAX_TTS_LEN = 200;

/** 生成一段静音 PCM（44100/mono/s16le，全 0）。 */
function silencePcm(sec) {
    const samples = Math.max(0, Math.round(RATE * Math.max(0, sec)));
    return Buffer.alloc(samples * BYTES_PER_SAMPLE);
}

/** 估算一段 PCM 的时长（秒）。 */
function pcmSeconds(buf) {
    return (buf ? buf.length : 0) / (RATE * BYTES_PER_SAMPLE);
}

/** 给 PCM 首尾加淡入淡出，避免拼接处爆音。ms 取 0 则不处理。 */
function fadePcm(buf, ms = 20) {
    const n = Math.min(Math.floor(buf.length / BYTES_PER_SAMPLE), Math.round(RATE * ms / 1000));
    if (n <= 0) return buf;
    for (let i = 0; i < n; i++) {
        const head = i / n;
        const tail = (n - 1 - i) / n;
        const g = Math.min(head, tail);
        const hi = buf.length - (i + 1) * BYTES_PER_SAMPLE;
        buf.writeInt16LE(Math.round(buf.readInt16LE(i * BYTES_PER_SAMPLE) * g), i * BYTES_PER_SAMPLE);
        buf.writeInt16LE(Math.round(buf.readInt16LE(hi) * g), hi);
    }
    return buf;
}

/**
 * 给 PCM 尾部加淡出（ms，默认 25ms），避免在设定时长处硬切产生爆音。
 * 只处理末尾，不影响开头。
 */
function fadeOutPcm(buf, ms = 25) {
    const n = Math.min(Math.floor(buf.length / BYTES_PER_SAMPLE), Math.round(RATE * ms / 1000));
    if (n <= 0) return buf;
    for (let i = 0; i < n; i++) {
        const off = buf.length - (i + 1) * BYTES_PER_SAMPLE;
        const g = (n - 1 - i) / n;
        buf.writeInt16LE(Math.round(buf.readInt16LE(off) * g), off);
    }
    return buf;
}

/**
 * 合成播放序列，返回 { file }（编码器写好的 mp3 落盘路径）或 { error }。
 * @param {object} spec playSpec：{ kind, text, ringId, gapSec, repeat, durationSec }
 * @param {object} dep  { tts, ringResolver, runFfmpeg, outDir, log }
 */
async function buildSequence(spec, dep) {
    const log = typeof dep.log === 'function' ? dep.log : () => {};
    const started = Date.now();
    if (!spec || !dep || typeof dep.tts !== 'function' || typeof dep.runFfmpeg !== 'function') {
        return { error: '缺少合成依赖' };
    }
    try {
        const gapSec = Math.max(0, Math.min(60, Number(spec.gapSec) || 0));
        const ttsText = String(spec.text || '').trim().slice(0, MAX_TTS_LEN);
        const chunks = [];

        // 1) TTS 文案 → mp3 → PCM
        let ttsPcm = null;
        if (ttsText) {
            const mp3 = await dep.tts(ttsText, 'zh-CN');
            if (!mp3 || mp3.length < 100) throw new Error('TTS 音频为空');
            const src = path.join(dep.outDir, 'tts_' + crypto.randomBytes(6).toString('hex') + '.mp3');
            const dst = src + '.pcm';
            fs.writeFileSync(src, mp3);
            await dep.runFfmpeg(['-v', 'error', '-y', '-i', src, '-ar', String(RATE), '-ac', '1',
                '-f', 's16le', dst]);
            ttsPcm = fs.readFileSync(dst);
            try { fs.rmSync(src, { force: true }); fs.rmSync(dst, { force: true }); } catch (_) {}
            if (!ttsPcm.length) throw new Error('TTS 解码为空');
            fadePcm(ttsPcm, 15);
        }

        // 2) 铃声 → PCM（有就拼，没有就只用 TTS）
        let ringPcm = null;
        if (dep.ringResolver && spec.ringId) {
            const ring = dep.ringResolver(spec.ringId);
            if (ring && ring.file && fs.existsSync(ring.file)) {
                const dst = path.join(dep.outDir, 'ring_' + crypto.randomBytes(6).toString('hex') + '.pcm');
                await dep.runFfmpeg(['-v', 'error', '-y', '-i', ring.file, '-ar', String(RATE), '-ac', '1',
                    '-f', 's16le', dst]);
                ringPcm = fs.readFileSync(dst);
                try { fs.rmSync(dst, { force: true }); } catch (_) {}
                if (ringPcm.length) fadePcm(ringPcm, 15);
            } else {
                log(`[reminders-audio] 铃声 ${spec.ringId} 文件缺失，跳过`);
            }
        }

        if (!ttsPcm && !ringPcm) throw new Error('TTS 与铃声都不可用，无法合成');

        const gap = silencePcm(gapSec);
        // 一个「发声单元」= TTS + 铃声（都没有静音则至少有一段）
        const unit = Buffer.concat([ttsPcm || Buffer.alloc(0), ringPcm || Buffer.alloc(0)]);

        let totalPcm;
        if (spec.kind === 'alarm') {
            // 闹钟：循环 TTS+铃声+停顿，严格截断到 durationSec（不再按整单元向上取整）。
            // 旧实现 ceil(目标/单元长度) 会多播一整个单元：铃声 174.8s + 文案时
            // 5 分钟被合成成 354.6s（线上 15:41 的 61a7b4cea41f 实测）。必须按字节
            // 截到 targetBytes，否则后台设 5 分钟实际会响近 6 分钟。
            // 全程用字节数比较（PCM16 mono：字节 = 采样 × 2），别混用采样数。
            const targetBytes = Math.max(1, Math.min(MAX_TOTAL_SEC, Number(spec.durationSec) || 300))
                * RATE * BYTES_PER_SAMPLE;
            const unitLen = unit.length + gap.length;
            if (unitLen <= 0) throw new Error('发声单元为空');
            const parts = [];
            let acc = 0;
            while (acc < targetBytes) {
                const u = unit.slice(0, Math.min(unit.length, targetBytes - acc));
                parts.push(u); acc += u.length;
                if (acc < targetBytes && gap.length) {
                    const g = gap.slice(0, Math.min(gap.length, targetBytes - acc));
                    parts.push(g); acc += g.length;
                }
            }
            totalPcm = fadeOutPcm(Buffer.concat(parts), 25);
        } else {
            // 提醒：(TTS+铃声 → 停顿) × repeat
            const times = Math.max(1, Math.min(20, Number(spec.repeat) || 3));
            const parts = [];
            for (let i = 0; i < times; i++) {
                parts.push(unit);
                if (i < times - 1 && gap.length) parts.push(gap);
            }
            totalPcm = Buffer.concat(parts);
        }

        const totalSec = pcmSeconds(totalPcm);
        if (totalSec > MAX_TOTAL_SEC) throw new Error('合成时长超限');

        // 3) 编码回 44.1k mono mp3，落盘
        const inPcm = path.join(dep.outDir, 'seq_' + crypto.randomBytes(6).toString('hex') + '.pcm');
        const outMp3 = path.join(dep.outDir, 'seq_' + crypto.randomBytes(8).toString('hex') + '.mp3');
        fs.writeFileSync(inPcm, totalPcm);
        const libArg = process.env.PK_ES_FFMPEG_LIB
            ? ['-lib', process.env.PK_ES_FFMPEG_LIB] : [];
        await dep.runFfmpeg(['-v', 'error', '-y', '-f', 's16le', '-ar', String(RATE), '-ac', '1',
            '-i', inPcm, ...libArg, '-b:a', '96k', '-ac', '1', '-ar', String(RATE), outMp3]);
        try { fs.rmSync(inPcm, { force: true }); } catch (_) {}
        const stat = fs.statSync(outMp3);
        if (stat.size < 100) throw new Error('编码结果过小');
        log(`[reminders-audio] 合成完成 kind=${spec.kind} 时长=${totalSec.toFixed(1)}s 大小=${stat.size} 用时=${Date.now() - started}ms`);
        return { file: outMp3, durationMs: Math.round(totalSec * 1000), size: stat.size, kind: spec.kind };
    } catch (e) {
        log(`[reminders-audio] 合成失败: ${e.message}`);
        return { error: e.message };
    }
}

module.exports = { buildSequence, silencePcm, pcmSeconds, fadePcm, RATE };
