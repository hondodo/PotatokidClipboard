// ESP 语音播放：后台音频转码 / MIDI 渲染。
//
// 目标格式固定为固件可播的 PCM 16bit WAV（8k~48kHz，单/双声道）。
// - mp3/m4a/flac/ogg/wav(8bit/24bit/float/越界采样率) 等：ffmpeg 转码；
// - .mid/.midi：fluidsynth + GM SoundFont 渲染成音频，再统一转 PCM WAV；
// - 已经是合法 PCM16 且采样率在范围内的 WAV：原样透传（「保持原采样率」时）。
//
// 采样率默认 32000：固件 ampParseWav()/streamTask 直接读 WAV 头并用该速率开 I2S，
// 8k~48k 都支持；16k 录音听起来发闷是音源本身，不是播放被锁在 16k。
// 通过 rate 参数可选 source / 16000 / 22050 / 32000 / 44100 / 48000。

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

// 工具二进制若在 aliyun 系统源装不上，可从同架构机器打包到 /opt/pk-audio-tools。
const TOOL_ROOT = '/opt/pk-audio-tools';
const TOOL_LIB = path.join(TOOL_ROOT, 'lib');
const FFMPEG_BIN = process.env.PK_ES_FFMPEG
  || (fs.existsSync(path.join(TOOL_ROOT, 'bin/ffmpeg')) ? path.join(TOOL_ROOT, 'bin/ffmpeg') : 'ffmpeg');
const FLUIDSYNTH_BIN = process.env.PK_ES_FLUIDSYNTH
  || (fs.existsSync(path.join(TOOL_ROOT, 'bin/fluidsynth')) ? path.join(TOOL_ROOT, 'bin/fluidsynth') : 'fluidsynth');
const MIN_RATE = 8000;
const MAX_RATE = 48000;
const DEFAULT_RATE = 32000;
const OUTPUT_LIMIT = 100 * 1024 * 1024; // 100MB：流式播放已无整段 1.5MB 限制
const ALLOWED_RATES = new Set([8000, 11025, 16000, 22050, 24000, 32000, 44100, 48000]);
const INPUT_EXT_RE = /\.(mid|midi|mp3|mp2|m4a|aac|ogg|oga|opus|flac|wav|wave|webm|wma|aiff|aif|mpga|3gp)$/i;

/** 解析 WAV 头；返回 null 表示不是可解析的 RIFF/WAVE。 */
function parseWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let pos = 12;
  let format = 0, rate = 0, bits = 0, channels = 0, pcmOffset = 0, pcmLen = 0;
  while (pos + 8 <= buf.length) {
    const tag = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (tag === 'fmt ' && pos + 24 <= buf.length) {
      format = buf.readUInt16LE(pos + 8);
      channels = buf.readUInt16LE(pos + 10);
      rate = buf.readUInt32LE(pos + 12);
      bits = buf.readUInt16LE(pos + 22);
    } else if (tag === 'data') {
      pcmOffset = pos + 8;
      pcmLen = Math.min(size, buf.length - pcmOffset);
      break;
    }
    const step = 8 + size + (size & 1);
    if (step <= 0) break;
    pos += step;
  }
  if (!rate || !channels || !pcmOffset || pcmLen <= 0) return null;
  return { format, rate, bits, channels, pcmOffset, pcmLen };
}

/** 固件可直接播放：PCM16 + 8k~48k + 1/2 声道。 */
function isEspPlayable(buf) {
  const w = parseWav(buf);
  return !!w && w.format === 1 && w.bits === 16
    && w.channels >= 1 && w.channels <= 2
    && w.rate >= MIN_RATE && w.rate <= MAX_RATE;
}

function normalizeRate(value, sourceRate) {
  if (value === undefined || value === null || value === '' || value === 'source' || value === '0') {
    return sourceRate >= MIN_RATE && sourceRate <= MAX_RATE ? sourceRate : DEFAULT_RATE;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_RATE || n > MAX_RATE) {
    throw new Error(`不支持的采样率：${value}（可选 8000~48000）`);
  }
  return n;
}

function normalizeChannels(value) {
  const n = value === undefined || value === null || value === '' ? 1 : Number(value);
  if (n !== 1 && n !== 2) throw new Error('声道数只能是 1 或 2');
  return n;
}

function runCommand(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        LD_LIBRARY_PATH: [TOOL_LIB, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'),
      },
    });
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch (_) { /* 已退出 */ }
      reject(new Error(`${cmd} 转码超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    child.stderr.on('data', (chunk) => {
      if (err.length < 8000) err += chunk.toString('utf8');
    });
    child.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`${cmd} 启动失败：${e.message}`));
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${cmd} 失败（code=${code}）：${err.trim().slice(-500) || '无错误输出'}`));
      else resolve();
    });
  });
}

