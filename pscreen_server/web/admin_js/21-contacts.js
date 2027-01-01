'use strict';
// 语音通话通讯录：3 位号码 → 昵称 → 目标（微信号 H5 接听 / ESP 主机互拨）。
// 所有 PUT 必须 JSON.stringify（后台 api() 不自动序列化 body）。
let contactsBound = false;
let contactsItems = [];

function contactsRecipientOptions(selected, allowEmpty = true) {
  const list = (typeof wecomCfg !== 'undefined' && wecomCfg && wecomCfg.recipients) || [];
  const options = list.map((r) =>
    `<option value="${esc(r.id)}" ${r.id === selected ? 'selected' : ''}>${esc(r.name)}（${esc(r.userId)}）</option>`).join('');
  return (allowEmpty ? `<option value="" ${!selected ? 'selected' : ''}>选择家人…</option>` : '') + options;
}

function contactsHostOptions(selected, allowEmpty = true) {
  const machines = ((state.overview && state.overview.machines) || [])
    .filter((m) => m.platform === 'esp32' && m.role !== 'slave');
  const options = machines.map((m) =>
    `<option value="${esc(m.id)}" ${m.id === selected ? 'selected' : ''}>${esc(m.displayName || m.name || m.id)}</option>`).join('');
  return (allowEmpty ? `<option value="" ${!selected ? 'selected' : ''}>选择主机…</option>` : '') + options;
}

function collectContacts() {
  const rows = document.querySelectorAll('#contacts-rows tr[data-contact]');
  return [...rows].map((tr) => ({
    number: (tr.querySelector('[data-c-field="number"]')?.value || '').trim(),
    name: (tr.querySelector('[data-c-field="name"]')?.value || '').trim(),
    type: (tr.querySelector('[data-c-field="type"]')?.value || 'wechat').trim(),
    recipientId: (tr.querySelector('[data-c-field="recipientId"]')?.value || '').trim(),
    deviceId: (tr.querySelector('[data-c-field="deviceId"]')?.value || '').trim(),
  }));
}

function renderContacts() {
  const host = document.getElementById('contacts-rows');
  if (!host) return;
  const status = document.getElementById('contacts-status');
  if (status) status.textContent = `${contactsItems.length} 条号码`;
  if (!contactsItems.length) {
    host.innerHTML = '<tr><td colspan="5" class="hint">还没有通讯录号码，点右上角「＋ 新增号码」。</td></tr>';
    return;
  }
  host.innerHTML = contactsItems.map((item, i) => {
    const isHost = item.type === 'host';
    const targetCell = isHost
      ? `<select data-c-field="deviceId">${contactsHostOptions(item.deviceId)}</select>`
      : `<select data-c-field="recipientId">${contactsRecipientOptions(item.recipientId)}</select>`;
    return `<tr data-contact="${i}">
      <td><input data-c-field="number" maxlength="3" inputmode="numeric" placeholder="101" value="${esc(item.number || '')}"></td>
      <td><input data-c-field="name" maxlength="20" placeholder="昵称（来电显示）" value="${esc(item.name || '')}"></td>
      <td><select data-c-field="type">
        <option value="wechat" ${!isHost ? 'selected' : ''}>微信号（H5 接听）</option>
        <option value="host" ${isHost ? 'selected' : ''}>主机（ESP 互拨）</option>
      </select></td>
      <td>${targetCell}</td>
      <td><button class="btn small danger" type="button" data-c-del="${i}">删除</button></td>
    </tr>`;
  }).join('');

  host.querySelectorAll('[data-c-field="type"]').forEach((el) => {
    el.addEventListener('change', () => {
      contactsItems = collectContacts();
      renderContacts();
    });
  });
  host.querySelectorAll('[data-c-del]').forEach((el) => {
    el.addEventListener('click', () => {
      contactsItems = collectContacts().filter((_, idx) => idx !== Number(el.dataset.cDel));
      renderContacts();
    });
  });
}

function bindContactsOnce() {
  if (contactsBound) return;
  contactsBound = true;
  document.getElementById('contacts-add')?.addEventListener('click', () => {
    contactsItems = collectContacts();
    contactsItems.push({ number: '', name: '', type: 'wechat', recipientId: '', deviceId: '' });
    renderContacts();
  });
  document.getElementById('contacts-reload')?.addEventListener('click', () => loadContacts(true));
  document.getElementById('contacts-save')?.addEventListener('click', saveContacts);
}

async function loadContacts(force = false) {
  bindContactsOnce();
  try {
    await Promise.all([
      !state.overview ? loadOverview(false) : Promise.resolve(),
      typeof loadWecom === 'function' ? loadWecom().catch(() => {}) : Promise.resolve(),
    ]);
    const data = await api('/api/admin/contacts');
    contactsItems = (data && data.items) || [];
    renderContacts();
  } catch (e) {
    toast('加载通讯录失败：' + e.message, 'err');
  }
}

async function saveContacts() {
  const items = collectContacts();
  const seen = new Set();
  for (const item of items) {
    if (!/^\d{3}$/.test(item.number)) return toast('号码必须是 3 位数字：' + (item.number || '空'), 'err');
    if (seen.has(item.number)) return toast('号码重复：' + item.number, 'err');
    seen.add(item.number);
    if (!item.name) return toast('号码 ' + item.number + ' 还没填昵称', 'err');
    if (item.type === 'wechat' && !item.recipientId) return toast('号码 ' + item.number + ' 还没选微信号接收人', 'err');
    if (item.type === 'host' && !item.deviceId) return toast('号码 ' + item.number + ' 还没选目标主机', 'err');
  }
  try {
    const data = await api('/api/admin/contacts', {
      method: 'PUT',
      body: JSON.stringify({ items }),
    });
    contactsItems = (data && data.items) || items;
    renderContacts();
    toast('通讯录已保存', 'success');
  } catch (e) {
    toast('保存通讯录失败：' + e.message, 'err');
  }
}
