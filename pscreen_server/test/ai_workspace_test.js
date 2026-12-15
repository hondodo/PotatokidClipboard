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
  console.log('PASS: four zones, six config groups, field preservation, unique IDs, test host isolation, single-detail rendering, lazy loading, cached re-entry');
})().catch((error) => { console.error(error); process.exitCode = 1; });
