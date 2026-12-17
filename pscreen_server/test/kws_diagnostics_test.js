'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('../server/node_modules/express');
const { attachKwsDataset } = require('../server/kws_dataset');

test('remote device configuration sends JSON rather than an object body', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../web/admin_js/11-esp.js'), 'utf8');
  const line = source.split('\n').find((s) => s.includes('/devicecfg`') && s.includes('await api(') && s.includes("method: 'PUT'"));
  assert.ok(line);
  let captured;
  const api = async (url, options) => { captured = options; };
  const payload = { kwsDiagnostic: true, kwsQuietOnPlay: false };
  const machine = { id: 'test-device' };
  await new Function('api', 'payload', 'machine', `return (async () => { ${line} })();`)(api, payload, machine);
  assert.equal(typeof captured.body, 'string');
  assert.deepEqual(JSON.parse(captured.body), payload);
});

test('firmware diagnostics keep bounded snapshots and honor playback configuration', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../esp_devices/firmware/potatokid_esp/potatokid_esp.ino'), 'utf8');
  assert.match(source, /kwsDiagBuffers\[2\]/);
  assert.match(source, /if \(kwsQuietOnPlay && ampBusy\(\)\) return;/);
  assert.match(source, /lwip_send\(client.fd\(\), data, amount, MSG_DONTWAIT\)/);
  assert.match(source, /now - kwsDiagCapturedAt\[i\] > 60000/);
  assert.match(source, /kwsDiagCapture\(lab, bestV, peak, diagnosticGain\)/);
  assert.match(source, /kwsDiagnostic = prefs.getBool\("kwsdiag", false\)/);
});

test('upload budget at 200ms cadence, progress-first deadlines and error paths', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../esp_devices/firmware/potatokid_esp/potatokid_esp.ino'), 'utf8');
  const service = source.slice(source.indexOf('static void kwsDiagNetService()'), source.indexOf('// 录音/试听/配网/OTA 期间'));
  // Extract actual firmware limits so the former 1KB/5s total policy fails this regression.
  const chunks = Number(service.match(/chunk < (\d+)/)[1]);
  const chunkBytes = Number(service.match(/size_t amount = left < (\d+)/)[1]);
  const totalMs = Number(service.match(/now - started >= (\d+)/)[1]);
  const idleMs = Number(service.match(/millis\(\) - lastProgress >= (\d+)/)[1]);
  assert.match(service, /micros\(\) - sliceStart < 2000/);
  assert.ok(service.indexOf('lastProgress = millis();') < service.indexOf('millis() - lastProgress >='));
  assert.match(service, /finish\("send error", errno\)/);
  assert.match(service, /finish\("peer closed"\)/);
  assert.match(service, /finish\("invalid response"\)/);
  assert.match(service, /code >= 200 && code < 300 && sent == 32044/);
  assert.match(service, /kwsDiagStates\[slot\] = 0/);
  assert.match(service, /slot = -1;/);
  // Deterministic transport policy model; no simulated samples go to production.
  function run({ gap = 200, stall = false, code = 200, tiny = false } = {}) {
    let now = 0, progress = 0, bytes = 0, header = 400;
    for (;;) {
      now += gap;
      if (now >= totalMs) return { reason: 'total', bytes, now };
      if (!stall) {
        for (let i = 0; i < chunks && (header || bytes < 32044); i++) {
          const n = Math.min(tiny ? 1 : chunkBytes, header || 32044 - bytes);
          if (header) header -= n; else bytes += n;
          progress = now;
        }
      }
      if (bytes === 32044) return { reason: code >= 200 && code < 300 ? 'ok' : 'http', bytes, now };
      if (now - progress >= idleMs) return { reason: 'idle', bytes, now };
    }
  }
  assert.equal(run().reason, 'ok');
  assert.equal(run().bytes, 32044);
  assert.ok(run().now <= 2000);
  assert.equal(run({ gap: 700 }).reason, 'ok'); // shared-task HTTP latency
  assert.equal(run({ stall: true }).reason, 'idle');
  assert.equal(run({ tiny: true }).reason, 'total');
  assert.equal(run({ code: 403 }).reason, 'http');
  assert.equal(run({ code: 500 }).reason, 'http');
});

