'use strict';
// 微信推送配置页：企业微信自建应用凭证、家人接收人、ESP 主机映射、测试发送与推送记录。
// 所有 POST 必须 JSON.stringify（后台 api() 不自动序列化 body）。
let wecomCfg = null;
let wecomBound = false;

function wecomFormPayload() {
  const cfg = wecomCfg || {};
  return {
    enabled: !!document.getElementById('wc-enabled')?.checked,
    corpId: document.getElementById('wc-corp')?.value.trim() || '',
    agentId: document.getElementById('wc-agent')?.value.trim() || '',
    secret: document.getElementById('wc-secret')?.value.trim() || '',
    token: document.getElementById('wc-token')?.value.trim() || cfg.token || '',
    encodingAesKey: document.getElementById('wc-aeskey')?.value.trim() || cfg.encodingAesKey || '',
    recipients: Array.isArray(cfg.recipients) ? cfg.recipients : [],
    targets: cfg.targets || {},
  };
}

function wecomRecipientOptions(selected, allowEmpty = true) {
  const list = (wecomCfg && wecomCfg.recipients) || [];
  return (allowEmpty ? '<option value="">不推送</option>' : '')
    + list.map((r) => `<option value="${esc(r.id)}" ${r.id === selected ? 'selected' : ''}>${esc(r.name)}（${esc(r.userId)}）</option>`).join('');
}

function renderWecomRecipients() {
  const host = document.getElementById('wc-recipients');
  if (!host) return;
  const list = (wecomCfg && wecomCfg.recipients) || [];
  if (!list.length) {
    host.innerHTML = '<div class="hint">还没有接收人，点「新增接收人」填写家人的企微 UserID。</div>';
  } else {
    host.innerHTML = `<div class="table-wrap"><table style="min-width:720px"><thead><tr>
      <th style="width:120px">编号</th><th style="width:180px">姓名</th><th>企微 UserID</th><th style="width:160px">操作</th>
    </tr></thead><tbody>${list.map((r) => `<tr>
      <td class="mono">${esc(r.id)}</td>
      <td>${esc(r.name)}</td>
      <td style="overflow-wrap:anywhere" class="mono">${esc(r.userId)}</td>
      <td><button class="btn small" type="button" data-wc-edit-rec="${esc(r.id)}">编辑</button>
        <button class="btn small danger" type="button" data-wc-del-rec="${esc(r.id)}">删除</button></td>
    </tr>`).join('')}</tbody></table></div>`;
  }
  const testSel = document.getElementById('wc-test-recipient');
  if (testSel) {
    const prev = testSel.value;
    testSel.innerHTML = list.length
      ? list.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')
      : '<option value="">请先新增接收人</option>';
    if (list.some((r) => r.id === prev)) testSel.value = prev;
  }
}

function renderWecomTargets() {
  const host = document.getElementById('wc-targets');
  if (!host) return;
  const machines = ((state.overview && state.overview.machines) || []).filter((m) => m.platform === 'esp32');
  if (!machines.length) {
    host.innerHTML = '<div class="hint">未读到 ESP 主机，请稍后点「重新加载」。</div>';
    return;
  }
  const targets = (wecomCfg && wecomCfg.targets) || {};
  const links = (wecomCfg && wecomCfg.pageLinks) || {};
  host.innerHTML = `<div class="table-wrap"><table style="min-width:920px"><thead><tr>
    <th style="width:180px">主机名称</th><th style="width:180px">设备 ID</th><th style="width:80px">角色</th><th style="width:160px">留言推送给</th><th>留言页短链</th>
  </tr></thead><tbody>${machines.map((m) => `<tr>
    <td>${esc(m.displayName || m.name || m.id)}</td>
    <td class="mono" style="overflow-wrap:anywhere">${esc(m.id)}</td>
    <td>${esc(m.role === 'slave' ? '从机' : '主机')}</td>
    <td><select class="btn small" data-wc-target="${esc(m.id)}" style="max-width:100%">${wecomRecipientOptions(targets[m.id] || '')}</select></td>
    <td class="mono" style="overflow-wrap:anywhere">${links[m.id] ? `<a href="${esc(links[m.id])}" target="_blank" rel="noopener">${esc(links[m.id])}</a>` : '—'}</td>
  </tr>`).join('')}</tbody></table></div>`;
}

