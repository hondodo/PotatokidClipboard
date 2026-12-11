// ESP 语音播放：后台音频转码 / MIDI 渲染（oled-7.45：统一输出 MP3）。
//
// 目标格式固定为 MP3：96kbps / 44100Hz / 单声道。设备端 minimp3 软解后写 I2S。
// 相比 PCM16 WAV（32k mono ≈ 64kbps，48k mono ≈ 96KB/s），MP3 省 4~8 倍流量，
// 直接解决 aliyun 按流量计费、长音乐占用大的痛点。
// - mp3/m4a/flac/ogg/wav(8bit/24bit/float/越界采样率) 等：ffmpeg 转码；
// - .mid/.midi：fluidsynth + GM SoundFont 渲染成 WAV，按峰值自动归一化后编码 MP3；
// - 已是 PCM16 WAV 也重编码成 MP3（统一格式，设备端只需一套播放链路）。
// 旧 WAV 留言/录音固件仍兼容（魔数自动识别），存量批量重编码见部署脚本。
//
// 采样率/码率固定常量，rate 参数仅为兼容旧前端保留（忽略）。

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

const OUTPUT_RATE = 44100;          // MP3 采样率：设备解出后 I2S 用此速率
const OUTPUT_CH = 1;                // 单声道：省流量，设备播放也合成单声道
const OUTPUT_BITRATE = '96k';       // 96kbps：5 分钟约 3.6MB（WAV 32k 要 18MB）
const OUTPUT_LIMIT = 100 * 1024 * 1024; // 100MB：流式播放无整段上限，防内存爆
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

/** 固件可播：MP3 魔数（ID3 或 MPEG 同步字）或合法 PCM16 WAV（旧存量兼容）。 */
function isEspPlayable(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  if (buf.toString('ascii', 0, 3) === 'ID3') return true;
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  const w = parseWav(buf);
  return !!w && w.format === 1 && w.bits === 16
    && w.channels >= 1 && w.channels <= 2 && w.rate >= 8000 && w.rate <= 48000;
}

/** 是否 MP3 字节流（设备端魔数判断的镜像）。 */
function isMp3(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4
    && (buf.toString('ascii', 0, 3) === 'ID3'
      || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0));
}