test('人工复核打标与 EI 多文件导出：三选一、撤销、非法拒绝、标签前缀命名、无 CSV', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-kws-review-'));
  const app = express();
  app.use(express.json());
  const admin = { headers: { 'x-test-admin': 'yes' } };
  attachKwsDataset(app, {
    adminDir: dir,
    requireAdmin: (req, res, next) => req.headers['x-test-admin'] === 'yes' ? next() : res.sendStatus(401),
    readJson: (file, fallback) => { try { return JSON.parse(fs.readFileSync(file)); } catch { return fallback; } },
    writeJson: (file, value) => fs.writeFileSync(file, JSON.stringify(value)),
    jsonOk: (res, data) => res.json(data),
    jsonFail: (res, message, code, status = 400) => res.status(status).json({ message }),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const diagDir = path.join(dir, 'kws_diagnostics');
  fs.mkdirSync(diagDir, { recursive: true });
  const name = 'a'.repeat(32) + '.wav';
  const wav = Buffer.alloc(32044);
  fs.writeFileSync(path.join(diagDir, name), wav);
  const now = Date.now();
  const index = path.join(diagDir, 'index.json');
  const rows = [
    { name, deviceId: 'esp-x', eventId: 'abcd-1', label: 'wake', conf: 0.8, peak: 500, gain: 60, playing: false, ts: now, firmware: 'oled-9' },
    { name: 'b'.repeat(32) + '.wav', deviceId: 'esp-x', eventId: 'abcd-2', label: 'wake', conf: 0.7, peak: 400, gain: 60, playing: false, ts: now - 1 },
  ];
  fs.writeFileSync(index, JSON.stringify(rows));
  const review = (payload) => fetch(base + '/api/admin/kws/diagnostics/review', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...admin.headers }, body: JSON.stringify(payload),
  });
  try {
    assert.equal((await review({ name, review: 'wake' })).status, 200);
    assert.equal((await review({ name, review: 'bogus' })).status, 400);
    assert.equal((await review({ name: 'bad.wav', review: 'noise' })).status, 400);
    // 只标第一条：第二条未复核，导出应只含一条
    const list = await (await fetch(base + '/api/admin/kws/diagnostics', admin)).json();
    assert.equal(list.reviewed, 1);
    const exp = await fetch(base + '/api/admin/kws/diagnostics/export', admin);
    assert.equal(exp.status, 200);
    const zip = Buffer.from(await exp.arrayBuffer());
    assert.match(zip.toString('latin1'), /wake\.esp-x_abcd-1_\d+\.wav/, '文件名以复核标签点号前缀命名');
    assert.doesNotMatch(zip.toString('latin1'), /manifest\.csv/, 'EI 多文件不支持 CSV，导出不含 manifest');
    assert.doesNotMatch(zip.toString('latin1'), /noise\//, '不再按目录分标签');
    // 撤销后无已复核样本，导出 400
    assert.equal((await review({ name, review: '' })).status, 200);
    assert.equal((await fetch(base + '/api/admin/kws/diagnostics/export', admin)).status, 400);
    // 过期行不可标记
    rows[0].ts = now - 8 * 86400000;
    fs.writeFileSync(index, JSON.stringify(rows));
    assert.equal((await review({ name, review: 'noise' })).status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const sub of ['kws_dataset/wav', 'kws_dataset', 'kws_diagnostics']) {
      const folder = path.join(dir, sub);
      if (!fs.existsSync(folder)) continue;
      for (const name of fs.readdirSync(folder)) {
        const file = path.join(folder, name);
        if (fs.statSync(file).isFile()) fs.unlinkSync(file);
      }
      fs.rmdirSync(folder);
    }
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (fs.statSync(file).isFile()) fs.unlinkSync(file);
    }
    fs.rmdirSync(dir);
  }
});

