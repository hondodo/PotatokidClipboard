// 手动控制「执行分支」测试：实时读取、优先级、兜底、手动边界、失败闭合。
// 运行：node test/scenes_branches_test.js（在 pscreen_server 目录下）。
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { attachScenes, normalizeScene } = require('../server/scenes');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenes-branch-'));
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

let states = {
  'light.living': { entity_id: 'light.living', state: 'on', attributes: {} },
  'sensor.temp': { entity_id: 'sensor.temp', state: '20', attributes: {} },
};
let stateReads = 0;
const actionsSeen = [];
const engine = attachScenes({
  file: configFile,
  getStates: async (ids) => {
    stateReads += 1;
    const out = {};
    for (const id of ids || []) if (states[id]) out[id] = states[id];
    return out;
  },
  readRemoteState: (id) => (id === 'remote.tv_01.page' ? '首页' : ''),
  runAction: async (action) => {
    actionsSeen.push(action.label || `${action.entityId}:${action.action}`);
    return { result: 'ok' };
  },
  log: () => {},
});

function write(scenes) {
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, settings: { occupiedWindowSec: 30, haPollSec: 5 }, scenes }, null, 2));
}
function action(label) {
  return { type: 'ha', entityId: 'light.living', action: 'turn_on', label };
}
function manual(name, branches, actions = []) {
  return normalizeScene({
    name, kind: 'manual', enabled: true, cooldownSec: 0,
    window: { days: [], start: '', end: '' }, actions, branches,
  });
}
function sceneOf(name, branches, actions = []) {
  const s = manual(name, branches, actions);
  s.id = 'm1';
  return s;
}
function reset() {
  actionsSeen.length = 0;
  stateReads = 0;
  states = {
    'light.living': { entity_id: 'light.living', state: 'on', attributes: {} },
    'sensor.temp': { entity_id: 'sensor.temp', state: '20', attributes: {} },
  };
}
function saved() {
  return JSON.parse(fs.readFileSync(configFile, 'utf8')).scenes[0];
}

console.log('=== 手动控制执行分支测试 ===');

