'use strict';
// Run: node pscreen_server/test/ai_workspace_test.js
// DOM dependency: npm install --no-save --package-lock=false --prefix output/ai-workspace-test linkedom
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { parseHTML } = require('../../output/ai-workspace-test/node_modules/linkedom');
const web = path.join(__dirname, '../web');
const { window } = parseHTML(fs.readFileSync(path.join(web, 'admin.html'), 'utf8'));
// linkedom select.value is getter-only; browsers expose a setter.
const selectPrototype = Object.getPrototypeOf(window.document.querySelector('select'));
Object.defineProperty(selectPrototype, 'value', {
  configurable: true,
  get() { return [...this.options].find((option) => option.selected)?.value || this.options[0]?.value || ''; },
  set(value) { for (const option of this.options) option.selected = option.value === value; },
});
const calls = [];
// 可变场景清单：模拟在「智能」页新增/编辑/删除手动控制后回到授权页。
let smartScenes = [{ id: 'm1', kind: 'manual', name: '开客厅灯', actionTexts: ['控制 客厅灯 开'] }];
const context = vm.createContext({
  window, document: window.document, $: (id) => window.document.getElementById(id), console,
  esc: (s) => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
  musicGrantsDirty: false, confirm: () => true, toast: () => {}, setTimeout,
  api: async (url) => {
    calls.push(url);
    if (url === '/api/admin/overview') return { machines: [{ id: 'esp-test', name: 'Test host' }] };
    if (url.includes('/history?')) return { total: 2, items: [
      { deviceId: 'esp-test', question: 'one', answer: 'first', sentences: [] },
      { deviceId: 'esp-test', question: 'two', answer: 'second', sentences: [] },
    ] };
    if (url.endsWith('/config')) return { enabled: true };
    if (url === '/api/admin/scenes') return { scenes: smartScenes, settings: {} };
    if (url.startsWith('/api/admin/ai-reply/commands/')) return { scenes: ['m1'], reads: [], wrapperActions: [] };
    if (url === '/api/admin/ai-reply/wrapper-actions') return { items: [] };
    throw Error('Unexpected eager request: ' + url);
  },
});
vm.runInContext(fs.readFileSync(path.join(web, 'admin_js/15-ai-reply.js'), 'utf8'), context);
(async () => {
  await vm.runInContext('bindAiReplyOnce(); loadAiReply()', context);
  const doc = window.document;
  for (const id of ['history', 'test', 'host', 'config']) assert(doc.getElementById('ai-work-' + id));
  assert.equal(doc.querySelectorAll('.ai-config-group').length, 6);
  vm.runInContext("AI_FIELD_IDS.forEach(id => { if (!$('ai-work-config').contains($(id))) throw Error('Lost field: ' + id); })", context);
  const ids = [...doc.querySelectorAll('[id]')].map((el) => el.id);
  assert.equal(ids.length, new Set(ids).size);
  assert(doc.getElementById('ai-work-test').contains(doc.getElementById('ai-text-test-input')));
  assert(doc.getElementById('ai-work-test').contains(doc.getElementById('ai-test-dev')));
  assert.equal(doc.querySelectorAll('[data-ai-record]').length, 2);
  assert.equal(doc.querySelectorAll('.ai-history-record').length, 1);
  assert(!calls.some((url) => /status|commands|wrapper|config/.test(url)));
  const count = calls.length;
  await vm.runInContext('loadAiReply()', context);
  assert.equal(calls.length, count, 'Re-entry must not reload');
  await vm.runInContext("switchAiWorkspace('test')", context);
  assert.equal(calls.length, count, 'Test tab must not load grants');
  await vm.runInContext("switchAiWorkspace('config')", context);
  assert.equal(calls.filter((url) => url.endsWith('/config')).length, 1);
  assert.equal(doc.getElementById('ai-work-config').hidden, false);
  doc.querySelector('.ai-config-nav button:last-child').click();
  assert.equal([...doc.querySelectorAll('.ai-config-group')].filter((el) => !el.hidden).length, 1);

  // 智能页新增/删除手动控制后回到授权页：必须重新拉取场景清单，不能沿用旧缓存。
  await vm.runInContext("switchAiWorkspace('host')", context);
  assert.equal(doc.querySelectorAll('[data-ai-cmd-scene]').length, 1, '首次进入授权页渲染已有手动控制');
  const scenesCallsBefore = calls.filter((u) => u === '/api/admin/scenes').length;
  // 模拟在智能页新增一条手动控制
  smartScenes = [
    { id: 'm1', kind: 'manual', name: '开客厅灯', actionTexts: ['控制 客厅灯 开'] },
    { id: 'm2', kind: 'manual', name: '关闭客厅灯', actionTexts: ['控制 客厅灯 关'] },
  ];
  await vm.runInContext("switchAiWorkspace('host')", context);
  assert.equal(calls.filter((u) => u === '/api/admin/scenes').length, scenesCallsBefore + 1, '返回授权页必须重新拉取场景清单');
  assert.equal(doc.querySelectorAll('[data-ai-cmd-scene]').length, 2, '新加的手动控制要出现在授权页勾选列表里');
  assert.match(doc.getElementById('ai-cmd-status').textContent, /已授权 1 个手动控制/, '授权计数按现存清单统计');
  // 再从智能页删掉一条：回到授权页同样应刷新
  smartScenes = [{ id: 'm1', kind: 'manual', name: '开客厅灯', actionTexts: ['控制 客厅灯 开'] }];
  await vm.runInContext("switchAiWorkspace('host')", context);
  assert.equal(doc.querySelectorAll('[data-ai-cmd-scene]').length, 1, '删除的手动控制要从授权页消失');
  // 授权页有未保存勾选时切走再回来：保留现场，不用缓存数据覆盖用户的未保存改动。
  const box = doc.querySelector('[data-ai-cmd-scene]');
  box.checked = true; box.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(doc.getElementById('ai-cmd-status').textContent.includes('未保存'), true, '勾选后提示未保存');
  await vm.runInContext("switchAiWorkspace('test')", context);
  const scenesBeforeDirtyReturn = calls.filter((u) => u === '/api/admin/scenes').length;
  await vm.runInContext("switchAiWorkspace('host')", context);
  assert.equal(calls.filter((u) => u === '/api/admin/scenes').length, scenesBeforeDirtyReturn, '有未保存改动时不重载覆盖');
  assert.equal(doc.querySelector('[data-ai-cmd-scene]').checked, true, '未保存勾选保留');
  console.log('PASS: four zones, six config groups, field preservation, unique IDs, test host isolation, single-detail rendering, lazy loading, cached re-entry, auth list refresh, dirty state preserved');
})().catch((error) => { console.error(error); process.exitCode = 1; });
