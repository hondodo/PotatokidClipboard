// 临时验证：从 ai_reply.js 提取 httpsPost/sttSenseVoice/stt，桩掉 Azure，
// 用真实备份机 8765 接口验证三路分派与 both 对照字段。
const fs = require('fs');
const https = require('https');
const http = require('http');
const vm = require('vm');

const srcPath = process.argv[3] || '/tmp/ai_reply_test.js';
const src = fs.readFileSync(srcPath, 'utf8');
function extract(re, label) {
  const m = src.match(re);
  if (!m) throw new Error('extract failed: ' + label);
  return m[0];
}
const httpsPostSrc = extract(/^function httpsPost\(url, headers, body, timeoutMs\) \{[\s\S]*?^\}/m, 'httpsPost');
const svSrc = extract(/^    async function sttSenseVoice\(wav, cfg\) \{[\s\S]*?^    \}/m, 'sttSenseVoice');
const sttSrc = extract(/^    async function stt\(wav, cfg\) \{[\s\S]*?^    \}/m, 'stt');

const wav = fs.readFileSync(process.argv[2] || '/tmp/yue_sample.wav');
const cfg = {
  sttEngine: 'both',
  sensevoiceUrl: 'http://100.83.142.107:8765/transcribe',
};

const logs = [];
const sandbox = {
  https, http, URL, Buffer, Promise, JSON, String, Number, Error, Object, setTimeout, clearTimeout,
  console,
  log: (s) => logs.push(s),
  STT_TIMEOUT_MS: 30000,
  SENSEVOICE_TIMEOUT_MS: 15000,
  // Azure 桩：固定返回一个假结果，便于确认 both 把对照字段挂上
  sttAzure: async () => ({ text: 'AZURE-桩-你好', lang: 'zh-CN', engine: 'sdk' }),
};
vm.createContext(sandbox);
vm.runInContext(
  httpsPostSrc + '\n' + svSrc + '\n' + sttSrc
  + '\nthis.__stt = stt; this.__sv = sttSenseVoice;',
  sandbox,
);

(async () => {
  const r1 = await sandbox.__sv(wav, cfg);
  console.log('[sensevoice]', JSON.stringify(r1));
  if (!r1.text || !String(r1.engine).startsWith('sensevoice')) throw new Error('sensevoice single failed');

  const r2 = await sandbox.__stt(wav, cfg);
  console.log('[both]', JSON.stringify(r2));
  if (!String(r2.engine).startsWith('sensevoice')) throw new Error('both main should be sensevoice');
  if (r2.altText !== 'AZURE-桩-你好' || r2.altEngine !== 'sdk') throw new Error('both alt fields missing');

  const r3 = await sandbox.__stt(wav, Object.assign({}, cfg, { sttEngine: 'azure' }));
  console.log('[azure]', JSON.stringify(r3));
  if (r3.engine !== 'sdk' || r3.altText !== undefined) throw new Error('azure mode wrong');

  console.log('--- logs ---');
  console.log(logs.join('\n') || '(none)');
  console.log('ALL DISPATCH TESTS OK');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
