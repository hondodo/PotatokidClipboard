'use strict';
// 电台目录管理页：增删改、语音别名、按主机授权、试听、搜索过滤。
// 源站 URL 只在此维护、服务端做 SSRF 校验；语音只传电台名/别名。
let radioStations = [];
let radioHosts = [];
let radioQuery = '';
let radioPreviewAudio = null;

function radioVisibleStations() {
  const q = radioQuery.trim().toLowerCase();
  if (!q) return radioStations;
  return radioStations.filter(s => [s.name, s.aliases, s.url, ...(s.grants || [])]
    .some(v => String(v || '').toLowerCase().includes(q)));
}

function renderRadioList() {
  const host = document.getElementById('radio-list');
  if (!host) return;
  const rows = radioVisibleStations();
  const byId = Object.fromEntries(radioHosts.map(h => [h.id, h]));
  const hostLabel = id => {
    const h = byId[id];
    if (!h) return id;
    return [h.displayName, h.note || h.name || h.id].filter(Boolean).join(' · ');
  };
  const count = document.getElementById('radio-count');
  if (count) count.textContent = `显示 ${rows.length} / ${radioStations.length} 个电台`;
  if (!rows.length) {
    host.innerHTML = `<div class="hint">${radioStations.length ? '没有匹配「' + esc(radioQuery) + '」的电台。' : '还没有电台，点「新增电台」添加。'}</div>`;
    return;
  }
  host.innerHTML = `<div class="table-wrap"><table style="min-width:980px"><thead><tr>
    <th style="width:180px">电台名称</th><th style="width:130px">状态</th><th>源站地址</th>
    <th style="width:200px">语音别名</th><th style="width:220px">授权主机</th><th style="width:200px">操作</th>
  </tr></thead><tbody>${rows.map(s => `<tr>
    <td>${esc(s.name)}</td>
    <td><span class="pill" style="${s.enabled === false ? 'opacity:.6' : ''}">${s.enabled === false ? '已停用' : '启用中'}</span></td>
    <td style="overflow-wrap:anywhere" class="mono">${esc(s.url)}</td>
    <td style="overflow-wrap:anywhere">${esc(s.aliases || '—')}</td>
    <td style="overflow-wrap:anywhere">${(s.grants || []).length ? (s.grants || []).map(hostLabel).map(esc).join('、') : '<span class="hint">未指定（所有主机语音可用）</span>'}</td>
    <td><button class="btn small" data-radio-edit="${esc(s.id)}" type="button">编辑</button>
      <button class="btn small" data-radio-preview="${esc(s.id)}" type="button">试听</button>
      <button class="btn small" data-radio-del="${esc(s.id)}" type="button">删除</button></td>
  </tr>`).join('')}</tbody></table></div>`;
}

async function loadRadioStations() {
  const data = await api('/api/admin/radio/stations');
  radioStations = (data && data.stations) || [];
  renderRadioList();
}

async function loadRadioHosts() {
  try {
    const data = await api('/api/admin/radio/hosts');
    radioHosts = (data && data.hosts) || [];
  } catch (_) { radioHosts = []; }
}

function radioGrantPicker(selected) {
  const chosen = new Set(selected || []);
  const q = { value: '' };
  const box = document.createElement('div');
  box.innerHTML = `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;align-items:center">
    <input type="search" data-radio-host-q placeholder="搜索主机名称 / id" style="flex:1;min-width:160px">
    <button type="button" class="btn small" data-radio-host-all>全选筛选结果</button>
    <button type="button" class="btn small" data-radio-host-none>取消筛选结果</button>
  </div><div data-radio-host-list style="max-height:220px;overflow:auto;display:grid;gap:6px"></div>`;
  const list = box.querySelector('[data-radio-host-list]');
  const input = box.querySelector('[data-radio-host-q]');
  const visible = () => radioHosts.filter(h => {
    const t = q.value.trim().toLowerCase();
    if (!t) return true;
    return [h.id, h.displayName, h.note, h.name].some(v => String(v || '').toLowerCase().includes(t));
  });
  const paint = () => {
    const rows = visible();
    list.innerHTML = rows.length ? rows.map(h => `<label style="display:flex;gap:8px;align-items:center">
      <input type="checkbox" value="${esc(h.id)}" ${chosen.has(h.id) ? 'checked' : ''}>
      <span>${esc([h.displayName, h.note || h.name || h.id].filter(Boolean).join(' · '))}</span></label>`).join('')
      : '<span class="hint">没有匹配的主机。语音授权留空表示所有主机可用。</span>';
  };
  input.addEventListener('input', () => { q.value = input.value; paint(); });
  box.querySelector('[data-radio-host-all]').addEventListener('click', () => { visible().forEach(h => chosen.add(h.id)); paint(); });
  box.querySelector('[data-radio-host-none]').addEventListener('click', () => { visible().forEach(h => chosen.delete(h.id)); paint(); });
  list.addEventListener('change', e => {
    const cb = e.target;
    if (cb && cb.matches('input[type=checkbox]')) { cb.checked ? chosen.add(cb.value) : chosen.delete(cb.value); }
  });
  paint();
  return { element: box, selected: () => [...chosen] };
}