test('diagnostic opt-in, validation, idempotency, rate limit and admin audio access', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-kws-test-'));
  const app = express();
  let enabled = false;
  attachKwsDataset(app, {
    adminDir: dir,
    requireAdmin: (req, res, next) => req.headers['x-test-admin'] === 'yes' ? next() : res.sendStatus(401),
    readJson: (file, fallback) => { try { return JSON.parse(fs.readFileSync(file)); } catch { return fallback; } },
    writeJson: (file, value) => fs.writeFileSync(file, JSON.stringify(value)),
    jsonOk: (res, data) => res.json(data),
    jsonFail: (res, message, code, status = 400) => res.status(status).json({ message }),
    safeDeviceId: (id) => id === 'test-device' ? id : '',
    espMachineOrFail: (req, res, id) => {
      if (!id) { res.sendStatus(404); return null; }
      return { espCfg: { kwsDiagnostic: enabled } };
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const wav = Buffer.alloc(32044);
  wav.write('RIFF'); wav.writeUInt32LE(32036, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(32000, 40);
  const query = '/api/device/kws/diagnostic?deviceId=test-device&label=wake&conf=0.8&peak=500&gain=60&eventId=1234abcd-100&playing=1&firmware=oled-9.15';
  const post = (url = query, body = wav) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body });
  try {
    assert.equal((await post()).status, 403);
    enabled = true;
    assert.equal((await post(query, Buffer.alloc(44))).status, 400);
    assert.equal((await post(query.replace('conf=0.8', 'conf=NaN'))).status, 400);
    const response = await post(); assert.equal(response.status, 200);
    const row = await response.json(); assert.equal(row.playing, true);
    assert.equal((await (await post()).json()).duplicate, true);
    assert.equal((await post(query.replace('abcd-100', 'abcd-101'))).status, 429);
    assert.equal((await fetch(base + '/api/admin/kws/diagnostics')).status, 401);
    const admin = { headers: { 'x-test-admin': 'yes' } };
    const list = await (await fetch(base + '/api/admin/kws/diagnostics', admin)).json();
    assert.equal(list.total, 1); assert.equal(list.items[0].eventId, '1234abcd-100');
    const audioPath = '/api/admin/kws/diagnostics/' + row.name;
    assert.equal((await fetch(base + audioPath)).status, 401);
    assert.deepEqual(Buffer.from(await (await fetch(base + audioPath, admin)).arrayBuffer()), wav);
    enabled = false; assert.equal((await post()).status, 403);
    const index = path.join(dir, 'kws_diagnostics', 'index.json');
    row.ts = Date.now() - 8 * 86400000; fs.writeFileSync(index, JSON.stringify([row]));
    assert.equal((await fetch(base + audioPath, admin)).status, 404);
    assert.equal((await (await fetch(base + '/api/admin/kws/diagnostics', admin)).json()).total, 0);
    assert.equal(fs.existsSync(path.join(dir, 'kws_diagnostics', row.name)), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    // Only remove explicitly known files created by this test.
    for (const sub of ['kws_diagnostics', 'kws_dataset/wav', 'kws_dataset']) {
      const folder = path.join(dir, sub);
      if (!fs.existsSync(folder)) continue;
      for (const name of fs.readdirSync(folder)) {
        const file = path.join(folder, name);
        if (fs.statSync(file).isFile()) fs.unlinkSync(file);
      }
      fs.rmdirSync(folder);
    }
    for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name));
    fs.rmdirSync(dir);
  }
});

test('诊断打标只更新当前行，不重载整张表（避免页面闪烁）', () => {
  const source = fs.readFileSync(path.join(__dirname, '../web/admin_js/14-kws.js'), 'utf8');
  const start = source.indexOf('// 诊断行内复核');
  const end = source.indexOf('// 事件委托：改标签 / 删除');
  assert.ok(start >= 0 && end > start);
  const handler = source.slice(start, end);
  assert.ok(!handler.includes('loadKwsDiagnostics'), '打标成功后不应重新加载整表');
  assert.match(handler, /applyReviewState\(/);
  assert.match(handler, /review-count/);
  const loader = source.slice(source.indexOf('async function loadKwsDiagnostics()'), start);
  assert.match(loader, /reviewCellHtml\(/);
  assert.doesNotMatch(loader, /const reviewBtns/);
  assert.match(loader, /class="review-count"/);
});
