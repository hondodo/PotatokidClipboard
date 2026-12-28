'use strict';
// 电台目录管理页：增删改、语音别名、按主机授权、试听、搜索过滤。
// 源站 URL 只在此维护、服务端做 SSRF 校验；语音只传电台名/别名。
let radioStations = [];
let radioHosts = [];
let radioQuery = '';
let radioPreviewAudio = null;

function radioVisibleStations() {
  const q = radioQuery.trim().toLowerCase();
  const mode = document.getElementById('radio-filter')?.value || '';
  return radioStations.filter(s => (!mode || (mode === 'abnormal' ? s.sourceType === 'linked' && s.linkState?.status !== 'ok' : (s.sourceType || 'manual') === mode)) &&
    [s.name, s.aliases, s.url, ...(s.linkState?.origins || []).map(o => o.file + ' ' + o.name), ...(s.grants || [])]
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
  </tr></thead><tbody>${rows.map(s => `<tr class="${s.sourceType === 'linked' && s.linkState?.status !== 'ok' ? (s.linkState?.status === 'unknown' ? 'radio-unknown' : 'radio-invalid') : ''}">
    <td>${esc(s.name)}</td>
    <td><span class="pill" style="${s.enabled === false ? 'opacity:.6' : ''}">${s.enabled === false ? '已停用' : '启用中'}</span></td>
    <td style="overflow-wrap:anywhere"><span class="pill">${s.sourceType === 'linked' ? '关联源' : '手动填写'}</span>
      <div class="radio-link-state">${esc(s.linkState?.message || '')}</div>
      ${(s.linkState?.origins || []).map(o => `<div class="hint">${esc(o.file)} → ${esc(o.name)}</div>`).join('')}
      <div class="mono">${esc(s.url)}</div></td>
    <td style="overflow-wrap:anywhere">${esc(s.aliases || '—')}</td>
    <td style="overflow-wrap:anywhere">${(s.grants || []).length ? (s.grants || []).map(hostLabel).map(esc).join('、') : '<span class="hint">未指定（所有主机语音可用）</span>'}</td>
    <td><button class="btn small" data-radio-edit="${esc(s.id)}" type="button">编辑</button>
      <button class="btn small" data-radio-preview="${esc(s.id)}" type="button" ${s.enabled === false || (s.sourceType === 'linked' && s.linkState?.status !== 'ok') ? 'disabled' : ''}>试听</button>
      ${s.sourceType === 'linked' ? `<button class="btn small" data-radio-relink="${esc(s.id)}" type="button">重新选源</button>` : ''}
      <button class="btn small" data-radio-toggle="${esc(s.id)}" type="button">${s.enabled === false ? '启用' : '禁用'}</button>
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
          <div><label for="radio-url">源站地址 <span class="hint">http/https 公网地址，内网地址会被拒绝</span></label><input id="radio-url" name="url" type="url" required ${station?.sourceType === 'linked' ? 'readonly' : ''} value="${esc(station ? station.url : '')}" style="width:100%" placeholder="http://example.com/live.mp3"></div>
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
    body.sourceType = station?.sourceType || 'manual';
    if (station) body.id = station.id;
    try {
      await api('/api/admin/radio/station', { method: 'POST', body: JSON.stringify(body) });
      close(); await loadRadioStations(); toast(isNew ? '已新增电台' : '已保存修改');
    } catch (e) { err.textContent = e.message; }
  });
}

async function pickRadioSources(station = null) {
  const data = await api('/api/admin/radio/sources');
  const sources = data.sources || [];
  const selected = new Set();
  const existing = new Set(radioStations.filter(s => s.sourceType === 'linked').map(s => s.url));
  const root = document.createElement('div');
  document.body.appendChild(root);
  root.innerHTML = `<div class="overlay"><div class="card dialog wide radio-picker-dialog" role="dialog" aria-modal="true" aria-labelledby="radio-pick-title">
    <div class="dialog-head"><h3 id="radio-pick-title">${station ? '重新选择源 · ' + esc(station.name) : '从已有列表添加'}</h3><button type="button" class="icon-btn" data-close>×</button></div>
    <div class="dialog-body"><p class="hint">按具体地址关联，不自动换源。原源被删除或排除后标红并阻止新播放。每条地址可单独试听；试听不等于设备端一定可达。</p>
      <div class="radio-picker-tools"><input type="search" data-query placeholder="搜索频道 / 地址 / 分组">
      <select data-file><option value="audio.m3u">广播电台 audio.m3u</option><option value="">全部列表</option>${[...new Set(sources.flatMap(s => s.origins.map(o => o.file)))].filter(f => f !== 'audio.m3u').map(f => `<option value="${esc(f)}">${esc(f)}</option>`).join('')}</select></div>
      ${station ? '' : '<div class="radio-picker-tools"><button type="button" class="btn small" data-all>全选筛选结果</button><button type="button" class="btn small" data-none>取消筛选结果</button></div>'}
      <div class="hint" data-count></div><div class="radio-preview-panel"><label>试听模式 <select data-preview-mode><option value="stream">连续直播（原链路）</option><option value="clip">短片段对照（约5秒，非连续直播）</option></select></label><div data-preview-status role="status" aria-live="polite">尚未试听</div><audio data-preview-player controls preload="none"></audio><details><summary>试听诊断日志</summary><button type="button" class="btn small" data-copy-diag>复制完整诊断</button><pre data-diag-log style="max-height:120px;overflow:auto;white-space:pre-wrap"></pre></details></div><div class="radio-source-list" data-sources></div><p role="alert" data-error></p>
    </div><div class="dialog-foot"><button type="button" class="btn" data-stop>停止试听</button><button type="button" class="btn" data-close>取消</button><button type="button" class="btn primary" data-save>${station ? '保存关联' : '添加所选源'}</button></div>
  </div></div>`;
  const list = root.querySelector('[data-sources]');
  const player = root.querySelector('[data-preview-player]');
  const status = root.querySelector('[data-preview-status]');
  let playingId = '', previewTimer;
  let traceId = '', traceStart = 0, lastProgress = 0, traceEvents = [], pendingEvents = [], traceLimit = 0, traceGeneration = 0;
  let receiveProbe = null, clipObjectUrl = '';
  async function loadPreviewClip(url, generation) {
    const controller = new AbortController(); receiveProbe = controller;
    const timer = setTimeout(() => controller.abort(), 20000);
    const parts = []; let bytes = 0;
    traceEvent('clip_request', '有限片段对照，最多20秒或约64KB');
    try {
      const response = await fetch(url + '&probe=clip', { signal: controller.signal, cache: 'no-store' });
      if (generation !== traceGeneration) return false;
      traceEvent('clip_headers', 'HTTP ' + response.status);
      if (!response.ok || !response.body) throw new Error('片段请求失败 HTTP ' + response.status);
      const reader = response.body.getReader();
      while (bytes < 65536) {
        const result = await reader.read();
        if (generation !== traceGeneration) return false;
        if (result.done) break;
        parts.push(result.value); bytes += result.value.byteLength;
        if (parts.length === 1) traceEvent('clip_first_bytes', 'bytes=' + bytes);
      }
      await reader.cancel();
      if (!bytes) throw new Error('没有收到音频数据');
      if (generation !== traceGeneration) return false;
      clipObjectUrl = URL.createObjectURL(new Blob(parts, { type: 'audio/mpeg' }));
      player.src = clipObjectUrl;
      traceEvent('clip_ready', 'bytes=' + bytes);
      return true;
    } finally {
      clearTimeout(timer); controller.abort();
      if (receiveProbe === controller) receiveProbe = null;
    }
  }
  async function probeReceive(url, generation) {
    const controller = new AbortController();
    receiveProbe = controller;
    const timer = setTimeout(() => controller.abort(), 20000);
    let bytes = 0, chunks = 0, got16 = false;
    traceEvent('probe_start', '独立接收诊断，最多20秒或64KB，不代表播放器请求');
    try {
      const response = await fetch(url + '&probe=1', { signal: controller.signal, cache: 'no-store' });
      if (generation !== traceGeneration) return;
      traceEvent('probe_headers', `HTTP ${response.status} type=${response.headers.get('content-type')}`);
      if (!response.ok || !response.body) throw new Error('诊断响应异常 HTTP ' + response.status);
      const reader = response.body.getReader();
      while (bytes < 65536) {
        const result = await reader.read();
        if (generation !== traceGeneration) return;
        if (result.done) { traceEvent('probe_eof', 'bytes=' + bytes); break; }
        bytes += result.value.byteLength; chunks++;
        if (chunks <= 5) traceEvent(chunks === 1 ? 'probe_first_bytes' : 'probe_chunk', `chunk=${chunks} bytes=${bytes}`);
        if (!got16 && bytes >= 16384) { got16 = true; traceEvent('probe_16KB', 'bytes=' + bytes); }
        if (bytes >= 65536) traceEvent('probe_64KB', 'bytes=' + bytes);
      }
      await reader.cancel();
    } catch (error) {
      if (generation === traceGeneration) traceEvent(error.name === 'AbortError' ? 'probe_timeout' : 'probe_error', `bytes=${bytes} ${error.name}: ${error.message}`);
    } finally {
      clearTimeout(timer); controller.abort();
      if (receiveProbe === controller) receiveProbe = null;
      if (generation === traceGeneration) traceEvent('probe_finished', 'bytes=' + bytes);
    }
  }
  const diagBox = root.querySelector('[data-diag-log]');
  const flushTrace = () => {
    if (!traceId || !pendingEvents.length) return;
    const events = pendingEvents.splice(0, 20);
    fetch('/api/admin/radio/diagnostics/' + traceId, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events }), keepalive: true })
      .then(r => { if (!r.ok) diagBox.textContent += '\n日志上传失败 HTTP ' + r.status; }).catch(() => { diagBox.textContent += '\n日志上传失败，请复制诊断'; });
  };
  const traceEvent = (event, message = '') => {
    if (!traceId || traceLimit++ >= 180) return;
    const buffered = [];
    for (let i = 0; i < player.buffered.length; i++) buffered.push([player.buffered.start(i).toFixed(2), player.buffered.end(i).toFixed(2)].join('-'));
    const row = { event, elapsedMs: Math.round(performance.now() - traceStart), currentTime: Number(player.currentTime.toFixed(3)), readyState: player.readyState, networkState: player.networkState, paused: player.paused, muted: player.muted, volume: player.volume, buffered: buffered.join(','), message };
    traceEvents.push(row); pendingEvents.push(row);
    diagBox.textContent = '试听编号：' + traceId + '\n' + traceEvents.map(e => `+${e.elapsedMs}ms ${e.event} t=${e.currentTime} ready=${e.readyState} net=${e.networkState} buffer=${e.buffered} ${e.message}`).join('\n');
    flushTrace();
  };
  for (const event of ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'waiting', 'stalled', 'pause', 'ended', 'error', 'abort', 'emptied']) {
    player.addEventListener(event, () => traceEvent(event, event === 'error' ? `code=${player.error?.code} ${player.error?.message || ''}` : ''));
  }
  player.addEventListener('timeupdate', () => {
    if (player.currentTime > 0 && (!lastProgress || performance.now() - lastProgress > 5000)) {
      traceEvent(lastProgress ? 'playback_progress' : 'first_time_advance'); lastProgress = performance.now();
      clearPreviewTimer();
      if (!player.paused) updatePreview('正在播放 · 播放时间已推进');
    }
  });
  root.querySelector('[data-copy-diag]').addEventListener('click', async () => {
    try {
      const server = traceId ? await api('/api/admin/radio/diagnostics/' + traceId) : {};
      await navigator.clipboard.writeText(JSON.stringify({ traceId, client: traceEvents, server }, null, 2));
      toast('诊断已复制');
    } catch (e) { toast('复制失败，可手动复制下方日志：' + e.message, 'err'); }
  });
  const updatePreview = text => {
    status.textContent = text;
    list.querySelectorAll('[data-listen]').forEach(b => {
      b.textContent = b.dataset.listen === playingId ? '重新试听' : '试听此源';
      b.closest('.radio-source-row').classList.toggle('radio-source-current', b.dataset.listen === playingId);
    });
  };
  const clearPreviewTimer = () => { clearTimeout(previewTimer); };
  player.addEventListener('playing', () => { clearPreviewTimer(); updatePreview('正在播放 · ' + (sources.find(s => s.id === playingId)?.origins[0].name || '')); });
  player.addEventListener('waiting', () => { if (playingId) updatePreview('正在缓冲，等待音频…'); });
  player.addEventListener('pause', () => { if (playingId) updatePreview('试听已暂停，可点击播放器继续'); });
  player.addEventListener('error', () => {
    clearPreviewTimer();
    if (!playingId) return;
    const code = player.error?.code;
    updatePreview('试听失败：' + ({ 1: '请求已中止', 2: '网络请求失败', 3: '浏览器无法解码音频', 4: '浏览器不支持此音频，或试听接口返回异常' }[code] || '未知音频错误') + `（代码 ${code || '未知'}）`);
  });
  const visible = () => {
    const q = root.querySelector('[data-query]').value.trim().toLowerCase();
    const file = root.querySelector('[data-file]').value;
    return sources.filter(s => (!file || s.origins.some(o => o.file === file)) && (!q || [s.url, ...s.origins.map(o => o.name + ' ' + o.group)].join(' ').toLowerCase().includes(q)));
  };
  const allowed = s => s.selectable && (station || !existing.has(s.url));
  const paint = () => {
    const rows = visible();
    root.querySelector('[data-count]').textContent = `显示 ${rows.length} 条源，已选 ${selected.size} 条`;
    list.innerHTML = rows.length ? rows.map(s => `<div class="radio-source-row"><label><input type="${station ? 'radio' : 'checkbox'}" name="radio-source" value="${esc(s.id)}" ${selected.has(s.id) ? 'checked' : ''} ${allowed(s) ? '' : 'disabled'}>
      ${esc(s.origins.map(o => o.name).filter((n, i, a) => a.indexOf(n) === i).join(' / '))}</label>
      <div class="hint">${s.origins.map(o => esc(o.file + (o.group ? ' · ' + o.group : ''))).join(' / ')}${existing.has(s.url) ? ' · 已关联' : ''}</div>
      <div class="mono">${esc(s.url)}</div><div class="hint">${esc(s.reason || '有效列表中的源 · 未检测网络')}</div>
      <button type="button" class="btn small" data-listen="${esc(s.id)}" ${s.selectable ? '' : 'disabled'}>试听此源</button></div>`).join('') : '<p class="hint">没有匹配的源，请切换列表或搜索条件。</p>';
  };
  const stop = () => { traceEvent('user_stop'); flushTrace(); traceGeneration++; if (receiveProbe) receiveProbe.abort(); clearPreviewTimer(); playingId = ''; stopRadioPreview(); if (clipObjectUrl) { URL.revokeObjectURL(clipObjectUrl); clipObjectUrl = ''; } updatePreview('试听已停止'); };
  const close = () => { stop(); root.remove(); };
  root.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', close));
  root.querySelector('[data-stop]').addEventListener('click', stop);
  root.querySelector('[data-query]').addEventListener('input', paint);
  root.querySelector('[data-file]').addEventListener('change', paint);
  root.querySelector('[data-all]')?.addEventListener('click', () => { visible().filter(allowed).forEach(s => selected.add(s.id)); paint(); });
  root.querySelector('[data-none]')?.addEventListener('click', () => { visible().forEach(s => selected.delete(s.id)); paint(); });
  list.addEventListener('change', e => {
    if (!e.target.matches('input')) return;
    if (station) selected.clear();
    e.target.checked ? selected.add(e.target.value) : selected.delete(e.target.value);
    paint();
  });
  list.addEventListener('click', async e => {
    const b = e.target.closest('[data-listen]');
    if (!b) return;
    stop();
    playingId = b.dataset.listen;
    const id = playingId;
    const generation = traceGeneration;
    const clickedAt = performance.now();
    updatePreview('正在建立试听诊断…');
    try {
      const data = await api('/api/admin/radio/diagnostics', { method: 'POST', body: JSON.stringify({}) });
      if (generation !== traceGeneration) return;
      traceId = data.traceId; traceStart = clickedAt; traceEvents = []; pendingEvents = []; lastProgress = 0; traceLimit = 0;
      traceEvent('click', 'sourceId=' + id);
    } catch (e) { if (generation === traceGeneration) updatePreview('诊断初始化失败：' + e.message); return; }
    root.querySelector('[data-error]').textContent = '';
    radioPreviewAudio = player;
    const streamUrl = '/api/admin/radio/source-preview?id=' + encodeURIComponent(id) + '&trace=' + traceId;
    const clipMode = root.querySelector('[data-preview-mode]').value === 'clip';
    traceEvent('preview_mode', clipMode ? 'finite_clip' : 'continuous_stream');
    if (clipMode) {
      updatePreview('正在获取短片段对照…');
      try { if (!await loadPreviewClip(streamUrl, generation)) return; }
      catch (error) {
        if (generation === traceGeneration) { traceEvent('clip_failed', error.message); updatePreview('片段对照失败：' + error.message); }
        return;
      }
    } else player.src = streamUrl;
    traceEvent('src_assigned');
    updatePreview('正在连接 · ' + sources.find(s => s.id === id).origins[0].name);
    previewTimer = setTimeout(() => {
      if (playingId === id) updatePreview('连接超过 15 秒仍未开始播放，可重试或选择其他源');
    }, 15000);
    traceEvent('play_called');
    if (!clipMode) probeReceive(player.src, generation);
    player.play().then(() => { if (generation === traceGeneration) traceEvent('play_resolved'); }).catch(error => {
      if (generation !== traceGeneration) return;
      traceEvent('play_rejected', error.name + ': ' + error.message);
      if (playingId !== id || error.name === 'AbortError') return;
      clearPreviewTimer();
      updatePreview(error.name === 'NotAllowedError' ? '浏览器阻止播放，请点击上方播放器的播放按钮' : `试听失败：${error.name} · ${error.message}`);
    });
  });
  root.querySelector('[data-save]').addEventListener('click', async e => {
    const err = root.querySelector('[data-error]');
    if (!selected.size) { err.textContent = '请先选择具体源。'; return; }
    e.target.disabled = true;
    let saved = 0;
    try {
      for (const id of [...selected]) {
        const s = sources.find(r => r.id === id);
        const body = station ? { ...station, url: s.url, sourceType: 'linked' } : { name: s.origins[0].name, url: s.url, sourceType: 'linked', enabled: true, aliases: '', grants: [] };
        await api('/api/admin/radio/station', { method: 'POST', body: JSON.stringify(body) });
        selected.delete(id); existing.add(s.url); saved++;
      }
      close(); await loadRadioStations(); toast(station ? '已重新关联源' : `已添加 ${saved} 条源，可在编辑中设置别名和授权主机`);
    } catch (error) {
      err.textContent = `本次已保存 ${saved} 条；其余未保存：${error.message}`;
      paint(); await loadRadioStations().catch(() => {});
    } finally { e.target.disabled = false; }
  });
  paint();
}

function stopRadioPreview() {
  if (radioPreviewAudio) {
    const audio = radioPreviewAudio; radioPreviewAudio = null;
    try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (_) {}
  }
}

async function previewRadio(id) {
  stopRadioPreview();
  const st = radioStations.find(s => s.id === id);
  document.getElementById('radio-list-preview')?.remove();
  const root = document.createElement('div'); root.id = 'radio-list-preview';
  root.innerHTML = `<div class="overlay"><div class="card dialog" role="dialog" aria-modal="true" aria-labelledby="radio-list-preview-title">
    <div class="dialog-head"><h3 id="radio-list-preview-title">试听 · ${esc(st?.name || '电台')}</h3><button type="button" class="icon-btn" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body"><p data-status role="status">正在连接…</p><audio controls preload="none" style="width:100%"></audio>
      <div class="radio-preview-sub" data-subtitle-wrap><div class="hint" data-subtitle-hint>正在获取字幕…</div><div data-subtitle-text class="radio-preview-subtext" aria-live="polite"></div></div>
      <p class="hint">这是本机浏览器试听，不是设备播放。停止或关闭将断开试听请求。</p></div>
    <div class="dialog-foot"><button type="button" class="btn" data-stop>停止试听</button><button type="button" class="btn" data-retry>重新试听</button><button type="button" class="btn" data-close>关闭</button></div>
  </div></div>`;
  document.body.appendChild(root);
  const audio = root.querySelector('audio'), status = root.querySelector('[data-status]');
  const subHint = root.querySelector('[data-subtitle-hint]'), subText = root.querySelector('[data-subtitle-text]');
  let active = false, subTimer = null, subSeq = 0, subInFlight = false;
  const stopSubtitlePoll = () => { if (subTimer) { clearInterval(subTimer); subTimer = null; } };
  const pollSubtitle = async () => {
    if (!active || subInFlight) return;
    subInFlight = true;
    try {
      const data = await api('/api/admin/radio/preview-subtitle?station=' + encodeURIComponent(id));
      if (!active) return;
      if (!data.enabled) { subHint.textContent = '字幕未开启（上方「播放时生成字幕」打开后这里会自动出现字幕）'; subText.textContent = ''; subSeq = 0; return; }
      const text = data.text || '';
      subHint.textContent = text ? ('实时字幕（' + (data.debounce ? '防抖开' : '防抖关') + ' · 第 ' + (data.seq || 0) + ' 版）') : '正在识别，稍候…';
      if ((data.seq || 0) !== subSeq || text !== subText.textContent) { subSeq = data.seq || 0; subText.textContent = text; }
    } catch (_) {
      if (active) subHint.textContent = '字幕获取失败（不影响试听声音）';
    } finally { subInFlight = false; }
  };
  const stop = () => { active = false; stopSubtitlePoll(); if (radioPreviewAudio === audio) stopRadioPreview(); status.textContent = '试听已停止'; };
  const close = () => { stop(); root.remove(); };
  root.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', close));
  root.querySelector('[data-stop]').addEventListener('click', stop);
  root.querySelector('[data-retry]').addEventListener('click', start);
  root.querySelector('.overlay').addEventListener('click', e => { if (e.target.classList.contains('overlay')) close(); });
  for (const [event, text] of [['playing','正在播放'],['waiting','正在缓冲…'],['stalled','数据接收停滞，等待恢复…'],['pause','已暂停'],['ended','播放已结束']]) {
    audio.addEventListener(event, () => { if (active) status.textContent = text; });
  }
  audio.addEventListener('error', () => { if (active) status.textContent = `试听失败：代码 ${audio.error?.code || '未知'} ${audio.error?.message || ''}`; });
  function start() {
    stopRadioPreview(); stopSubtitlePoll(); active = true; radioPreviewAudio = audio;
    subSeq = 0; subText.textContent = ''; subHint.textContent = '正在获取字幕…';
    status.textContent = '正在连接…';
    audio.src = '/api/admin/radio/preview?station=' + encodeURIComponent(id);
    audio.play().catch(e => { if (active && e.name !== 'AbortError') status.textContent = `未能开始播放：${e.name} ${e.message}`; });
    pollSubtitle();
    subTimer = setInterval(pollSubtitle, 1200);
  }
  start();
}

async function loadRadioSettings() {
  const box = document.getElementById('radio-subtitle');
  const debounce = document.getElementById('radio-subtitle-debounce');
  const data = await api('/api/admin/radio/settings');
  if (box) box.checked = !!(data && data.subtitle);
  if (debounce) debounce.checked = !!(data && data.subtitleDebounce);
}

function bindRadioOnce() {
  if (window.__radioBound) return;
  window.__radioBound = true;
  document.getElementById('radio-refresh')?.addEventListener('click', () => loadRadioStations().catch(e => toast(e.message, 'err')));
  document.getElementById('radio-subtitle')?.addEventListener('change', e => {
    const on = !!e.target.checked;
    api('/api/admin/radio/settings', { method: 'POST', body: JSON.stringify({ subtitle: on }) })
      .then(() => toast(on ? '已开启电台字幕' : '已关闭电台字幕'))
      .catch(err => { e.target.checked = !on; toast(err.message, 'err'); });
  });
  document.getElementById('radio-subtitle-debounce')?.addEventListener('change', e => {
    const on = !!e.target.checked;
    api('/api/admin/radio/settings', { method: 'POST', body: JSON.stringify({ subtitleDebounce: on }) })
      .then(() => toast(on ? '已开启字幕防抖' : '已关闭字幕防抖'))
      .catch(err => { e.target.checked = !on; toast(err.message, 'err'); });
  });
  document.getElementById('radio-add')?.addEventListener('click', () => pickRadioSources().catch(e => toast(e.message, 'err')));
  document.getElementById('radio-manual')?.addEventListener('click', () => editRadioStation(null).catch(e => toast(e.message, 'err')));
  document.getElementById('radio-filter')?.addEventListener('change', renderRadioList);
  document.getElementById('radio-search')?.addEventListener('input', e => { radioQuery = e.target.value || ''; renderRadioList(); });
  document.getElementById('radio-list')?.addEventListener('click', e => {
    const relink = e.target.closest('[data-radio-relink]');
    const toggle = e.target.closest('[data-radio-toggle]');
    if (relink) { pickRadioSources(radioStations.find(s => s.id === relink.dataset.radioRelink)).catch(err => toast(err.message, 'err')); return; }
    if (toggle) {
      const st = radioStations.find(s => s.id === toggle.dataset.radioToggle);
      if (st) api('/api/admin/radio/station', { method: 'POST', body: JSON.stringify({ ...st, enabled: st.enabled === false }) })
        .then(() => { stopRadioPreview(); return loadRadioStations(); }).catch(err => toast(err.message, 'err'));
      return;
    }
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
  return Promise.all([loadRadioStations(), loadRadioHosts(), loadRadioSettings()]).catch(e => toast(e.message, 'err'));
};
