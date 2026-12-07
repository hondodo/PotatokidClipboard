// 存量留言 WAV → MP3 批量重编码（oled-7.45 一次性迁移脚本）。
// 在 aliyun 生产机、服务停止或低峰期运行；会把 index.json 里的 file 从 .wav 改为 .mp3，
// 并记录 durationMs/rate/channels。备份由运维另行完成（tar esp_inbox）。
//
// 用法：node scripts/reencode_inbox_to_mp3.js [--dry]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DATAS = process.env.PK_DATAS_DIR || '/home/honghao/services/tools/datas';
const INBOX_DIR = path.join(DATAS, 'esp_inbox');
const INDEX = path.join(INBOX_DIR, 'index.json');
const TOOL_ROOT = '/opt/pk-audio-tools';
const FFMPEG = process.env.PK_ES_FFMPEG
  || (fs.existsSync(path.join(TOOL_ROOT, 'bin/ffmpeg')) ? path.join(TOOL_ROOT, 'bin/ffmpeg') : 'ffmpeg');
const LIB = path.join(TOOL_ROOT, 'lib');
const DRY = process.argv.includes('--dry');

function runFF(args) {
  const env = { ...process.env, LD_LIBRARY_PATH: [LIB, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') };
  const r = spawnSync(FFMPEG, args, { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg 失败: ${(r.stderr || '').slice(-300)}`);
  return r.stderr || '';
}

/** 从 ffmpeg 读输入文件时的 `Duration: HH:MM:SS.xx` 行取时长（loglevel info）。 */
function durationMs(file) {
  const env = { ...process.env, LD_LIBRARY_PATH: [LIB, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') };
  const r = spawnSync(FFMPEG, ['-hide_banner', '-nostdin', '-i', file, '-f', 'null', '-'], {
    env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  const out = (r.stderr || '') + (r.stdout || '');
  const m = out.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  if (m) return Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000);
  return 0;
}

function main() {
  if (!fs.existsSync(INDEX)) throw new Error(`index 不存在: ${INDEX}`);
  const map = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-inbox-mp3-'));
  let converted = 0, skipped = 0, totalBefore = 0, totalAfter = 0, failed = 0;
  try {
    for (const [dev, list] of Object.entries(map)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const file = String(item.file || '');
        if (!file.endsWith('.wav')) { skipped++; continue; }
        const src = path.join(INBOX_DIR, file);
        if (!fs.existsSync(src)) { console.warn('MISSING', dev, item.id, file); failed++; continue; }
        const dstName = file.replace(/\.wav$/i, '.mp3');
        const dst = path.join(tmp, dstName);
        totalBefore += fs.statSync(src).size;
        try {
          runFF([
            '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
            '-i', src, '-vn', '-map', '0:a:0',
            '-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '96k',
            '-f', 'mp3', dst,
          ]);
          if (!fs.existsSync(dst) || fs.statSync(dst).size < 100) throw new Error('输出为空');
          const ms = durationMs(dst) || Number(item.durationMs) || 0;
          if (!DRY) {
            fs.copyFileSync(dst, path.join(INBOX_DIR, dstName));
            item.file = dstName;
            item.rate = 44100;
            item.channels = 1;
            item.durationMs = ms;
            item.size = fs.statSync(dst).size;
          }
          totalAfter += fs.statSync(dst).size;
          converted++;
          console.log(`OK ${item.id} ${file} -> ${dstName} ${ms}ms ${totalAfter && fs.statSync(dst).size}B`);
        } catch (e) {
          console.error('FAIL', dev, item.id, e.message);
          failed++;
        }
      }
    }
    if (!DRY) {
      fs.writeFileSync(INDEX, JSON.stringify(map, null, 2));
    }
    console.log(JSON.stringify({
      mode: DRY ? 'dry' : 'apply', converted, skipped, failed,
      totalBeforeMB: +(totalBefore / 1048576).toFixed(1),
      totalAfterMB: +(totalAfter / 1048576).toFixed(1),
    }));
    if (failed) process.exit(2);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}
main();