async function editRadioStation(station) {
  const isNew = !station;
  const root = document.getElementById('radio-dialog-root') || (() => {
    const d = document.createElement('div'); d.id = 'radio-dialog-root'; document.body.appendChild(d); return d;
  })();
  let grants;
  root.innerHTML = `<div class="overlay">
    <div class="card dialog" role="dialog" aria-modal="true" aria-labelledby="radio-edit-title">
      <div class="dialog-head"><h3 id="radio-edit-title">${isNew ? '新增电台' : '编辑电台'}</h3><button class="icon-btn" type="button" data-close aria-label="关闭">×</button></div>
      <div class="dialog-body">
        <p class="hint">只填写你有合法播放权的公开电台源站地址。语音点播只按名称或别名匹配，不向设备下发网址。</p>
        <form data-radio-form>
          <div><label for="radio-name">电台名称 <span class="hint">必填</span></label><input id="radio-name" name="name" maxlength="80" required value="${esc(station ? station.name : '')}" style="width:100%"></div>
          <div><label for="radio-url">源站地址 <span class="hint">http/https 公网地址，内网地址会被拒绝</span></label><input id="radio-url" name="url" type="url" required value="${esc(station ? station.url : '')}" style="width:100%" placeholder="http://example.com/live.mp3"></div>
          <div><label for="radio-aliases">语音别名 <span class="hint">逗号分隔，用于「播放电台X」识别</span></label><input id="radio-aliases" name="aliases" maxlength="200" value="${esc(station ? station.aliases : '')}" style="width:100%"></div>
          <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" name="enabled" ${!station || station.enabled !== false ? 'checked' : ''}> 启用该电台</label>
          <div><label>语音授权主机 <span class="hint">留空=所有主机语音可用；勾选=仅这些主机</span></label><div data-radio-grants></div></div>
          <p data-error role="alert"></p>
        </form>
      </div>
      <div class="dialog-foot"><button class="btn" type="button" data-cancel>取消</button><button class="btn primary" type="button" data-save>${isNew ? '新增电台' : '保存修改'}</button></div>
    </div>
  </div>`;
  if (!radioHosts.length) await loadRadioHosts();
  grants = radioGrantPicker(station ? station.grants : []);
  root.querySelector('[data-radio-grants]').appendChild(grants.element);
  const close = () => { root.innerHTML = ''; };
  root.querySelector('[data-close]').addEventListener('click', close);
  root.querySelector('[data-cancel]').addEventListener('click', close);
  root.querySelector('.overlay').addEventListener('click', e => { if (e.target.classList.contains('overlay')) close(); });
  root.querySelector('[data-save]').addEventListener('click', async () => {
    const form = root.querySelector('[data-radio-form]');
    const err = root.querySelector('[data-error]');
    const body = { name: form.name.value.trim(), url: form.url.value.trim(), aliases: form.aliases.value.trim(),
      enabled: form.enabled.checked, grants: grants.selected() };
    if (station) body.id = station.id;
    try {
      await api('/api/admin/radio/station', { method: 'POST', body: JSON.stringify(body) });
      close(); await loadRadioStations(); toast(isNew ? '已新增电台' : '已保存修改');
    } catch (e) { err.textContent = e.message; }
  });
}

function stopRadioPreview() {
  if (radioPreviewAudio) { try { radioPreviewAudio.pause(); } catch (_) {} radioPreviewAudio = null; }
}

async function previewRadio(id) {
  stopRadioPreview();
  const st = radioStations.find(s => s.id === id);
  toast('试听 ' + (st ? st.name : '电台') + '…');
  try {
    const audio = new Audio('/api/admin/radio/preview?station=' + encodeURIComponent(id));
    radioPreviewAudio = audio;
    audio.play().catch(() => toast('浏览器阻止自动播放，请再点一次试听', 'err'));
  } catch (e) { toast(e.message, 'err'); }
}

function bindRadioOnce() {
  if (window.__radioBound) return;
  window.__radioBound = true;
  document.getElementById('radio-refresh')?.addEventListener('click', () => loadRadioStations().catch(e => toast(e.message, 'err')));
  document.getElementById('radio-add')?.addEventListener('click', () => editRadioStation(null).catch(e => toast(e.message, 'err')));
  document.getElementById('radio-search')?.addEventListener('input', e => { radioQuery = e.target.value || ''; renderRadioList(); });
  document.getElementById('radio-list')?.addEventListener('click', e => {
    const edit = e.target.closest('[data-radio-edit]');
    const del = e.target.closest('[data-radio-del]');
    const prev = e.target.closest('[data-radio-preview]');
    if (edit) {
      const st = radioStations.find(s => s.id === edit.dataset.radioEdit);
      if (st) editRadioStation(st).catch(err => toast(err.message, 'err'));
    } else if (del) {
      const id = del.dataset.radioDel;
      const st = radioStations.find(s => s.id === id);
      if (st && confirm('确认删除电台「' + st.name + '」？')) {
        api('/api/admin/radio/station/' + encodeURIComponent(id), { method: 'DELETE' })
          .then(() => { stopRadioPreview(); return loadRadioStations(); }).then(() => toast('已删除')).catch(err => toast(err.message, 'err'));
      }
    } else if (prev) {
      previewRadio(prev.dataset.radioPreview).catch(err => toast(err.message, 'err'));
    }
  });
}

window.loadRadio = function () {
  bindRadioOnce();
  return Promise.all([loadRadioStations(), loadRadioHosts()]).catch(e => toast(e.message, 'err'));
};
