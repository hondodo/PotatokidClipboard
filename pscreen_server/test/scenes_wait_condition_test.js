// 等待条件动作测试：实时轮询、命中即走、超时、读取失败、中断、归一化边界。
// 运行：node test/scenes_wait_condition_test.js（在 pscreen_server 目录下）。
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { attachScenes, normalizeScene } = require('../server/scenes');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenes-waitcond-'));
const configFile = path.join(tmpDir, 'scenes.json');

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try { fn(); pass += 1; console.log(`OK   ${name}`); }
  catch (error) { fail += 1; console.log(`FAIL ${name}\n     ${error.message}`); }
}
async function aok(name, fn) {
  try { await fn(); pass += 1; console.log(`OK   ${name}`); }
  catch (error) { fail += 1; console.log(`FAIL ${name}\n     ${error.message}`); }
}

function waitAction(overrides = {}) {
  return {
    type: 'wait_condition',
    cond: { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
    intervalSec: 1,
    maxTries: 3,
    onError: 'stop',
    ...overrides,
  };
}
function act(label) {
  return { type: 'ha', entityId: 'light.living', action: 'turn_on', label };
}

function makeEngine({ statesAt, runAction, getStatesOverride } = {}) {
  const file = path.join(tmpDir, `engine-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, settings: {}, scenes: [] }));
  let reads = 0;
  const seen = [];
  const stats = { gets: 0 };
  const engine = attachScenes({
    file,
    getStates: getStatesOverride || (async () => {
      reads += 1;
      stats.gets += 1;
      const s = typeof statesAt === 'function' ? statesAt(reads) : (statesAt || {});
      const out = {};
      for (const id of Object.keys(s)) out[id] = { entity_id: id, state: String(s[id]), attributes: {} };
      return out;
    }),
    runAction: runAction || (async (a) => { seen.push(a.label || `${a.entityId}:${a.action}`); return { result: 'ok' }; }),
    log: () => {},
  });
  return { engine, file, seen, stats };
}

function sceneWith(file, id, actions) {
  const s = normalizeScene({ name: '等待测试', kind: 'manual', actions });
  s.id = id;
  fs.writeFileSync(file, JSON.stringify({ version: 1, settings: {}, scenes: [s] }));
  return s;
}

console.log('=== 等待条件动作测试 ===');

ok('归一化：wait_condition 接受实体状态条件与默认间隔/次数', () => {
  const s = normalizeScene({
    name: '等待灯开', kind: 'manual',
    actions: [{ type: 'wait_condition', cond: {
      type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on',
    } }],
  });
  const a = s.actions[0];
  assert.strictEqual(a.type, 'wait_condition');
  assert.strictEqual(a.cond.entityId, 'light.living');
  assert.strictEqual(a.intervalSec, 3, '默认间隔 3 秒');
  assert.strictEqual(a.maxTries, 10, '默认 10 次');
});

ok('归一化：拒绝非实体状态条件（window/presence 等）', () => {
  assert.throws(() => normalizeScene({
    name: '非法等待', kind: 'manual',
    actions: [{ type: 'wait_condition', cond: { type: 'window', days: [], start: '', end: '' } }],
  }), /只能用实体状态条件/);
});

ok('归一化：间隔×次数超过 600 秒被拒', () => {
  assert.throws(() => normalizeScene({
    name: '超限等待', kind: 'manual',
    actions: [{ type: 'wait_condition', cond: {
      type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on',
    }, intervalSec: 60, maxTries: 30 }],
  }), /最多 600 秒/);
});

ok('归一化：支持 valueFrom 实体对实体条件', () => {
  const s = normalizeScene({
    name: '等待开机', kind: 'manual',
    actions: [{ type: 'wait_condition', cond: {
      type: 'ha_state', entityId: 'event.start', op: 'gt',
      valueFrom: { entityId: 'event.stop', attr: '' },
    } }],
  });
  assert.strictEqual(s.actions[0].cond.valueFrom.entityId, 'event.stop');
});

ok('归一化：非法间隔/次数回落到合法默认值', () => {
  const s2 = normalizeScene({
    name: '限幅等待2', kind: 'manual',
    actions: [{ type: 'wait_condition', cond: {
      type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on',
    }, intervalSec: 'bad', maxTries: 'bad' }],
  });
  assert.strictEqual(s2.actions[0].intervalSec, 3);
  assert.strictEqual(s2.actions[0].maxTries, 10);
});

async function main() {
await aok('执行：第一轮立即命中，读一次状态就继续后续动作', async () => {
  const { engine, file, seen, stats } = makeEngine({ statesAt: () => ({ 'light.living': 'on' }) });
  sceneWith(file, 'm1', [waitAction(), act('后续')]);
  const r = await engine.run('m1');
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(stats.gets, 1, '立刻命中只读一次');
  assert.deepStrictEqual(seen, ['后续']);
  assert.strictEqual(r.steps[0].status, 'ok');
});

await aok('执行：状态后来才满足，按间隔轮询后命中', async () => {
  // 第 1、2 次 off，第 3 次 on → 第 3 轮命中
  const { engine, file, seen, stats } = makeEngine({
    statesAt: (n) => ({ 'light.living': n >= 3 ? 'on' : 'off' }),
  });
  sceneWith(file, 'm1', [waitAction({ intervalSec: 1, maxTries: 5 }), act('后续')]);
  const r = await engine.run('m1');
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(stats.gets, 3);
  assert.deepStrictEqual(seen, ['后续']);
});

await aok('执行：用完次数仍未命中，onError=stop 整条失败且不跑后续', async () => {
  const { engine, file, seen, stats } = makeEngine({ statesAt: () => ({ 'light.living': 'off' }) });
  sceneWith(file, 'm1', [waitAction({ intervalSec: 1, maxTries: 2, onError: 'stop' }), act('后续')]);
  const r = await engine.run('m1');
  assert.strictEqual(r.ok, false);
  assert.ok(r.error.includes('仍未满足'), r.error);
  assert.strictEqual(stats.gets, 2);
  assert.deepStrictEqual(seen, [], '失败即停不跑后续');
});

await aok('执行：超时但 onError=continue，继续跑后续且标记 partial', async () => {
  const { engine, file, seen } = makeEngine({ statesAt: () => ({ 'light.living': 'off' }) });
  sceneWith(file, 'm1', [waitAction({ intervalSec: 1, maxTries: 2, onError: 'continue' }), act('后续')]);
  const r = await engine.run('m1');
  assert.strictEqual(r.result, 'partial');
  assert.deepStrictEqual(seen, ['后续'], '失败也继续');
  assert.strictEqual(r.steps[0].status, 'failed');
});

await aok('执行：读取失败不猜，整步失败', async () => {
  const { engine, file, seen } = makeEngine({
    getStatesOverride: async () => { throw new Error('HA 不可达'); },
  });
  sceneWith(file, 'm1', [waitAction(), act('后续')]);
  const r = await engine.run('m1');
  assert.strictEqual(r.ok, false);
  assert.ok(r.error.includes('读取等待条件状态失败'), r.error);
  assert.deepStrictEqual(seen, []);
});

await aok('执行：比较实体读不到时不命中，超时失败', async () => {
  // valueFrom 指向未提供的实体 → 每轮 freshConditionMet 都 false
  const { engine, file, seen } = makeEngine({ statesAt: () => ({ 'event.start': '2026-12-06T01:00:00Z' }) });
  sceneWith(file, 'm1', [waitAction({
    cond: { type: 'ha_state', entityId: 'event.start', op: 'gt', valueFrom: { entityId: 'event.stop', attr: '' } },
    intervalSec: 1, maxTries: 2,
  }), act('后续')]);
  const r = await engine.run('m1');
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(seen, []);
});

await aok('执行：valueFrom 两侧时间戳比较，命中即继续', async () => {
  const { engine, file, seen } = makeEngine({
    statesAt: () => ({
      'event.start': '2026-12-06T08:00:00Z',
      'event.stop': '2026-12-06T01:00:00Z',
    }),
  });
  sceneWith(file, 'm1', [waitAction({
    cond: { type: 'ha_state', entityId: 'event.start', op: 'gt', valueFrom: { entityId: 'event.stop', attr: '' } },
    intervalSec: 1, maxTries: 3,
  }), act('后续')]);
  const r = await engine.run('m1');
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(seen, ['后续']);
});

}

main().then(() => {
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
});