/** WAV 的时长毫秒。 */
function wavDurationMs(buf) {
  const w = parseWav(buf);
  if (!w || !w.rate) return 0;
  return Math.round(w.pcmLen * 1000 / (w.rate * w.channels * 2));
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

/** PCM16 WAV 的峰值（0~32767），用于 MIDI 渲染后自动归一化。 */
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
 * 把任意上传音频 prepare 成设备可播的 MP3（96k/44.1k/mono）。
 * @param {Buffer} input 原始上传字节
 * @param {object} opts { name, rate(兼容忽略), channels(兼容忽略), timeoutMs }
 * @returns {Promise<{buf:Buffer,rate:number,channels:number,durationMs:number,via:string,gainDb:number}>}
 */
async function prepareEspAudio(input, opts) {
  if (!Buffer.isBuffer(input) || !input.length) throw new Error('音频数据为空');
  if (input.length > OUTPUT_LIMIT) throw new Error('音频文件过大（上限 100MB）');
  const options = opts || {};
  const name = typeof options.name === 'string' ? options.name : '';
  const sourceWav = parseWav(input);
  const isMidi = input.toString('ascii', 0, 4) === 'MThd' || /\.(mid|midi)$/i.test(name);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 180000;
  const maxDurationSec = Number(options.maxDurationSec) > 0 ? Number(options.maxDurationSec) : 0;
  if (maxDurationSec && isMidi) throw new Error('音乐库暂不支持 MIDI，请先转换为音频文件');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-esp-audio-'));
  try {
    const ext = (name.match(INPUT_EXT_RE) || [, '.bin'])[1].toLowerCase();
    const inFile = path.join(tmp, `input${ext}`);
    const midFile = path.join(tmp, 'rendered.wav');
    const pcmFile = path.join(tmp, 'pcm.wav');
    const outFile = path.join(tmp, 'output.mp3');
    fs.writeFileSync(inFile, input);

    let decodeInput = inFile;
    if (isMidi) {
      const sf2 = findSoundFont();
      if (!sf2) throw new Error('MIDI 渲染需要服务端安装 FluidSynth 与 GM 音色库');
      await runCommand(FLUIDSYNTH_BIN, [
        '-n', '-i', '-q',
        '-o', `synth.sample-rate=${OUTPUT_RATE}`,
        '-F', midFile, '-r', String(OUTPUT_RATE),
        sf2, inFile,
      ], timeoutMs);
      decodeInput = midFile;
    }

    // 第一步：解码成 PCM16 WAV（统一 44.1k mono），用于算时长和 MIDI 归一化测峰值。
    const pcmArgs = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', decodeInput, '-vn', '-map', '0:a:0',
    ];
    // Decode only one extra second to detect overlong music without unbounded PCM output.
    if (maxDurationSec) pcmArgs.push('-t', String(maxDurationSec + 1));
    let gainDb = 0;
    if (isMidi) {
      const rendered = fs.readFileSync(midFile);
      const rw = parseWav(rendered);
      gainDb = gainDbForPeak(wavPeak(rendered, rw), -1);
      if (gainDb >= 0.1) pcmArgs.push('-af', `volume=${gainDb.toFixed(2)}dB`);
    }
    pcmArgs.push(
      '-ac', String(OUTPUT_CH), '-ar', String(OUTPUT_RATE),
      '-c:a', 'pcm_s16le', '-f', 'wav', pcmFile,
    );
    await runCommand(FFMPEG_BIN, pcmArgs, timeoutMs);

    if (maxDurationSec && fs.statSync(pcmFile).size > (maxDurationSec + 2) * OUTPUT_RATE * OUTPUT_CH * 2 + 65536) {
      throw new Error('音频解码结果超过音乐库限制');
    }
    const pcmBuf = fs.readFileSync(pcmFile);
    const w = parseWav(pcmBuf);
    if (!w || w.format !== 1 || w.bits !== 16 || w.rate !== OUTPUT_RATE
        || w.channels !== OUTPUT_CH || w.pcmLen <= 0) {
      throw new Error('转码中间结果不是合法的 PCM16 WAV');
    }
    const durationMs = wavDurationMs(pcmBuf);
    if (maxDurationSec && durationMs > maxDurationSec * 1000) throw new Error(`音乐时长不能超过 ${maxDurationSec / 60} 分钟`);

    // 第二步：编码成 MP3（96kbps/44.1k/mono），写 Xing 头便于播放器显示时长。
    await runCommand(FFMPEG_BIN, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', pcmFile, '-vn', '-map', '0:a:0',
      '-c:a', 'libmp3lame', '-b:a', OUTPUT_BITRATE,
      '-ac', String(OUTPUT_CH), '-ar', String(OUTPUT_RATE),
      '-f', 'mp3', outFile,
    ], timeoutMs);

    const outSize = fs.statSync(outFile).size;
    if (outSize > OUTPUT_LIMIT) throw new Error('转码后的 MP3 超过 100MB，请缩短音频或更换格式');
    const buf = fs.readFileSync(outFile);
    if (!isMp3(buf)) throw new Error('转码结果不是合法的 MP3');

    return {
      buf,
      rate: OUTPUT_RATE,
      channels: OUTPUT_CH,
      durationMs,
      via: isMidi ? 'fluidsynth' : 'ffmpeg',
      gainDb: isMidi ? Number(gainDb.toFixed(2)) : 0,
      ext: 'mp3',
    };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* 忽略清理失败 */ }
  }
}

module.exports = {
  parseWav,
  isEspPlayable,
  isMp3,
  wavPeak,
  wavDurationMs,
  gainDbForPeak,
  prepareEspAudio,
  findSoundFont,
  OUTPUT_RATE,
  OUTPUT_BITRATE,
  OUTPUT_CH,
  OUTPUT_LIMIT,
};
