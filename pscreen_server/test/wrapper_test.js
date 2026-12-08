// 动作封装：存储清洗 + token 解析 + 实体命中 + 取值 + 降级 + 插入 token 测试。
// 运行：node test/wrapper_test.js（在 pscreen_server 目录下）。
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const beSource = fs.readFileSync(path.join(root, 'server', 'admin.js'), 'utf8');
const feSource = fs.readFileSync(path.join(root, 'web', 'admin_js', '12b-wrappers.js'), 'utf8');
const deviceTypes = require(path.join(root, 'server', 'deviceTypes.js'));

function extractFunction(source, name, indent) {
  const pad = ' '.repeat(indent);
  const re = new RegExp(`^${pad}function ${name}\\([\\s\\S]*?^${pad}\\}`, 'm');
  const found = source.match(re);
  if (!found) throw new Error(`未找到函数 ${name}（缩进 ${indent}）`);
  return found[0];
}

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext([
  (beSource.match(/^    const ESP_WRAPPER_TOKEN_RE = .*$/m) || [])[0],
  'const ESP_FIRMWARE_SYS_KEYS = new Set();',
  extractFunction(beSource, 'parseEspWrapperTokens', 4),
  extractFunction(beSource, 'matchWrapperEntity', 4),
  extractFunction(beSource, 'resolveEspWrapperValues', 4),
  extractFunction(beSource, 'renderEspTemplate', 4),
  'this.api = { parse: parseEspWrapperTokens, match: matchWrapperEntity, resolve: resolveEspWrapperValues, render: renderEspTemplate };',
].join('\n'), sandbox);
const api = sandbox.api;

const feSandbox = {};
vm.createContext(feSandbox);
vm.runInContext([
  extractFunction(feSource, 'wrapperTokenOf', 2),
  'this.api = { tokenOf: wrapperTokenOf };',
].join('\n'), feSandbox);
const fe = feSandbox.api;

const plain = (v) => JSON.parse(JSON.stringify(v));
let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('[action wrapper] 动作封装测试');

ok('normalizeWrappers 丢弃空 feature、去重 id、补齐枚举', () => {
  const list = deviceTypes.normalizeWrappers([
    { id: 'on', name: '开机', class: 'action', feature: '_on_p_2_1', op: 'toggle', param: '' },
    { id: 'on', name: '重复', class: 'action', feature: '_other', op: 'toggle' },
    { id: 'bad', name: '无特征', class: 'state', feature: '' },
    { id: 'badop', name: '非法动作', class: 'action', feature: 'x', op: 'BAD' },
    { id: 'temp', name: '当前温度', class: 'attr', feature: 'current_temperature', op: 'attr:current_temperature', domain: 'CLIMATE' },
  ]);
  assert.strictEqual(list.length, 3);
  assert.deepStrictEqual(list.map((w) => w.id), ['on', 'badop', 'temp']);
  assert.strictEqual(list[1].op, 'toggle');
  assert.strictEqual(list[2].op, 'attr:current_temperature');
  assert.strictEqual(list[2].domain, 'climate');
  assert.strictEqual(list[0].enabled, true);
});

ok('attr 未填 op 时回落到 feature 作属性名', () => {
  const list = deviceTypes.normalizeWrappers([
    { id: 'p', name: '风速', class: 'attr', feature: 'percentage', op: '' },
  ]);
  assert.strictEqual(list[0].op, 'attr:percentage');
});

ok('token 解析：deviceId 含下划线/连字符均支持', () => {
  const tokens = api.parse('卧室{@w:3030f96c.on} 走廊{@w:dev_a-1.temp}');
  assert.deepStrictEqual(plain(tokens), [
    { deviceId: '3030f96c', wrapperId: 'on', key: '@w:3030f96c.on' },
    { deviceId: 'dev_a-1', wrapperId: 'temp', key: '@w:dev_a-1.temp' },
  ]);
});

ok('实体特征：精确后缀优先于子串', () => {
  const entities = [
    { id: 'switch.a_on_p_2_1', domain: 'switch', state: 'on' },
    { id: 'switch.b_on_p_2_1_extra', domain: 'switch', state: 'off' },
  ];
  const hit = api.match(entities, { feature: '_on_p_2_1', domain: '' });
  assert.strictEqual(hit.length, 1);
  assert.strictEqual(hit[0].id, 'switch.a_on_p_2_1');
});

ok('state / attr 取值与值替换', () => {
  const entities = {
    dev1: [
      { id: 'switch.a_on_p_2_1', domain: 'switch', state: 'on', attributes: {} },
      { id: 'climate.a_temperature', domain: 'climate', state: 'off', attributes: { current_temperature: 26 } },
    ],
  };
  const types = [{
    key: 'fan', wrappers: [
      { id: 'on', name: '开关状态', class: 'state', feature: '_on_p_2_1', op: 'state', enabled: true },
      { id: 'temp', name: '当前温度', class: 'attr', feature: 'temperature', op: 'attr:current_temperature', enabled: true },
    ],
  }];
  const valueMap = new Map([['on', '已开启']]);
  const out = api.resolve({
    tokens: api.parse('{@w:dev1.on} {@w:dev1.temp}'),
    deviceEntities: entities,
    typeOf: () => 'fan',
    types,
    globalMap: valueMap,
    entityMap: new Map(),
  });
  assert.deepStrictEqual(plain(out.values), { '@w:dev1.on': '已开启', '@w:dev1.temp': '26' });
  assert.strictEqual(out.problems.length, 0);
});

ok('查不到设备/类型/封装/实体、动作误入模板都记 problem', () => {
  const entities = { dev1: [{ id: 'switch.a_on', domain: 'switch', state: 'on', attributes: {} }] };
  const types = [{ key: 'fan', wrappers: [
    { id: 'on', class: 'state', feature: '_on', op: 'state', enabled: true },
    { id: 'bad', class: 'attr', feature: 'nope', op: 'attr:x', enabled: true },
    { id: 'act', class: 'action', feature: '_on', op: 'toggle', enabled: true },
  ] }];
  const out = api.resolve({
    tokens: api.parse('{@w:unknown.on} {@w:dev1.on} {@w:dev1.bad} {@w:dev1.act}'),
    deviceEntities: entities,
    typeOf: (id) => (id === 'unknown' ? '' : 'fan'),
    types,
    globalMap: new Map(), entityMap: new Map(),
  });
  assert.deepStrictEqual(plain(out.problems.map((p) => p.reason)), ['device', 'entity', 'action-in-template']);
  assert.deepStrictEqual(plain(out.values), { '@w:dev1.on': 'on' });
});

ok('未解析 token 保留原文，不静默显示空', () => {
  const tpl = '温度{@w:dev1.temp}°';
  const rendered = api.render(tpl, { main: '', s1: '', s2: '', title: '', entities: {} });
  assert.strictEqual(rendered, '温度{@w:dev1.temp}°');
  const okRendered = api.render(tpl, {
    main: '', s1: '', s2: '', title: '', entities: { '@w:dev1.temp': '26' },
  });
  assert.strictEqual(okRendered, '温度26°');
});

ok('前端点选封装生成 {@w:...}，普通实体仍走原分支', () => {
  const wrapperEntity = { id: '@w:dev1.on', __wrapper: { deviceId: 'dev1', wrapperId: 'on' } };
  assert.strictEqual(fe.tokenOf(wrapperEntity), '{@w:dev1.on}');
  assert.strictEqual(fe.tokenOf({ id: 'switch.a' }), null);
});

console.log(`[action wrapper] 通过 ${passed} 项`);