function renderWecomLogs() {
  const host = document.getElementById('wc-logs');
  if (!host) return;
  const logs = (wecomCfg && wecomCfg.logs) || [];
  if (!logs.length) {
    host.innerHTML = '<div class="hint">暂无推送记录。</div>';
    return;
  }
  const kindText = { sent: '已发送', error: '失败', verify: '验签' };
  host.innerHTML = `<div class="table-wrap"><table style="min-width:760px"><thead><tr>
    <th style="width:150px">时间</th><th style="width:90px">结果</th><th style="width:110px">场景</th><th>详情</th>
  </tr></thead><tbody>${logs.map((l) => {
    const detail = [l.error, l.userId, l.msgid ? `msgid=${l.msgid}` : '', l.ok === false ? '签名校验失败' : '']
      .filter(Boolean).join(' · ') || (l.ok ? '通过' : '—');
    return `<tr>
      <td>${esc(new Date(l.at).toLocaleString('zh-CN', { hour12: false }))}</td>
      <td><span class="pill">${esc(kindText[l.kind] || l.kind)}</span></td>
      <td>${esc(l.label || '—')}</td>
      <td style="overflow-wrap:anywhere">${esc(detail)}</td>
    </tr>`;
  }).join('')}</tbody></table></div>`;
}

async function loadWecom() {
  try {
    if (!state.overview) await loadOverview(false);
    const data = await api('/api/admin/wecom/config');
    wecomCfg = data || {};
    const set = (id, value) => { const el = document.getElementById(id); if (el) el.value = value || ''; };
    const enabled = document.getElementById('wc-enabled');
    if (enabled) enabled.checked = wecomCfg.enabled === true;
    set('wc-corp', wecomCfg.corpId);
    set('wc-agent', wecomCfg.agentId);
    set('wc-secret', '');
    set('wc-token', wecomCfg.token);
    set('wc-aeskey', wecomCfg.encodingAesKey);
    const sec = document.getElementById('wc-secret-status');
    if (sec) sec.textContent = wecomCfg.hasSecret ? `已保存 Secret：${wecomCfg.secretMasked || '****'}（留空保存不修改）` : '尚未保存 Secret';
    const status = document.getElementById('wc-status');
    if (status) status.textContent = wecomCfg.enabled ? '推送已启用' : '推送未启用（保存勾选「启用微信推送」后生效）';
    renderWecomRecipients();
    renderWecomTargets();
    renderWecomLogs();
  } catch (e) {
    toast('加载微信推送配置失败：' + e.message, 'err');
  }
}

async function saveWecomConfig() {
  const payload = wecomFormPayload();
  if (payload.enabled && (!payload.corpId || !payload.agentId)) {
    toast('启用推送前需填写企业 ID 与 AgentID', 'err');
    return;
  }
  try {
    await api('/api/admin/wecom/config', { method: 'POST', body: JSON.stringify(payload) });
    toast('已保存微信推送配置');
    await loadWecom();
  } catch (e) {
    toast('保存失败：' + e.message, 'err');
  }
}