ok('normalizeScene: 有分支时编辑器自带的空白 HA 动作被忽略，不再报实体 ID 格式错', () => {
  const placeholder = { type: 'ha', entityId: '', action: 'turn_on', param: '', onError: 'stop' };
  const s = normalizeScene({
    name: '空白默认动作', kind: 'manual', actions: [placeholder],
    branches: [{ name: '灯开', when: { rules: [{ conditions: [
      { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
    ] }] }, actions: [action('分支动作')] }],
  });
  assert.strictEqual(s.actions.length, 0, '空白默认动作应被过滤');
  assert.strictEqual(s.branches[0].actions.length, 1, '真实分支动作应保留');
});
ok('normalizeScene: 无分支时空白 HA 动作仍报错（保持原有校验）', () => {
  assert.throws(() => normalizeScene({
    name: '无分支空动作', kind: 'manual', actions: [
      { type: 'ha', entityId: '', action: 'turn_on', param: '' },
    ], branches: [],
  }), /实体 ID 格式不对/);
});
ok('normalizeScene: 分支动作里的空白 HA 动作被忽略', () => {
  const placeholder = { type: 'ha', entityId: '', action: 'turn_on', param: '', onError: 'stop' };
  const s = normalizeScene({
    name: '空白分支动作', kind: 'manual', actions: [],
    branches: [{ name: '灯开', when: { rules: [{ conditions: [
      { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
    ] }] }, actions: [placeholder, action('真动作')] }],
  });
  assert.strictEqual(s.branches[0].actions.length, 1);
  assert.strictEqual(s.branches[0].actions[0].label, '真动作');
});

ok('normalizeScene: 有分支时默认动作可为空，完全没有动作仍报错', () => {
  const s = normalizeScene({
    name: '允许空默认', kind: 'manual', actions: [],
    branches: [{ name: '灯开', when: { rules: [{ conditions: [
      { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
    ] }] }, actions: [action('A')] }],
  });
  assert.strictEqual(s.actions.length, 0);
  assert.strictEqual(s.branches.length, 1);
  assert.strictEqual(s.branches[0].actions.length, 1);
  assert.throws(() => normalizeScene({ name: '什么都没有', kind: 'manual', actions: [] }), /至少要有一个动作/);
});

ok('normalizeScene: 分支只接受实体状态/时间窗，presence/button/time 被拒', () => {
  for (const cond of [
    { type: 'presence', deviceId: 'esp-a' },
    { type: 'button', deviceId: 'esp-a' },
    { type: 'time', at: '07:30' },
  ]) {
    assert.throws(() => normalizeScene({
      name: '坏分支', kind: 'manual', actions: [action('默认')],
      branches: [{ name: 'B', when: { rules: [{ conditions: [cond] }] }, actions: [action('A')] }],
    }), /类型不支持/);
  }
  const withWindow = normalizeScene({
    name: '时间窗分支', kind: 'manual', actions: [action('默认')],
    branches: [{ name: 'B', when: { rules: [{ conditions: [
      { type: 'window', days: [], start: '', end: '' },
    ] }] }, actions: [action('A')] }],
  });
  assert.strictEqual(withWindow.branches[0].when.rules[0].conditions[0].type, 'window');
});

ok('normalizeScene: 分支动作可为空（命中即空操作），循环引用仍被拦', () => {
  const s = normalizeScene({
    name: '空操作', kind: 'manual', actions: [],
    branches: [{ name: '不做事', when: { rules: [{ conditions: [
      { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
    ] }] }, actions: [] }],
  });
  assert.strictEqual(s.branches[0].actions.length, 0);
  assert.throws(() => normalizeScene({
    name: '自引用', kind: 'manual', actions: [action('默认')],
    branches: [{ name: 'B', when: { rules: [{ conditions: [
      { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
    ] }] }, actions: [{ type: 'scene', sceneId: 'same' }] }],
  }, { existing: { id: 'same' } }), /不能引用自己/);
});

(async () => {
  await aok('执行分支：按优先级命中第一条，只跑该分支动作', async () => {
    reset();
    write([sceneOf('优先级', [
      { name: '灯开', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
      ] }] }, actions: [action('A-灯开')] },
      { name: '温度高', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'sensor.temp', op: 'gt', value: '30' },
      ] }] }, actions: [action('B-温度高')] },
    ], [action('默认')])]);
    states['sensor.temp'].state = '35'; // 两条都满足，第一条优先
    const result = await engine.run('m1');
    assert.strictEqual(result.branchName, '灯开');
    assert.deepStrictEqual(actionsSeen, ['A-灯开']);
    assert.strictEqual(stateReads, 1, '所有分支状态应一次读完');
  });

  await aok('执行分支：实时读取，不用自动化轮询缓存', async () => {
    reset();
    write([sceneOf('实时读', [
      { name: '灯开', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
      ] }] }, actions: [action('A-灯开')] },
    ], [action('默认')])]);

    await engine.run('m1');
    assert.deepStrictEqual(actionsSeen, ['A-灯开']);

    reset();
    states['light.living'].state = 'off';
    actionsSeen.length = 0;
    const result = await engine.run('m1');
    assert.strictEqual(result.branchName, '');
    assert.deepStrictEqual(actionsSeen, ['默认']);
  });

  await aok('执行分支：规则内 AND、规则间 OR', async () => {
    reset();
    write([sceneOf('组合', [
      { name: 'AND', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'off' },
        { type: 'ha_state', entityId: 'sensor.temp', op: 'gt', value: '30' },
      ] }] }, actions: [action('AND命中')] },
      { name: 'OR', when: { rules: [
        { conditions: [{ type: 'ha_state', entityId: 'sensor.temp', op: 'eq', value: '20' }] },
      ] }, actions: [action('OR命中')] },
    ], [action('默认')])]);
    states['light.living'].state = 'on'; // AND 第一条不满足
    const result = await engine.run('m1');
    assert.strictEqual(result.branchName, 'OR');
    assert.deepStrictEqual(actionsSeen, ['OR命中']);
  });

  await aok('执行分支：遥控伪实体条件走注入的读取器', async () => {
    reset();
    write([sceneOf('遥控', [
      { name: '首页', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'remote.tv_01.page', op: 'eq', value: '首页' },
      ] }] }, actions: [action('A-首页')] },
    ], [action('默认')])]);
    const result = await engine.run('m1');
    assert.strictEqual(result.branchName, '首页');
    assert.deepStrictEqual(actionsSeen, ['A-首页']);
    assert.strictEqual(stateReads, 0, 'remote.* 不应拉 HA 状态');
  });

  await aok('执行分支：命中空动作分支 = 什么都不做', async () => {
    reset();
    write([sceneOf('空操作', [
      { name: '不做事', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
      ] }] }, actions: [] },
    ], [action('默认')])]);
    const result = await engine.run('m1');
    assert.strictEqual(result.branchName, '不做事');
    assert.deepStrictEqual(actionsSeen, []);
  });

  await aok('手动边界：后台 tick 不会触发带分支的手动控制', async () => {
    reset();
    write([sceneOf('后台不跑', [
      { name: '灯开', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
      ] }] }, actions: [action('A')] },
    ], [action('默认')])]);
    engine.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(saved().runCount, 0);
    assert.deepStrictEqual(actionsSeen, []);
  });

  await aok('实体对实体：开机时间晚于关机时间命中「已开机」分支', async () => {
    reset();
    write([sceneOf('投影仪开关机', [
      { name: '已开机', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'event.start', op: 'gt', valueFrom: { entityId: 'event.stop', attr: '' } },
      ] }] }, actions: [action('A-已开机')] },
      { name: '已关机', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'event.start', op: 'lt', valueFrom: { entityId: 'event.stop', attr: '' } },
      ] }] }, actions: [action('B-已关机')] },
    ], [action('默认')])]);
    // 开机事件比关机事件新 → 当前开着。
    states['event.start'] = { entity_id: 'event.start', state: '2026-12-06T01:46:53.707+00:00', attributes: {} };
    states['event.stop'] = { entity_id: 'event.stop', state: '2026-12-05T09:12:00.000+00:00', attributes: {} };
    let result = await engine.run('m1');
    assert.strictEqual(result.branchName, '已开机');
    assert.deepStrictEqual(actionsSeen, ['A-已开机']);

    // 反过来越新的是关机事件 → 当前关着。
    actionsSeen.length = 0;
    states['event.stop'].state = '2026-12-07T09:12:00.000+00:00';
    result = await engine.run('m1');
    assert.strictEqual(result.branchName, '已关机');
    assert.deepStrictEqual(actionsSeen, ['B-已关机']);
    assert.strictEqual(stateReads, 2, '比较实体应与主实体同批读取');
  });

  await aok('实体对实体：比较实体读不到时不猜、不命中', async () => {
    reset();
    write([sceneOf('缺比较实体', [
      { name: '已开机', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'event.start', op: 'gt', valueFrom: { entityId: 'event.stop', attr: '' } },
      ] }] }, actions: [action('A')] },
    ], [action('默认')])]);
    states['event.start'] = { entity_id: 'event.start', state: '2026-12-06T01:46:53.707+00:00', attributes: {} };
    // event.stop 不存在（或属性缺失）→ 两条都不命中，走默认动作。
    const result = await engine.run('m1');
    assert.strictEqual(result.branchName, '');
    assert.deepStrictEqual(actionsSeen, ['默认']);
  });

  ok('normalizeScene: 比较实体格式非法/两值都空都被拒', () => {
    const base = { type: 'ha_state', entityId: 'event.start', op: 'gt' };
    assert.throws(() => normalizeScene({
      name: '坏比较实体', kind: 'manual', actions: [action('A')],
      branches: [{ name: 'B', when: { rules: [{ conditions: [
        { ...base, valueFrom: { entityId: 'bad id!' } },
      ] }] }, actions: [action('A')] }],
    }), /比较实体 ID 格式不对/);
    assert.throws(() => normalizeScene({
      name: '两值都空', kind: 'manual', actions: [action('A')],
      branches: [{ name: 'B', when: { rules: [{ conditions: [base] }] }, actions: [action('A')] }],
    }), /需要填写比较值或选择比较实体/);
    const okScene = normalizeScene({
      name: '合法', kind: 'manual', actions: [action('A')],
      branches: [{ name: 'B', when: { rules: [{ conditions: [
        { ...base, valueFrom: { entityId: 'event.stop' } },
      ] }] }, actions: [action('A')] }],
    });
    assert.strictEqual(okScene.branches[0].when.rules[0].conditions[0].valueFrom.entityId, 'event.stop');
  });

  await aok('执行分支：状态读取失败时整条失败，不带旧值猜分支', async () => {
    reset();
    const failFile = path.join(tmpDir, 'fail.json');
    fs.writeFileSync(failFile, JSON.stringify({ version: 1, settings: {}, scenes: [] }));
    const failEngine = attachScenes({
      file: failFile,
      getStates: async () => { throw new Error('HA 暂时不可达'); },
      runAction: async (a) => { actionsSeen.push(a.label); return { result: 'ok' }; },
      log: () => {},
    });
    const s = sceneOf('读失败', [
      { name: '灯开', when: { rules: [{ conditions: [
        { type: 'ha_state', entityId: 'light.living', op: 'eq', value: 'on' },
      ] }] }, actions: [action('A')] },
    ], [action('默认')]);
    fs.writeFileSync(failFile, JSON.stringify({ version: 1, settings: {}, scenes: [s] }));
    const result = await failEngine.run('m1');
    assert.strictEqual(result.ok, false);
    assert.ok(result.error.includes('读取执行分支状态失败'), result.error);
    assert.deepStrictEqual(actionsSeen, []);
  });

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
})();