/** PCM16 WAV 的峰值（0~32767）；用于渲染后自动归一化，避免 FluidSynth 默认增益 0.2 导致音量过小。 */
function wavPeak(buf, w) {
  if (!w || w.bits !== 16 || !w.pcmLen) return 0;
  let peak = 0;
  const end = w.pcmOffset + w.pcmLen;
  for (let p = w.pcmOffset; p + 1 < end; p += 2) {
    const v = buf.readInt16LE(p);
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  return peak;
}

/** 计算把峰值抬到 targetDb 所需的增益 dB；上限 30dB、下限 0dB（只放大不衰减）。 */
function gainDbForPeak(peak, targetDb) {
  if (!peak) return 0;
  const peakDb = 20 * Math.log10(peak / 32768);
  return Math.max(0, Math.min(30, targetDb - peakDb));
}

function findSoundFont() {
  if (process.env.PK_ES_SOUNDFONT && fs.existsSync(process.env.PK_ES_SOUNDFONT)) {
    return process.env.PK_ES_SOUNDFONT;
  }
  const bundled = path.join(TOOL_ROOT, 'sf2/FluidR3_GM.sf2');
  if (fs.existsSync(bundled)) return bundled;
  const dir = '/usr/share/sounds/sf2';
  try {
    const preferred = ['FluidR3_GM.sf2', 'FluidR3_GM.sf3', 'TimGM6mb.sf2'];
    for (const name of preferred) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
    const any = fs.readdirSync(dir).find((n) => /\.sf[23]$/i.test(n));
    if (any) return path.join(dir, any);
  } catch (_) { /* 目录不存在 */ }
  return '';
}

/**
 * 把任意上传音频 prepare 成固件可播的 PCM16 WAV。
 * @param {Buffer} input 原始上传字节
 * @param {object} opts { name, rate, channels, timeoutMs }
 * @returns {Promise<{buf:Buffer,rate:number,channels:number,via:string}>}
 */
async function prepareEspAudio(input, opts) {
  if (!Buffer.isBuffer(input) || !input.length) throw new Error('音频数据为空');
  if (input.length > OUTPUT_LIMIT) throw new Error('音频文件过大（上限 100MB）');
  const options = opts || {};
  const name = typeof options.name === 'string' ? options.name : '';
  const sourceWav = parseWav(input);
  const isMidi = input.toString('ascii', 0, 4) === 'MThd' || /\.(mid|midi)$/i.test(name);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 180000;
  const requestedRate = String(options.rate || 'source');
  const channels = normalizeChannels(options.channels);

  // 合法 PCM16 WAV + 保持原采样率 + 源已经是单声道（或允许双声道）→ 零转码。
  if (!isMidi && isEspPlayable(input)
      && (requestedRate === 'source' || requestedRate === '0' || requestedRate === '')
      && ((channels === 1 && sourceWav.channels === 1) || channels === 2)) {
    return {
      buf: input,
      rate: sourceWav.rate,
      channels: sourceWav.channels,
      via: 'passthrough',
    };
  }

  const outRate = requestedRate === 'source' || requestedRate === '0' || requestedRate === ''
    ? normalizeRate(requestedRate, sourceWav ? sourceWav.rate : 0)
    : normalizeRate(requestedRate, 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-esp-audio-'));
  try {
    const ext = (name.match(INPUT_EXT_RE) || [, '.bin'])[1].toLowerCase();
    const inFile = path.join(tmp, `input${ext}`);
    const midFile = path.join(tmp, 'rendered.wav');
    const outFile = path.join(tmp, 'output.wav');
    fs.writeFileSync(inFile, input);

    let decodeInput = inFile;
    if (isMidi) {
      const sf2 = findSoundFont();
      if (!sf2) throw new Error('MIDI 渲染需要服务端安装 FluidSynth 与 GM 音色库');
      await runCommand(FLUIDSYNTH_BIN, [
        '-n', '-i', '-q',
        '-o', `synth.sample-rate=${outRate}`,
        '-F', midFile, '-r', String(outRate),
        sf2, inFile,
      ], timeoutMs);
      decodeInput = midFile;
    }

    const ffmpegArgs = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', decodeInput,
      '-vn', '-map', '0:a:0',
    ];
    // FluidSynth 默认 synth.gain=0.2，渲染峰值常在 -20dB 以下；按峰值抬到 -1dBFS，
    // 比固定调增益安全（力度大的 MIDI 不会因为固定增益而削波）。
    let gainDb = 0;
    if (isMidi) {
      const rendered = fs.readFileSync(midFile);
      const rw = parseWav(rendered);
      gainDb = gainDbForPeak(wavPeak(rendered, rw), -1);
      if (gainDb >= 0.1) ffmpegArgs.push('-af', `volume=${gainDb.toFixed(2)}dB`);
    }
    ffmpegArgs.push(
      '-ac', String(channels),
      '-ar', String(outRate),
      '-c:a', 'pcm_s16le', '-f', 'wav', outFile,
    );
    await runCommand(FFMPEG_BIN, ffmpegArgs, timeoutMs);

    const outSize = fs.statSync(outFile).size;
    if (outSize > OUTPUT_LIMIT) throw new Error('转码后的 WAV 超过 100MB，请缩短音频或更换格式');
    const buf = fs.readFileSync(outFile);
    const w = parseWav(buf);
    if (!w || w.format !== 1 || w.bits !== 16 || w.rate !== outRate
        || w.channels !== channels || w.pcmLen <= 0) {
      throw new Error('转码结果不是合法的 PCM16 WAV');
    }
    return {
      buf, rate: w.rate, channels: w.channels,
      via: isMidi ? 'fluidsynth' : 'ffmpeg',
      gainDb: isMidi ? Number(gainDb.toFixed(2)) : 0,
    };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* 忽略清理失败 */ }
  }
}

module.exports = {
  parseWav,
  isEspPlayable,
  wavPeak,
  gainDbForPeak,
  prepareEspAudio,
  findSoundFont,
  DEFAULT_RATE,
  OUTPUT_LIMIT,
};