async function editWecomRecipient(recipient) {
  const isNew = !recipient;
  const root = document.createElement('div');
  root.id = 'wecom-recipient-dialog-root';
  document.body.appendChild(root);
  const nextId = () => {
    const used = new Set(((wecomCfg && wecomCfg.recipients) || []).map((r) => r.id));
    for (let i = 1; i <= 99; i++) if (!used.has('r' + i)) return 'r' + i;
    return 'r' + Date.now();
  };
  root.innerHTML = `<div class="overlay">
    <div class="card dialog" role="dialog" aria-modal="true" aria-labelledby="wc-rec-title">
      <div class="dialog-head"><h3 id="wc-rec-title">${isNew ? '新增接收人' : '编辑接收人'}</h3><button class="icon-btn" type="button" data-close aria-label="关闭">×</button></div>
      <div class="dialog-body">
        <p class="hint">UserID 是企业微信通讯录成员详情里的「账号」，大小写敏感；可用作后续「1-A、2-B、3-C」拨号选人。</p>
        <form data-wc-rec-form>
          <div class="esp-field-row"><label for="wc-rec-id">编号</label>
            <input id="wc-rec-id" name="id" type="text" maxlength="40" required value="${esc(recipient ? recipient.id : nextId())}" ${isNew ? '' : 'readonly'}>
          </div>
          <div class="esp-field-row"><label for="wc-rec-name">姓名</label>
            <input id="wc-rec-name" name="name" type="text" maxlength="40" required value="${esc(recipient ? recipient.name : '')}" placeholder="例如：妈妈">
          </div>
          <div class="esp-field-row"><label for="wc-rec-userid">UserID</label>
            <input id="wc-rec-userid" name="userId" type="text" maxlength="64" required value="${esc(recipient ? recipient.userId : '')}" placeholder="企微成员账号">
          </div>
          <p data-error role="alert"></p>
        </form>
      </div>
      <div class="dialog-foot"><button class="btn" type="button" data-cancel>取消</button><button class="btn primary" type="button" data-save>${isNew ? '添加' : '保存修改'}</button></div>
    </div>
  </div>`;
  const close = () => root.remove();
  root.querySelector('[data-close]').addEventListener('click', close);
  root.querySelector('[data-cancel]').addEventListener('click', close);
  root.querySelector('.overlay').addEventListener('click', (e) => { if (e.target.classList.contains('overlay')) close(); });
  root.querySelector('[data-save]').addEventListener('click', async () => {
    const form = root.querySelector('[data-wc-rec-form]');
    const err = root.querySelector('[data-error]');
    const item = {
      id: form.id.value.trim(),
      name: form.name.value.trim(),
      userId: form.userId.value.trim(),
    };
    if (!item.name || !item.userId) { err.textContent = '姓名和 UserID 都要填写'; return; }
    const list = ((wecomCfg && wecomCfg.recipients) || []).slice();
    const idx = list.findIndex((r) => r.id === item.id);
    if (idx >= 0) list[idx] = item; else list.push(item);
    const payload = wecomFormPayload();
    payload.recipients = list;
    try {
      await api('/api/admin/wecom/config', { method: 'POST', body: JSON.stringify(payload) });
      close();
      toast(isNew ? '已添加接收人' : '已保存接收人');
      await loadWecom();
    } catch (e) { err.textContent = e.message; }
  });
}

async function saveWecomTargets() {
  const targets = {};
  document.querySelectorAll('[data-wc-target]').forEach((sel) => {
    if (sel.value) targets[sel.dataset.wcTarget] = sel.value;
  });
  const payload = wecomFormPayload();
  payload.targets = targets;
  try {
    await api('/api/admin/wecom/config', { method: 'POST', body: JSON.stringify(payload) });
    toast('已保存 ESP 主机映射');
    await loadWecom();
  } catch (e) {
    toast('保存失败：' + e.message, 'err');
  }
}

async function testWecomPush() {
  const recipientId = document.getElementById('wc-test-recipient')?.value || '';
  if (!recipientId) { toast('请先新增并选择接收人', 'err'); return; }
  try {
    await api('/api/admin/wecom/test', { method: 'POST', body: JSON.stringify({ recipientId }) });
    toast('测试消息已发送，请查看家人微信');
    await loadWecom();
  } catch (e) {
    toast('测试发送失败：' + e.message, 'err');
    await loadWecom().catch(() => {});
  }
}

function bindWecomOnce() {
  if (wecomBound) return;
  wecomBound = true;
  document.getElementById('wc-reload-btn')?.addEventListener('click', loadWecom);
  document.getElementById('wc-save')?.addEventListener('click', saveWecomConfig);
  document.getElementById('wc-test')?.addEventListener('click', testWecomPush);
  document.getElementById('wc-save-targets')?.addEventListener('click', saveWecomTargets);
  document.getElementById('wc-add-recipient')?.addEventListener('click', () => editWecomRecipient(null));
  document.getElementById('wc-recipients')?.addEventListener('click', (e) => {
    const edit = e.target.closest('[data-wc-edit-rec]');
    if (edit) {
      const item = ((wecomCfg && wecomCfg.recipients) || []).find((r) => r.id === edit.dataset.wcEditRec);
      if (item) editWecomRecipient(item);
      return;
    }
    const del = e.target.closest('[data-wc-del-rec]');
    if (del) {
      const id = del.dataset.wcDelRec;
      const item = ((wecomCfg && wecomCfg.recipients) || []).find((r) => r.id === id);
      if (!item || !confirm('确认删除接收人「' + item.name + '」？')) return;
      const payload = wecomFormPayload();
      payload.recipients = (payload.recipients || []).filter((r) => r.id !== id);
      for (const [k, v] of Object.entries(payload.targets || {})) if (v === id) delete payload.targets[k];
      api('/api/admin/wecom/config', { method: 'POST', body: JSON.stringify(payload) })
        .then(() => { toast('已删除接收人'); return loadWecom(); })
        .catch((err) => toast('删除失败：' + err.message, 'err'));
    }
  });
}
