'use strict';

// 仅组织已有入口，不改变各页的数据加载和角色授权。
const adminNavGroups = [
  { id: 'overview', name: '运行概况', tabs: ['machines', 'traffic'] },
  { id: 'devices', name: '硬件设备', tabs: ['users', 'device-placements', 'ha-devices', 'ha-entities', 'esp-devices', 'device-rules'] },
  { id: 'content', name: '内容与屏幕', tabs: ['layouts', 'programs', 'music', 'radio', 'parental'] },
  { id: 'intelligence', name: '智能与语音', tabs: ['smart', 'reminders', 'ai-reply', 'kws'] },
  { id: 'settings', name: '系统设置', tabs: ['config', 'wecom', 'contacts'] },
];
let adminNavReady = false;
let adminNavSaved = {};
let adminNavRestoredFor = '';
function adminNavKey() {
  return 'pk-admin-navigation-v1:' + String(state.me?.id || state.me?.username || state.me?.name || 'local') + ':' + String(state.me?.role || '');
}
function adminNavRead() {
  try { return JSON.parse(localStorage.getItem(adminNavKey()) || '{}') || {}; } catch (_) { return {}; }
}
function adminNavButton(tab) { return document.querySelector('[data-tab="' + tab + '"]'); }
function adminNavAvailable(group) { return group.tabs.filter((tab) => { const button = adminNavButton(tab); return button && !button.hidden; }); }
function initAdminNavigation() {
  if (adminNavReady) return;
  adminNavReady = true;
  const dashboard = $('dashboard-view');
  const oldNav = dashboard.querySelector('nav.tabs');
  const top = document.createElement('nav'); top.id = 'admin-group-nav'; top.className = 'admin-group-nav'; top.setAttribute('aria-label', '业务分组');
  top.innerHTML = adminNavGroups.map((group) => '<button class="btn" type="button" data-nav-group="' + group.id + '">' + group.name + '</button>').join('');
  const toolbar = document.createElement('div'); toolbar.className = 'admin-nav-toolbar';
  toolbar.innerHTML = '<button class="btn small" id="admin-nav-toggle" type="button" aria-controls="admin-section-nav" aria-expanded="true">收起菜单</button><span id="admin-nav-location"></span>';
  const layout = document.createElement('div'); layout.id = 'admin-nav-layout'; layout.className = 'admin-nav-layout';
  const side = document.createElement('nav'); side.id = 'admin-section-nav'; side.className = 'admin-section-nav'; side.setAttribute('aria-label', '分组内页面');
  const content = document.createElement('div'); content.className = 'admin-nav-content';
  for (const group of adminNavGroups) {
    const section = document.createElement('div'); section.dataset.navSection = group.id;
    const heading = document.createElement('h2'); heading.textContent = group.name; section.append(heading);
    group.tabs.forEach((tab) => { const button = adminNavButton(tab); if (button) section.append(button); });
    side.append(section);
  }
  [...dashboard.children].filter((el) => el.classList.contains('panel')).forEach((el) => content.append(el));
  layout.append(side, content); oldNav.replaceWith(top, toolbar, layout);
  const toggle = $('admin-nav-toggle');
  const narrow = () => window.matchMedia && window.matchMedia('(max-width: 760px)').matches;
  toggle.onclick = () => {
    if (narrow()) layout.classList.toggle('nav-mobile-open'); else layout.classList.toggle('nav-collapsed');
    const open = narrow() ? layout.classList.contains('nav-mobile-open') : !layout.classList.contains('nav-collapsed');
    toggle.setAttribute('aria-expanded', String(open)); toggle.textContent = open ? '收起菜单' : '展开菜单';
  };
  if (narrow()) { toggle.setAttribute('aria-expanded', 'false'); toggle.textContent = '展开菜单'; }
  top.addEventListener('click', (event) => {
    const button = event.target.closest('[data-nav-group]'); if (!button) return;
    const group = adminNavGroups.find((item) => item.id === button.dataset.navGroup);
    const available = adminNavAvailable(group);
    const target = available.includes(adminNavSaved[group.id]) ? adminNavSaved[group.id] : available[0];
    if (target && state.tab !== target) activateTab(target);
  });
}
function syncAdminNavigation(tab, persist = true) {
  initAdminNavigation();
  const selected = adminNavGroups.find((group) => group.tabs.includes(tab));
  if (!selected) return;
  for (const group of adminNavGroups) {
    const button = document.querySelector('[data-nav-group="' + group.id + '"]');
    button.hidden = !adminNavAvailable(group).length;
    button.classList.toggle('primary', group === selected);
    button.setAttribute('aria-pressed', String(group === selected));
    document.querySelector('[data-nav-section="' + group.id + '"]').hidden = group !== selected;
  }
  document.querySelectorAll('[data-tab]').forEach((button) => {
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
  });
  $('admin-nav-location').textContent = selected.name + ' / ' + (adminNavButton(tab)?.textContent || '');
  if (persist) {
    adminNavSaved[selected.id] = tab; adminNavSaved.last = tab;
    try { localStorage.setItem(adminNavKey(), JSON.stringify(adminNavSaved)); } catch (_) {}
  }
  $('admin-nav-layout').classList.remove('nav-mobile-open');
  if (window.matchMedia?.('(max-width: 760px)').matches) {
    $('admin-nav-toggle').textContent = '展开菜单'; $('admin-nav-toggle').setAttribute('aria-expanded', 'false');
  }
}
function restoreAdminNavigation() {
  initAdminNavigation();
  const key = adminNavKey();
  if (adminNavRestoredFor === key) { syncAdminNavigation(state.tab, false); return; }
  adminNavRestoredFor = key; adminNavSaved = adminNavRead();
  const desired = adminNavSaved.last;
  const button = desired && adminNavButton(desired);
  if (button && !button.hidden && !isParentRole()) activateTab(desired);
  else syncAdminNavigation(state.tab);
}
