'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { parseHTML } = require('../../output/ai-workspace-test/node_modules/linkedom');
const web = path.join(__dirname, '../web');
const { window } = parseHTML(fs.readFileSync(path.join(web, 'admin.html'), 'utf8'));
const state = { tab: 'machines', me: { id: 'test', role: 'admin' } };
const storage = new Map();
const context = vm.createContext({ window, document: window.document, state,
  $: id => window.document.getElementById(id), isParentRole: () => state.me.role === 'parent',
  localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
});
vm.runInContext(fs.readFileSync(path.join(web, 'admin_js/98-navigation.js'), 'utf8'), context);
vm.runInContext('function activateTab(tab) { state.tab = tab; syncAdminNavigation(tab); } restoreAdminNavigation();', context);
const doc = window.document;
assert.equal(doc.querySelectorAll('[data-nav-group]').length, 5);
assert.equal(doc.querySelector('[data-nav-group="devices"]').textContent, '硬件设备');
assert.equal(doc.querySelectorAll('[data-tab]').length, 17);
assert(doc.querySelector('[data-tab="parental"]').hidden);
assert.equal(doc.querySelectorAll('.admin-nav-content > .panel').length, 17);
vm.runInContext("activateTab('ai-reply')", context);
assert.equal(doc.getElementById('admin-nav-location').textContent, '智能与语音 / 智能应答');
doc.querySelector('[data-nav-group="devices"]').click();
assert.equal(state.tab, 'users');
doc.querySelector('[data-nav-group="intelligence"]').click();
assert.equal(state.tab, 'ai-reply');
vm.runInContext("adminNavRestoredFor = ''; state.tab = 'machines'; restoreAdminNavigation();", context);
assert.equal(state.tab, 'ai-reply');
vm.runInContext("adminNavGroups[0].tabs.forEach(tab => adminNavButton(tab).hidden = true); syncAdminNavigation('ai-reply');", context);
assert(doc.querySelector('[data-nav-group="overview"]').hidden);
assert.equal([...doc.querySelectorAll('[data-nav-section]')].filter(el => !el.hidden).length, 1);
const ids = [...doc.querySelectorAll('[id]')].map(el => el.id);
assert.equal(ids.length, new Set(ids).size);
console.log('PASS: five groups, hardware label, 17 preserved panels and entries, hidden entries, group memory, restore, empty group hiding, unique IDs');
