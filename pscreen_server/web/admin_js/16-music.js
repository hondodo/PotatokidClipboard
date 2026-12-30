'use strict';
let musicLibrary = { tracks: [], playlists: [] };
let musicRadioStations = [];
let musicGrantsDirty = false;
let musicGrantsLoadSeq = 0;
let musicGrantsLoadedId = '';
let musicGrantSave = null;
function musicActionSummary(raw) {
  try {
    const c = JSON.parse(raw || '{}');
    const label = { next: '下一首 / 下一个电台', previous: '上一首 / 上一个电台', stop: '停止播放', pause: '暂停播放', resume: '继续播放' }[c.op];
    if (label) return c.source === 'radio' ? '电台 · ' + label : '音乐 · ' + label;
    if (c.op === 'toggle') {
      const prefix = c.source === 'radio' ? '电台 · 开始/停止' : '音乐 · 开始/暂停';
      if (!c.id) return prefix + ' · 未选择目标';
      const name = c.source === 'radio'
        ? (musicRadioStations.find(s => s.id === c.id) || {}).name
        : (c.source === 'track' ? musicLibrary.tracks : musicLibrary.playlists).find(t => t.id === c.id)?.name;
      // 电台名要等打开过编辑器才有缓存；没缓存时只显示动作，不写误导性的「未选择」。
      return name ? prefix + ' · ' + name : prefix;
    }
    if (c.source === 'radio') {
      const st = musicRadioStations.find(s => s.id === c.id);
      return '电台 · ' + (st ? st.name : '选择电台');
    }
    const item = (c.source === 'track' ? musicLibrary.tracks : musicLibrary.playlists).find(t => t.id === c.id);
    return '音乐 · ' + (item ? item.name : '选择歌曲/列表') + ' · ' + (c.order === 'shuffle' ? '随机' : '顺序') + ' · ' + ({ none: '不循环', one: '单曲循环', all: '列表循环' }[c.repeat] || '不循环');
  } catch (_) { return '配置音乐播放'; }
}
async function editMusicAction(spec, changed, opts = {}) {
  // 定时播放只能用「开始播放」；按键/手势才开放「开始/暂停」切换。
  const allowToggle = opts.allowToggle !== false;
  try {
    [musicLibrary, musicRadioStations] = await Promise.all([
      api('/api/admin/music'),
      api('/api/admin/radio/stations').then(d => (d && d.stations) || []).catch(() => []),
    ]);
  } catch (e) { toast(e.message, 'err'); return; }
  let c; try { c = JSON.parse(spec.param || '{}'); } catch (_) { c = {}; }
  c = Object.assign({ op: allowToggle ? 'toggle' : 'play', source: 'playlist', id: '', order: 'sequential', repeat: 'none' }, c);
  // 老按键存的是 op='play'，按键侧一律按「开始/暂停」执行；打开编辑器时显示成新选项，
  // 用户点确定即完成迁移，不会再以为选了「开始播放」却按不出暂停。
  if (allowToggle && c.op === 'play') c.op = 'toggle';
  const overlay = document.createElement('div'); overlay.className = 'overlay'; overlay.style.zIndex = '10050'; document.body.appendChild(overlay);
  const render = () => {
    const options = (pairs, value) => pairs.map(([v, n]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(n)}</option>`).join('');
    overlay.innerHTML = `<div class="card dialog" role="dialog" aria-modal="true" aria-labelledby="music-action-title">
      <div class="dialog-head"><h3 id="music-action-title">本机音乐播放</h3><button class="icon-btn" type="button" data-cancel aria-label="关闭">×</button></div>
      <div class="dialog-body">
        <label>操作<select data-m="op">${options([...(allowToggle ? [['toggle','开始 / 暂停（电台为开始 / 停止）']] : [['play','开始播放']]),['pause','暂停播放'],['resume','继续播放'],['next','下一首 / 下一个电台'],['previous','上一首 / 上一个电台'],['stop','停止播放']], c.op)}</select></label>
        ${c.op === 'play' || c.op === 'toggle' ? `<label>来源<select data-m="source">${options([['track','指定歌曲'],['playlist','指定列表'],...(musicRadioStations.length ? [['radio','广播电台']] : [])],c.source)}</select></label>
        <label>${c.source === 'radio' ? '电台' : '歌曲或列表'}<select data-m="id"><option value="">请选择</option>${options((c.source === 'radio' ? musicRadioStations : c.source === 'track' ? musicLibrary.tracks : musicLibrary.playlists).map(t => [t.id,t.name]),c.id)}</select></label>
        ${c.source === 'playlist' ? `<label>顺序<select data-m="order">${options([['sequential','顺序'],['shuffle','随机']],c.order)}</select></label>` : ''}
        ${c.source !== 'radio' ? `<label>循环<select data-m="repeat">${options(c.source === 'track' ? [['none','不循环'],['one','单曲循环']] : [['none','不循环'],['one','单曲循环'],['all','列表循环']],c.repeat)}</select></label>` : ''}` : ''}
        <p class="hint">${c.op === 'toggle'
          ? (c.source === 'radio' ? '按一下开始这个电台，再按一下停止（正在放别的电台时也会先停下）；换台请另配「下一个电台 / 上一个电台」键。' : '按一下开始，再按一下暂停，再按继续；停止后下一次按下会从头播放。')
          : c.op === 'next' || c.op === 'previous'
            ? '电台上按此键会按后台「电台」列表顺序切换（到头循环）；音乐上则是上一首/下一首。'
            : '仅在按下此按钮的主机播放；按钮绑定不自动授予语音权限。'}保存后还需保存设备页面配置。</p>
      </div>
      <div class="dialog-foot"><button class="btn" data-cancel>取消</button><button class="btn primary" data-save>确定</button></div>
    </div>`;
    overlay.querySelectorAll('[data-cancel]').forEach(el => el.onclick = () => overlay.remove());
    overlay.querySelectorAll('[data-m]').forEach(el => el.onchange = () => { c[el.dataset.m] = el.value; if (el.dataset.m === 'source') { c.id = ''; c.order = 'sequential'; c.repeat = 'none'; } render(); });
    overlay.querySelector('[data-save]').onclick = () => {
      const withTarget = c.op === 'play' || c.op === 'toggle';
      if (withTarget && !c.id) { toast('请选择歌曲、列表或电台','err'); return; }
      spec.kind = 'music'; spec.action = 'music'; spec.entityId = ''; spec.param = JSON.stringify(withTarget ? c : { op: c.op });
      overlay.remove(); changed();
    };
  }; render();
}
async function editPlaybackSchedules(editId = '') {
  const overlay = document.createElement('div'); overlay.className = 'overlay'; document.body.appendChild(overlay);
  const spec = { param: '' };
  let editing = null;
  const overview = await api('/api/admin/overview');
  const hosts = (overview.machines || []).filter(m => /^esp/i.test(m.id || m.deviceId || '') && (m.role || m.espCfg?.role) !== 'slave');
  const render = async () => {
    try {
      const data = await api('/api/admin/playback-schedule');
      overlay.innerHTML = `<div class="card dialog wide" role="dialog" aria-modal="true"><div class="dialog-head"><h3>定时播放（北京时间）</h3><button class="icon-btn" data-close>×</button></div><div class="dialog-body">
      <p class="hint">设备忙时等待，超过两分钟不补播；需要 oled-9.16。限时停止仅作用于本次播放会话。</p>
      <label>名称<input data-name></label><label>目标主机<select data-device>${hosts.map(m => `<option value="${esc(m.id || m.deviceId)}">${esc(m.name || m.id || m.deviceId)}</option>`).join('')}</select></label>
      <label>日期 / 周计划起始日期<input type="date" data-date></label><label>时间<input type="time" data-time></label>
      <label>重复<select data-mode><option value="once">仅一次</option><option value="weekly">按周</option></select></label>
      <label>周期快捷<select data-preset><option value="">自定义</option><option value="1,2,3,4,5,6,0">每天</option><option value="1,2,3,4,5">工作日</option><option value="6,0">周末</option></select></label><label>星期（0周日，1周一…6周六，逗号分隔）<input data-days value="1,2,3,4,5"></label><label>间隔周数<input type="number" min="1" max="52" value="1" data-weeks></label>
      <label>动作<select data-action><option value="play">播放</option><option value="stop">停止音乐</option></select></label><button class="btn" data-target>选择歌曲/列表/电台</button><span data-summary></span>
      <label>播放分钟数（0不限制）<input type="number" min="0" max="1440" value="0" data-duration></label>
      <h4>已有任务</h4>${data.tasks.map(t => `<div><b>${esc(t.name)}</b> · ${esc(t.deviceId)} · ${esc(t.schedule.at)} · ${esc(t.origin)} · 下次${t.nextAt ? esc(new Date(t.nextAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })) : '无'} · ${t.enabled ? '启用' : '停用'} <button class="btn small" data-edit="${esc(t.id)}">编辑</button> <button class="btn small" data-toggle="${esc(t.id)}">${t.enabled ? '停用' : '启用'}</button> <button class="btn small" data-delete="${esc(t.id)}">删除</button></div>`).join('') || '<p>暂无任务</p>'}
      <h4>最近执行</h4>${data.runs.slice(-20).reverse().map(r => `<p>${esc(r.deviceId)} · ${esc(r.status)} · ${esc(r.reason || '')}</p>`).join('')}</div><div class="dialog-foot"><button class="btn" data-close>关闭</button><button class="btn primary" data-create>新建任务</button></div></div>`;
      overlay.querySelectorAll('[data-close]').forEach(b => b.onclick = () => overlay.remove());
      overlay.querySelector('[data-preset]').onchange = e => { if (e.target.value) { overlay.querySelector('[data-days]').value = e.target.value; overlay.querySelector('[data-mode]').value = 'weekly'; } };
      overlay.querySelector('[data-target]').onclick = () => editMusicAction(spec, () => { overlay.querySelector('[data-summary]').textContent = musicActionSummary(spec.param); }, { allowToggle: false });
      overlay.querySelectorAll('[data-toggle]').forEach(b => b.onclick = async () => { try { const t = data.tasks.find(t => t.id === b.dataset.toggle); await api('/api/admin/playback-schedule/' + t.id, { method: 'PUT', body: JSON.stringify({ enabled: !t.enabled }) }); await render(); } catch(e) { toast(e.message, 'err'); } });
      overlay.querySelectorAll('[data-delete]').forEach(b => b.onclick = async () => { if (!confirm('删除此任务？')) return; try { await api('/api/admin/playback-schedule/' + b.dataset.delete, { method: 'DELETE' }); await render(); } catch(e) { toast(e.message, 'err'); } });
      overlay.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
        editing = data.tasks.find(t => t.id === b.dataset.edit);
        const set = (key, value) => { overlay.querySelector('[data-' + key + ']').value = value; };
        set('name', editing.name); set('device', editing.deviceId); set('action', editing.action);
        set('date', editing.schedule.date || editing.schedule.anchorDate); set('time', editing.schedule.at);
        set('mode', editing.schedule.mode); set('days', (editing.schedule.days || [1,2,3,4,5]).join(','));
        set('weeks', editing.schedule.intervalWeeks || 1); set('duration', editing.durationMin);
        spec.param = JSON.stringify(editing.command || {});
        overlay.querySelector('[data-summary]').textContent = musicActionSummary(spec.param);
        overlay.querySelector('[data-create]').textContent = '保存修改';
      });
      overlay.querySelector('[data-create]').onclick = async () => {
        const value = key => overlay.querySelector('[data-' + key + ']').value;
        try {
          const mode = value('mode'), action = value('action');
          const schedule = mode === 'once' ? { mode, date: value('date'), at: value('time') } : { mode, anchorDate: value('date'), at: value('time'), days: value('days').split(',').map(Number), intervalWeeks: Number(value('weeks')) };
          await api('/api/admin/playback-schedule' + (editing ? '/' + editing.id : ''), { method: editing ? 'PUT' : 'POST', body: JSON.stringify({ name: value('name'), deviceId: value('device'), action, schedule, durationMin: action === 'play' ? Number(value('duration')) : 0, command: action === 'play' ? JSON.parse(spec.param || '{}') : null }) });
          editing = null;
          await render();
        } catch(e) { toast(e.message, 'err'); }
      };
    } catch(e) { toast(e.message, 'err'); overlay.remove(); }
  };
  await render();
  // 从「提醒与闹钟」页的播放定时卡片点「编辑」进来时，直接展开该任务的编辑态。
  if (editId) {
    const editBtn = overlay.querySelector(`[data-edit="${editId}"]`);
    if (editBtn) editBtn.click();
  }
}
async function refreshMusicLibrary() {
  musicLibrary = await api('/api/admin/music');
  const box = document.getElementById('music-library-content'); if (!box) return;
  box.innerHTML = `<button class="btn" id="music-schedules">管理定时播放</button><h4>歌曲</h4>${musicLibrary.tracks.map(t => `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0"><b>${esc(t.name)}</b><span>${esc(t.artist || '')}</span><span>${esc(t.album || '')}</span><span class="hint">${esc([...new Set(Object.values(t.metadataSources || {}).map(s => ({ tag: '音频标签', filename: '文件名推测', manual: '手动编辑', empty: '' }[s] || '')).filter(Boolean))].join(' / '))}</span><span>${esc((t.metadataWarnings || []).some(w => w.includes('乱码')) ? '字段可能乱码，点编辑查看' : (t.metadataWarnings || []).length ? '有导入提示 · 点编辑查看' : '')}</span>${t.hasLyric ? '<span title="已绑定 LRC 歌词，播放时屏上显示" style="color:var(--status-success)">♪ 歌词</span>' : ''}<span class="hint">${Math.round(t.durationMs / 1000)}秒</span><audio controls preload="none" src="/api/admin/music/audio/${t.id}" style="height:32px;max-width:260px"></audio><button class="btn small" data-track-screen="${t.id}">歌词屏预览</button><button class="btn small" data-track-edit="${t.id}">编辑</button><button class="btn small" data-track-lyric="${t.id}">${t.hasLyric ? '歌词' : '绑定歌词'}</button><button class="btn small" data-m-del="tracks/${t.id}">删除</button></div>`).join('') || '<p>尚未上传歌曲</p>'}
    <h4>播放列表</h4>${musicLibrary.playlists.map(p => `<div style="margin:8px 0"><b>${esc(p.name)}</b> · ${p.tracks.length}首 <button class="btn small" data-playlist-edit="${p.id}">编辑及排序</button> <button class="btn small" data-m-del="playlists/${p.id}">删除</button></div>`).join('') || '<p>尚无列表</p>'}`;
  box.querySelector('#music-schedules').onclick = () => editPlaybackSchedules();
  box.querySelectorAll('[data-m-del]').forEach(el => el.onclick = async () => {
    if (!confirm('确定从音乐库删除？相关列表或授权引用会移除，按钮失效后不会自动替换目标。')) return;
    try { await api('/api/admin/music/' + el.dataset.mDel, { method: 'DELETE' }); await refreshMusicLibrary(); } catch(e) { toast(e.message,'err'); }
  });
  box.querySelectorAll('[data-playlist-edit]').forEach(el => el.onclick = () => editMusicPlaylist(el.dataset.playlistEdit));
  box.querySelectorAll('[data-track-edit]').forEach(el => el.onclick = async () => {
    const t = musicLibrary.tracks.find(t => t.id === el.dataset.trackEdit);
    editMusicTrack(t);
  });
  box.querySelectorAll('[data-track-lyric]').forEach(el => el.onclick = () => {
    const t = musicLibrary.tracks.find(v => v.id === el.dataset.trackLyric);
    if (t) pickTrackLyric(t);
  });
  box.querySelectorAll('[data-track-screen]').forEach(el => el.onclick = () => {
    const t = musicLibrary.tracks.find(v => v.id === el.dataset.trackScreen);
    if (t) previewLyricScreen(t);
  });
  refreshLyricsSummary().catch(() => {});
}
function editMusicTrack(t) {
  const overlay = document.createElement('div'); overlay.className = 'overlay'; overlay.style.cssText = 'z-index:10050;display:flex;align-items:center;justify-content:center';
  const sourceName = s => ({tag:'来自音频标签',filename:'从文件名推测',manual:'手动编辑',empty:'未识别'}[s] || '未记录来源');
  const warnings = (t.metadataWarnings || []).map(w => w === '音频标签存在格式警告，请核对信息' ? '旧版导入记录：解析器报告格式提示，但未保存具体原因。这不代表歌曲名、歌手或专辑错误；信息正确时无需修改。' : w);
  overlay.innerHTML = `<div class="card dialog" role="dialog" aria-modal="true" aria-labelledby="music-edit-title" style="width:min(620px,92vw);max-height:85vh;overflow:auto;padding:24px"><h3 id="music-edit-title">编辑歌曲信息</h3><p class="hint">核对下面四项文字即可；修改不会改变音频文件或已有列表、授权及按钮引用。</p><form data-edit-form>${[['name','歌曲名称'],['artist','歌手'],['album','专辑'],['aliases','语音别名']].map(([key,label])=>`<div style="margin:14px 0"><label style="display:block" for="music-edit-${key}">${label} <span class="hint">${key==='aliases'?'用于语音点歌，可留空':esc(sourceName(t.metadataSources?.[key]))}</span></label><input id="music-edit-${key}" name="${key}" value="${esc(t[key] || '')}" maxlength="${key==='aliases'?200:80}" ${key==='name'?'required':''} style="width:100%;box-sizing:border-box"></div>`).join('')}<details ${warnings.some(w=>w.includes('乱码'))?'open':''}><summary>导入诊断（${warnings.length} 条）</summary>${warnings.length ? warnings.map(w=>`<p>${esc(w)}</p>`).join('') : '<p>没有记录到异常提示。</p>'}<p class="hint">格式提示是文件标签结构的解析信息，不等于文字错误，也不等于播放失败。</p></details><p data-error role="alert"></p><div style="display:flex;gap:12px;margin-top:20px"><button class="btn" type="button" data-close>取消</button><button class="btn primary" type="submit">保存歌曲信息</button></div></form></div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('[data-close]').onclick = () => overlay.remove();
  overlay.querySelector('[data-edit-form]').onsubmit = async e => {
    e.preventDefault(); const form = e.target, button = form.querySelector('[type="submit"]');
    const payload = Object.fromEntries(new FormData(form)); payload.name = payload.name.trim();
    if (!payload.name) { overlay.querySelector('[data-error]').textContent = '歌曲名称不能为空'; return; }
    button.disabled = true;
    try { await api('/api/admin/music/track/' + t.id, {method:'POST',body:JSON.stringify(payload)}); overlay.remove(); await refreshMusicLibrary(); }
    catch (err) { if (overlay.isConnected) overlay.querySelector('[data-error]').textContent = err.message; else toast(err.message,'err'); }
    finally { button.disabled = false; }
  };
  overlay.querySelector('[name="name"]').focus();
}
function musicPlaylistFilter(trackId, playlistIds, mode, membership) {
  if (!playlistIds || !playlistIds.length) return true;
  const own = membership && membership.get(trackId);
  const hit = !!own && playlistIds.some(id => own.has(id));
  return mode === 'exclude' ? !hit : hit;
}
function bindMusicBulkPicker(host, rows, changed, options = {}) {
  const playlists = Array.isArray(options.playlists)
    ? options.playlists.filter(p => p && p.id && p.id !== options.excludePlaylistId) : [];
  const search = document.createElement('input'); search.placeholder = options.searchPlaceholder || '搜索歌曲、歌手、专辑或列表';
  const toolbar = document.createElement('div'); toolbar.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin:10px 0';
  const count = document.createElement('span');
  const membership = new Map();
  playlists.forEach(p => (p.tracks || []).forEach(id => {
    if (!membership.has(id)) membership.set(id, new Set());
    membership.get(id).add(p.id);
  }));
  let mode = 'include', checkboxes = [];
  const picked = () => checkboxes.filter(box => box.checked).map(box => box.value);
  const update = () => {
    const ids = picked();
    const query = search.value.trim().toLocaleLowerCase();
    rows.forEach(row => {
      const trackId = row.querySelector('input').value;
      const ok = (!ids.length || musicPlaylistFilter(trackId, ids, mode, membership)) && row.textContent.toLocaleLowerCase().includes(query);
      row.hidden = !ok; row.style.display = row.hidden ? 'none' : 'flex';
    });
    count.textContent = `显示 ${rows.filter(r => !r.hidden).length} 项 / 已选 ${rows.filter(r => r.querySelector('input').checked).length} 项`;
  };
  if (playlists.length) {
    const bar = document.createElement('div'); bar.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;flex:1 0 100%';
    const label = document.createElement('span'); label.className = 'hint'; label.textContent = '按列表筛';
    const modeSelect = document.createElement('select'); modeSelect.className = 'btn small';
    modeSelect.style.cssText = 'flex:0 0 auto;width:auto';
    modeSelect.innerHTML = '<option value="include">只看</option><option value="exclude">排除</option>';
    modeSelect.value = mode; modeSelect.title = '只看所选列表 / 排除所选列表';
    modeSelect.onchange = () => { mode = modeSelect.value; update(); };
    const boxWrap = document.createElement('div'); boxWrap.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;align-items:center;max-height:96px;overflow:auto';
    checkboxes = playlists.map(p => {
      const item = document.createElement('label'); item.style.cssText = 'display:inline-flex;align-items:center;gap:4px;cursor:pointer'; item.title = '筛选列表：' + p.name;
      const box = document.createElement('input'); box.type = 'checkbox'; box.value = p.id; box.checked = false; box.dataset.listFilter = '1'; box.onchange = update;
      const name = document.createElement('span'); name.textContent = p.name;
      item.appendChild(box); item.appendChild(name); boxWrap.appendChild(item);
      return box;
    });
    bar.appendChild(label); bar.appendChild(modeSelect); bar.appendChild(boxWrap);
    toolbar.appendChild(bar);
  }
  toolbar.appendChild(search);
  for (const [label, checked] of [['全选筛选结果', true], ['取消筛选结果选择', false]]) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'btn small'; button.textContent = label;
    button.onclick = () => { rows.filter(r => !r.hidden).forEach(r => { r.querySelector('input').checked = checked; }); changed(); update(); };
    toolbar.appendChild(button);
  }
  toolbar.appendChild(count); host.prepend(toolbar); search.oninput = update;
  rows.forEach(r => r.querySelector('input').addEventListener('change', () => { changed(); update(); }));
  update();
}
async function editMusicPlaylist(id) {
  try { musicLibrary = await api('/api/admin/music'); } catch(e) { toast(e.message,'err'); return; }
  const old = musicLibrary.playlists.find(p => p.id === id);
  let name = old ? old.name : '', tracks = old ? old.tracks.slice() : [];
  const overlay = document.createElement('div'); overlay.className='overlay'; overlay.style.zIndex='10050'; document.body.appendChild(overlay);
  const render = (keepScroll = false) => {
    const prevBody = overlay.querySelector('.dialog-body');
    const prevTop = keepScroll && prevBody ? prevBody.scrollTop : 0;
    overlay.innerHTML = `<div class="card dialog wide" role="dialog" aria-modal="true" aria-labelledby="music-list-title">
      <div class="dialog-head"><h3 id="music-list-title">编辑播放列表</h3><button class="icon-btn" type="button" data-close aria-label="关闭">×</button></div>
      <div class="dialog-body">
        <label>列表名称<input data-name maxlength="80" value="${esc(name)}"></label>
        <p class="hint">已授权此列表的主机，下次启动播放时自动包含新增歌曲。</p>
        <div>${tracks.map((id,i) => `<div style="display:flex;gap:8px;align-items:center"><span>${i+1}. ${esc((musicLibrary.tracks.find(t=>t.id===id)||{}).name||'已删除')}</span><button class="btn small" data-up="${i}" ${i?'':'disabled'}>上移</button><button class="btn small" data-down="${i}" ${i<tracks.length-1?'':'disabled'}>下移</button><button class="btn small" data-remove="${i}">移出</button></div>`).join('')}</div>
        <div><h4>批量添加歌曲</h4><p class="hint" style="margin-top:4px">勾选后直接点「保存列表」即可；可先按列表筛出范围，再输入文字过滤，勾选会跨筛选保留</p></div>
        <div data-picker>${musicLibrary.tracks.filter(t=>!tracks.includes(t.id)).map(t=>`<label data-pick-row style="display:flex;align-items:center;gap:8px"><input type="checkbox" value="${t.id}" style="width:16px;flex:0 0 16px"><span>${esc([t.name,t.artist,t.album].filter(Boolean).join(' · '))}</span></label>`).join('')}</div>
        <button class="btn primary" type="button" data-add>将勾选歌曲加入列表</button>
      </div>
      <div class="dialog-foot"><button class="btn" data-close>取消</button><button class="btn primary" data-save>保存列表</button></div>
    </div>`;
    if (prevTop) { const nextBody = overlay.querySelector('.dialog-body'); if (nextBody) nextBody.scrollTop = prevTop; }
    overlay.querySelector('[data-name]').oninput=e=>name=e.target.value;
    overlay.querySelectorAll('[data-close]').forEach(el=>el.onclick=()=>overlay.remove());
    const picker = overlay.querySelector('[data-picker]');
    bindMusicBulkPicker(picker, Array.from(picker.querySelectorAll('[data-pick-row]')), () => {}, {
      playlists: musicLibrary.playlists, excludePlaylistId: id,
    });
    // 只收歌曲行里的勾选，不能把「按列表筛」的歌单复选框（data-list-filter）当成歌曲 ID 提交。
    overlay.querySelector('[data-add]').onclick=()=>{picker.querySelectorAll('[data-pick-row] input[type="checkbox"]:checked').forEach(el=>{if(!tracks.includes(el.value))tracks.push(el.value);});render(true);};
    overlay.querySelectorAll('[data-up],[data-down],[data-remove]').forEach(el=>el.onclick=()=>{const k=Number(el.dataset.up??el.dataset.down??el.dataset.remove);if(el.hasAttribute('data-remove'))tracks.splice(k,1);else{const j=k+(el.hasAttribute('data-up')?-1:1);[tracks[k],tracks[j]]=[tracks[j],tracks[k]];}render(true);});
    overlay.querySelector('[data-save]').onclick=async()=>{try{
      picker.querySelectorAll('[data-pick-row] input[type="checkbox"]:checked').forEach(el=>{if(!tracks.includes(el.value))tracks.push(el.value);});
      // 防御：若此前误把歌单筛选 ID 加进 tracks，提交前剔除，避免整次保存被服务端拒绝。
      tracks = tracks.filter(t => musicLibrary.tracks.some(v => v.id === t));
      await api('/api/admin/music/playlist',{method:'POST',body:JSON.stringify({id,name,tracks})});overlay.remove();await refreshMusicLibrary();toast('列表已保存','ok');
    }catch(e){toast(e.message,'err');}};
  };render();
}
/** 当前播放的一句话摘要（服务端只读快照，用来核对这台主机此刻在放什么）。 */
function musicNowText(now) {
  if (!now) return '当前播放：没有在播放';
  const what = now.kind === 'radio'
    ? `电台「${now.title}」`
    : `音乐「${now.title}」${now.listName ? `（歌单「${now.listName}」）` : ''}`;
  return now.paused ? `当前播放：已暂停，停在${what}` : `当前播放：${what}`;
}
async function loadMusicGrants() {
  if (musicGrantsDirty && !confirm('音乐授权尚未保存，确定放弃变更并重新加载？')) return;
  musicGrantsDirty = false;
  const seq = ++musicGrantsLoadSeq;
  const id=document.getElementById('ai-cmd-dev')?.value, box=document.getElementById('music-grants');
  if(!box)return;
  const setStatus=text=>{const top=document.getElementById('ai-cmd-status');if(top)top.textContent=text;const bottom=box.querySelector('[data-dirty]');if(bottom)bottom.textContent=text;};
  musicGrantSave=null;
  box.innerHTML=''; setStatus('加载中…');
  if(!id){box.textContent='请先选择语音来源主机';musicGrantsLoadedId='';setStatus('请先选择语音来源主机');return;}
  try {
    const [lib,g,now]=await Promise.all([api('/api/admin/music'),api('/api/admin/music/grants/'+encodeURIComponent(id)),api('/api/admin/music/now/'+encodeURIComponent(id)).catch(()=>null)]);
    if(seq!==musicGrantsLoadSeq || document.getElementById('ai-cmd-dev')?.value!==id)return;
    const nowRow=`<div class="music-now" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 8px"><p data-now-play style="margin:0">${esc(musicNowText(now))}</p><button class="btn small" type="button" data-now-refresh>刷新播放状态</button></div>`;
    box.innerHTML=nowRow+['playlists','tracks'].map(k=>`<h4>${k==='tracks'?'单独授权歌曲':'动态列表授权'}</h4>${lib[k].map(t=>`<label style="display:flex;align-items:center;justify-content:flex-start;gap:8px;margin:6px 0"><input style="width:16px;flex:0 0 16px" type="checkbox" data-grant="${k}" value="${t.id}" ${g[k].includes(t.id)?'checked':''}><span>${esc([t.name,t.artist,t.album].filter(Boolean).join(' · '))}</span></label>`).join('')}`).join('')+'<div class="music-grants-save" style="position:sticky;bottom:20px;z-index:2;display:flex;gap:8px;align-items:center;flex-wrap:wrap;background:var(--panel);padding:8px 0;margin-top:6px"><p data-dirty style="margin:0;color:#ff7043;font-weight:700"></p><button class="btn primary" data-save>保存本机音乐授权</button></div>';
    musicGrantsLoadedId=id; setStatus('已加载，尚未修改');
    for (const [index, kind] of ['playlists', 'tracks'].entries()) {
      const heading = box.querySelectorAll('h4')[index];
      const group = document.createElement('div'); heading.after(group);
      const rows = Array.from(box.querySelectorAll(`[data-grant="${kind}"]`)).map(el=>el.closest('label'));
      rows.forEach(row=>group.appendChild(row));
      bindMusicBulkPicker(group, rows, ()=>{musicGrantsDirty=true;setStatus('有未保存变更，请保存音乐授权');});
      const search = group.querySelector('input:not([type="checkbox"])');
      search.placeholder = kind === 'tracks' ? '筛选歌曲 / 歌手 / 专辑' : '筛选播放列表';
      search.style.cssText = 'display:block;width:100%;min-width:0;flex:1 0 100%;box-sizing:border-box';
    }
    const save=async()=>{
      const current=document.getElementById('ai-cmd-dev')?.value;
      if(current!==id){toast('主机已切换，请重新加载音乐授权','err');return;}
      if(musicGrantsLoadedId!==id){toast('请先切换到音乐播放页加载授权','err');return;}
      const bottomSave=box.querySelector('[data-save]');
      if(bottomSave)bottomSave.disabled=true;
      try{
        const payload={tracks:[],playlists:[]};
        box.querySelectorAll('[data-grant]:checked').forEach(el=>payload[el.dataset.grant].push(el.value));
        await api('/api/admin/music/grants/'+encodeURIComponent(id),{method:'POST',body:JSON.stringify(payload)});
        if(seq===musicGrantsLoadSeq && document.getElementById('ai-cmd-dev')?.value===id){musicGrantsDirty=false;setStatus('已保存');}
      }catch(e){toast(e.message,'err');setStatus('保存失败，请重试');}
      finally{if(bottomSave)bottomSave.disabled=false;}
    };
    musicGrantSave=save;
    box.querySelector('[data-save]').onclick=save;
    const nowPlay=box.querySelector('[data-now-play]');
    const nowBtn=box.querySelector('[data-now-refresh]');
    if(nowBtn)nowBtn.onclick=async()=>{
      nowBtn.disabled=true;
      try{
        const value=await api('/api/admin/music/now/'+encodeURIComponent(id));
        if(nowPlay&&document.getElementById('ai-cmd-dev')?.value===id)nowPlay.textContent=musicNowText(value);
      }catch(e){toast(e.message,'err');}
      finally{nowBtn.disabled=false;}
    };
  }catch(e){box.textContent=e.message;musicGrantsLoadedId='';musicGrantSave=null;setStatus('加载失败');}
}
document.getElementById('music-refresh')?.addEventListener('click',()=>refreshMusicLibrary().catch(e=>toast(e.message,'err')));
document.getElementById('music-new-list')?.addEventListener('click',()=>editMusicPlaylist());
let musicUploads = [], musicUploading = false, musicUploadCompleted = 0, musicSkipDuplicates = true;
function musicNameKey(name) {
  return String(name || '')
    .replace(/\.[a-z0-9]{2,4}$/i, '')
    .replace(/^\s*\d{1,3}\s*[.、\-_]\s*/, '')
    .split(/\s+-\s+/).slice(-1)[0]
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s\u3000·•\-_'’"“”!！,，.。]/g, '')
    .toLocaleLowerCase();
}
function musicScanDuplicates(items, library) {
  const libNames = new Map();
  ((library && library.tracks) || []).forEach(t => {
    [t.name, t.artist, ...((t.aliases || '').split(/[,，\/]/))].forEach(v => {
      const k = musicNameKey(v); if (k) libNames.set(k, t.name);
    });
  });
  const keys = items.map(x => musicNameKey(x.file.name));
  const seen = new Map();
  items.forEach((x, i) => {
    const k = keys[i]; x.dup = '';
    if (!k) return;
    const first = seen.get(k);
    if (first !== undefined) x.dup = `与第 ${first + 1} 首同名`;
    else seen.set(k, i);
    if (libNames.has(k)) x.dup = x.dup ? x.dup + ' · 曲库已有同名' : '曲库已有同名';
  });
  return items.filter(x => x.dup).length;
}
function renderMusicUploads() {
  const box = document.getElementById('music-upload-queue');
  if (!box) return;
  const dupCount = musicUploads.filter(x => x.dup && x.status === '等待上传').length;
  const rows = musicUploads.map((x, i) => {
    const mark = x.dup ? ` <span style="color:var(--warn)" title="${esc(x.dup)}">⚠ ${esc(x.dup)}</span>` : '';
    const skipped = x.dup && musicSkipDuplicates && x.status === '等待上传';
    const status = skipped ? '已跳过（如需上传，取消上方勾选后重试）' : esc(x.status);
    return `<div style="margin:8px 0"><b>${esc(x.file.name)}</b>${mark} — ${status} ${x.failed ? `<button class="btn small" type="button" data-retry="${i}" ${musicUploading ? 'disabled' : ''}>重试</button>` : ''}</div>`;
  }).join('');
  const toggle = dupCount ? `<label style="display:flex;align-items:center;gap:6px;margin:8px 0"><input type="checkbox" data-skip-dup ${musicSkipDuplicates ? 'checked' : ''} ${musicUploading ? 'disabled' : ''} style="width:16px">跳过 ${dupCount} 首疑似重复（同名/曲库已有；只是提示，同名不同版本请取消勾选）</label>` : '';
  box.innerHTML = `<p>已完成 ${musicUploadCompleted} 首（含服务端判重的重复文件），剩余 ${musicUploads.length} 首；成功项已自动移出。</p>${toggle}${rows}`;
  const skip = box.querySelector('[data-skip-dup]');
  if (skip) skip.onchange = () => { musicSkipDuplicates = skip.checked; };
  box.querySelectorAll('[data-retry]').forEach(b => b.onclick = () => uploadMusicBatch([musicUploads[Number(b.dataset.retry)]]));
}
async function uploadMusicBatch(items) {
  if (musicUploading) return;
  musicUploading = true;
  const form = document.getElementById('music-upload');
  form.querySelectorAll('input,button').forEach(el => el.disabled = true);
  try {
    for (const item of items) {
      item.failed = false; item.status = '上传并识别 / 转码中'; renderMusicUploads();
      try {
        if (item.file.size > 30 * 1024 * 1024) throw new Error('超过单首30MB限制');
        const data = new FormData(); data.append('file', item.file); data.append('filename', item.file.name);
        const r = await fetch('/api/admin/music/upload', { method: 'POST', body: data, credentials: 'same-origin' });
        const j = await r.json(); if (!r.ok || j.code !== 0) throw new Error(j.msg || j.message || '上传失败');
        musicUploadCompleted++;
        musicUploads = musicUploads.filter(x => x !== item);
      } catch (e) { item.failed = true; item.status = '失败：' + e.message; }
      renderMusicUploads();
    }
    await refreshMusicLibrary();
  } catch (e) { toast('刷新音乐库失败：' + e.message, 'err'); }
  finally { musicUploading = false; form.querySelectorAll('input,button').forEach(el => el.disabled = false); form.querySelector('input[type="file"]').value = ''; renderMusicUploads(); }
}
document.querySelector('#music-upload input[type="file"]')?.addEventListener('change', e => {
  musicUploads.push(...Array.from(e.target.files).map(file => ({ file, status: '等待上传', failed: false })));
  musicScanDuplicates(musicUploads, musicLibrary); renderMusicUploads();
});
document.getElementById('music-upload')?.addEventListener('submit', e => {
  e.preventDefault();
  uploadMusicBatch(musicUploads.filter(x => (x.status === '等待上传' || x.failed) && !(musicSkipDuplicates && x.dup)));
});
window.addEventListener('beforeunload', e => { if (musicUploading || lyricUploading) { e.preventDefault(); e.returnValue = ''; } });

// ===== LRC 歌词池：全量上传、自动匹配、手动绑定、歌曲列表歌词标记 =====
let lyricUploads = [], lyricUploading = false, lyricUploadCompleted = 0;
async function refreshLyricsSummary() {
  const box = document.getElementById('lyrics-summary'); if (!box) return;
  const d = await api('/api/admin/music/lyrics');
  box.textContent = `已入库 ${d.total} 份 · 已匹配 ${d.bound} 首 · 未匹配 ${d.unbound} 份`;
}
function renderLyricUploads() {
  const box = document.getElementById('lyrics-upload-queue'); if (!box) return;
  const rows = lyricUploads.map((x, i) => `<div style="margin:6px 0"><b>${esc(x.file.name)}</b> — ${esc(x.status)} ${x.failed ? `<button class="btn small" type="button" data-lrc-retry="${i}" ${lyricUploading ? 'disabled' : ''}>重试</button>` : ''}</div>`).join('');
  box.innerHTML = `<p>已完成 ${lyricUploadCompleted} 份，剩余 ${lyricUploads.length} 份；成功项自动移出。</p>${rows}`;
  box.querySelectorAll('[data-lrc-retry]').forEach(b => b.onclick = () => uploadLyricsBatch([lyricUploads[Number(b.dataset.lrcRetry)]]));
}
async function uploadLyricsBatch(items) {
  if (lyricUploading || !items.length) return;
  lyricUploading = true;
  const form = document.getElementById('lyrics-upload');
  form.querySelectorAll('input,button').forEach(el => el.disabled = true);
  try {
    for (let i = 0; i < items.length; i += 200) {
      const batch = items.slice(i, i + 200);
      batch.forEach(x => { x.failed = false; x.status = '上传并匹配中'; });
      renderLyricUploads();
      const data = new FormData(); batch.forEach(x => data.append('files', x.file, x.file.name));
      let result;
      try {
        const r = await fetch('/api/admin/music/lyrics/upload', { method: 'POST', body: data, credentials: 'same-origin' });
        const j = await r.json();
        if (!r.ok || j.code !== 0) throw new Error(j.msg || j.message || '上传失败');
        result = j;
      } catch (e) {
        batch.forEach(x => { x.failed = true; x.status = '失败：' + e.message; });
        renderLyricUploads();
        continue;
      }
      lyricUploadCompleted += result.added + result.updated;
      lyricUploads = lyricUploads.filter(x => !batch.includes(x));
      renderLyricUploads();
    }
    await Promise.all([refreshMusicLibrary(), refreshLyricsSummary()]);
    toast('歌词上传完成，已自动匹配当前曲库', 'ok');
  } finally {
    lyricUploading = false;
    form.querySelectorAll('input,button').forEach(el => el.disabled = false);
    form.querySelector('input[type="file"]').value = '';
    renderLyricUploads();
  }
}
document.querySelector('#lyrics-upload input[type="file"]')?.addEventListener('change', e => {
  lyricUploads.push(...Array.from(e.target.files).map(file => ({ file, status: '等待上传', failed: false })));
  renderLyricUploads();
});
document.getElementById('lyrics-upload')?.addEventListener('submit', e => {
  e.preventDefault();
  uploadLyricsBatch(lyricUploads.filter(x => !x.failed || x.status.startsWith('失败')));
});

function lyricDialog(title, hint, zIndex, wide = false) {
  const overlay = document.createElement('div');
  overlay.className = 'overlay'; overlay.style.zIndex = String(zIndex);
  document.body.appendChild(overlay);
  overlay.innerHTML = `<div class="card dialog${wide ? ' wide' : ''}" role="dialog" aria-modal="true">
    <div class="dialog-head"><h3>${esc(title)}</h3><button class="icon-btn" type="button" data-close aria-label="关闭">×</button></div>
    <div class="dialog-body">${hint ? `<p class="hint">${esc(hint)}</p>` : ''}<div data-content></div></div>
    <div class="dialog-foot"><button class="btn" data-close>关闭</button></div>
  </div>`;
  overlay.querySelectorAll('[data-close]').forEach(b => b.onclick = () => overlay.remove());
  return overlay;
}
async function previewLyric(id) {
  let d; try { d = await api('/api/admin/music/lyrics/' + encodeURIComponent(id) + '/text'); }
  catch (e) { toast(e.message, 'err'); return; }
  const overlay = lyricDialog(d.filename, '服务端解码后的 UTF-8 歌词正文，与设备显示的文案来源一致。', 10070, true);
  const pre = document.createElement('pre');
  pre.style.cssText = 'margin:0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:60vh;overflow:auto';
  pre.textContent = d.text;
  overlay.querySelector('[data-content]').appendChild(pre);
}
// 歌词屏预览：本机播放同一首歌，按播放进度拉取与设备 pending 同源的 head|/sub| 页，模拟 OLED 显示。
function previewLyricScreen(track) {
  const overlay = lyricDialog('歌词屏预览 · ' + track.name,
    '本机模拟 OLED 显示，不是设备屏幕实拍；首行按所选设备的「音乐歌词页标题行」独立模板渲染，歌词文本与设备收到的 head| / sub| 同源。', 10080, true);
  const espDevices = (typeof state !== 'undefined' && Array.isArray(state.espDevices)) ? state.espDevices : [];
  const devOptions = espDevices.map(d => `<option value="${esc(d.id)}" ${d.id === state.espDevEditId ? 'selected' : ''}>${esc(d.name || d.id)}</option>`).join('');
  const box = overlay.querySelector('[data-content]');
  box.innerHTML = `<div style="display:flex;gap:16px;flex-wrap:wrap;align-items:flex-start">
    <div style="width:256px;flex:none">
      <div data-screen style="width:256px;height:128px;position:relative;background:#000;color:#fff;font-size:24px;line-height:26px;font-family:monospace;overflow:hidden;outline:1px solid var(--border)">
        <div data-screen-head style="position:absolute;left:6px;top:0;right:6px;height:24px;line-height:24px;white-space:nowrap;overflow:hidden"></div>
        <div data-screen-lines style="position:absolute;left:6px;top:24px;right:6px;height:104px;overflow:hidden;white-space:pre-line"></div>
      </div>
      <p class="hint" style="margin:6px 0 0">模拟 128×64 单色 OLED（2 倍显示），标题 + 最多 4 行；超长标题在设备上走跑马灯</p>
    </div>
    <div style="flex:1 0 260px">
      ${devOptions ? `<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px"><span class="hint">按设备模板</span><select data-device style="flex:1">${devOptions}</select></div>` : ''}
      <p data-status class="hint" style="margin:0 0 8px">正在准备预览…</p>
      <audio controls preload="none" src="/api/admin/music/audio/${esc(track.id)}" style="width:100%"></audio>
      <p data-meta class="hint" style="margin:8px 0 10px">seq — · — / 500 B · 位置 00:00</p>
      <p class="hint" style="margin:0">曲库音频与设备同为 44100Hz 不变速，时间轴一致；可拖动进度条检查任意一句的换行与翻页。</p>
    </div>
  </div>`;
  overlay.querySelector('.dialog-foot').insertAdjacentHTML('afterbegin', '<button class="btn" type="button" data-stop>停止预览</button>');
  const audio = box.querySelector('audio'), status = box.querySelector('[data-status]');
  const headEl = box.querySelector('[data-screen-head]'), linesEl = box.querySelector('[data-screen-lines]');
  const meta = box.querySelector('[data-meta]'), deviceSel = box.querySelector('[data-device]');
  headEl.textContent = track.name;
  let timer = null, inFlight = false, active = true;
  const fmt = ms => { const s = Math.floor(Math.max(0, ms) / 1000); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
  const refresh = async () => {
    if (!active || inFlight) return;
    inFlight = true;
    try {
      const posMs = Math.round((audio.currentTime || 0) * 1000);
      const deviceId = deviceSel ? deviceSel.value : '';
      const d = await api('/api/admin/music/lyrics/preview?trackId=' + encodeURIComponent(track.id) + '&posMs=' + posMs
        + (deviceId ? '&deviceId=' + encodeURIComponent(deviceId) : ''));
      if (!active) return;
      headEl.textContent = d.head ? d.head.slice(5) : track.name;
      linesEl.textContent = d.hasLyric ? d.lines.join('\n') : '无歌词，设备显示原音乐屏';
      meta.textContent = d.hasLyric ? `seq ${d.seq} · ${d.bytes} / ${d.budget} B · 位置 ${fmt(posMs)}` : `未绑定歌词 · 位置 ${fmt(posMs)}`;
      status.textContent = d.hasLyric ? '与设备同源的歌词页' : '这首歌尚未绑定歌词，播放时不会出现歌词页';
    } catch (e) { if (active) status.textContent = '预览获取失败：' + e.message; }
    finally { inFlight = false; }
  };
  const startTimer = () => { if (!timer) timer = setInterval(refresh, 1200); };
  const stopTimer = () => { if (timer) { clearInterval(timer); timer = null; } };
  const stop = () => { active = false; stopTimer(); audio.pause(); status.textContent = '预览已停止'; };
  overlay.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', stop));
  overlay.querySelector('[data-stop]').addEventListener('click', stop);
  overlay.addEventListener('click', e => { if (e.target === overlay) stop(); });
  deviceSel?.addEventListener('change', () => { if (active) refresh(); });
  audio.addEventListener('play', () => { if (!active) return; startTimer(); refresh(); });
  audio.addEventListener('seeked', () => { if (active) refresh(); });
  audio.addEventListener('pause', () => { stopTimer(); if (active) refresh(); });
  audio.addEventListener('ended', () => { stopTimer(); if (active) { status.textContent = '播放结束'; refresh(); } });
  audio.play().catch(e => { if (active && e.name !== 'AbortError') status.textContent = '未能自动开始播放，请点播放器播放：' + e.message; });
  refresh();
}
// 给一份歌词挑一首歌绑定
function pickLyricTrack(item, onDone) {
  const tracks = (musicLibrary.tracks || []).slice().sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'));
  const overlay = lyricDialog('绑定歌词到歌曲', `歌词文件：${item.filename}。若目标歌曲已有歌词，原歌词会解绑并回到未匹配池。`, 10060, true);
  const content = overlay.querySelector('[data-content]');
  const search = document.createElement('input'); search.placeholder = '搜索歌曲名 / 歌手'; search.style.cssText = 'width:100%;box-sizing:border-box';
  const list = document.createElement('div'); list.style.cssText = 'display:grid;gap:6px;margin-top:8px;max-height:55vh;overflow:auto';
  content.append(search, list);
  const render = () => {
    const q = search.value.trim().toLocaleLowerCase();
    list.innerHTML = tracks.filter(t => [t.name, t.artist, t.album].filter(Boolean).join(' ').toLocaleLowerCase().includes(q))
      .map(t => `<div style="display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:6px 0;border-bottom:1px solid var(--line)"><span>${esc([t.name, t.artist].filter(Boolean).join(' · '))}${t.hasLyric ? ' <span class="hint">（当前已有歌词）</span>' : ''}</span><button class="btn small primary" data-bind="${esc(t.id)}">绑定到这首</button></div>`).join('') || '<p class="hint">没有匹配的歌曲</p>';
    list.querySelectorAll('[data-bind]').forEach(b => b.onclick = async () => {
      b.disabled = true;
      try {
        await api('/api/admin/music/lyrics/bind', { method: 'POST', body: JSON.stringify({ id: item.id, trackId: b.dataset.bind }) });
        overlay.remove();
        toast('歌词已绑定，歌曲列表会显示「♪ 歌词」', 'ok');
        await Promise.all([refreshMusicLibrary(), refreshLyricsSummary()]);
        if (onDone) await onDone();
      } catch (e) { toast(e.message, 'err'); b.disabled = false; }
    });
  };
  search.oninput = render; render(); search.focus();
}
// 给一首歌挑一份未绑定歌词（或从歌曲行点「绑定歌词」进入）
async function pickTrackLyric(track) {
  let d; try { d = await api('/api/admin/music/lyrics'); }
  catch (e) { toast(e.message, 'err'); return; }
  const boundItem = (d.items || []).find(it => it.trackId === track.id);
  const overlay = lyricDialog(track.hasLyric ? `《${track.name}》的歌词` : `为《${track.name}》绑定歌词`,
    track.hasLyric ? '这首歌已绑定歌词；可在下方改绑其他未匹配歌词，或先解绑。' : '选择一份未匹配的歌词绑定到这首歌；播放时屏上就会显示对应句子。', 10060, true);
  const content = overlay.querySelector('[data-content]');
  if (boundItem) {
    const cur = document.createElement('div');
    cur.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--line)';
    cur.innerHTML = `<b>当前歌词：${esc(boundItem.filename)}</b> <span class="hint">${boundItem.lines} 行</span><button class="btn small" data-preview="${esc(boundItem.id)}">预览</button><button class="btn small" data-unbind="${esc(boundItem.id)}">解绑</button>`;
    content.appendChild(cur);
    cur.querySelector('[data-preview]').onclick = () => previewLyric(boundItem.id);
    cur.querySelector('[data-unbind]').onclick = async () => {
      try {
        await api('/api/admin/music/lyrics/bind', { method: 'POST', body: JSON.stringify({ id: boundItem.id, trackId: null }) });
        overlay.remove(); await Promise.all([refreshMusicLibrary(), refreshLyricsSummary()]); toast('已解绑，歌词仍保留在池中', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    };
  }
  const search = document.createElement('input'); search.placeholder = '搜索未匹配歌词文件名 / 歌手 / 歌名'; search.style.cssText = 'width:100%;box-sizing:border-box;margin-top:8px';
  const list = document.createElement('div'); list.style.cssText = 'display:grid;gap:6px;margin-top:8px;max-height:50vh;overflow:auto';
  content.append(search, list);
  const candidates = (d.items || []).filter(it => !it.trackId);
  const render = () => {
    const q = search.value.trim().toLocaleLowerCase();
    const rows = candidates.filter(it => [it.filename, it.artist, it.title].filter(Boolean).join(' ').toLocaleLowerCase().includes(q));
    list.innerHTML = rows.slice(0, 200).map(it => `<div style="display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:6px 0;border-bottom:1px solid var(--line)"><span>${esc(it.filename)} <span class="hint">${it.lines} 行</span></span><span style="display:flex;gap:6px"><button class="btn small" data-preview="${esc(it.id)}">预览</button><button class="btn small primary" data-pick="${esc(it.id)}">绑定到这首</button></span></div>`).join('')
      + (rows.length > 200 ? `<p class="hint">仅显示前 200 份，输入关键词缩小范围（共 ${rows.length} 份未匹配）</p>` : '')
      || '<p class="hint">没有未匹配的歌词；可先在上方批量上传 .lrc</p>';
    list.querySelectorAll('[data-preview]').forEach(b => b.onclick = () => previewLyric(b.dataset.preview));
    list.querySelectorAll('[data-pick]').forEach(b => b.onclick = async () => {
      b.disabled = true;
      try {
        await api('/api/admin/music/lyrics/bind', { method: 'POST', body: JSON.stringify({ id: b.dataset.pick, trackId: track.id }) });
        overlay.remove(); await Promise.all([refreshMusicLibrary(), refreshLyricsSummary()]); toast('歌词已绑定，播放时屏上显示', 'ok');
      } catch (e) { toast(e.message, 'err'); b.disabled = false; }
    });
  };
  search.oninput = render; render(); search.focus();
}
// 歌词池管理弹窗：查看匹配状态、预览、手动绑定、解绑、删除、重新自动匹配
async function openLyricsManager() {
  let data; try { data = await api('/api/admin/music/lyrics'); }
  catch (e) { toast(e.message, 'err'); return; }
  const overlay = lyricDialog('LRC 歌词池', '按「歌手 - 歌名」自动匹配；未匹配的歌词可手动选择目标歌曲，或等后续曲库新增同名歌曲时自动命中。', 10050, true);
  overlay.querySelector('.dialog-foot').insertAdjacentHTML('afterbegin', '<button class="btn" type="button" data-auto-match>重新自动匹配</button>');
  const content = overlay.querySelector('[data-content]');
  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap';
  const search = document.createElement('input'); search.placeholder = '搜索歌词文件名 / 歌手 / 歌名 / 已绑定歌曲'; search.style.cssText = 'flex:1 0 180px';
  const filter = document.createElement('select');
  filter.innerHTML = '<option value="all">全部</option><option value="unbound">未匹配</option><option value="bound">已绑定</option>';
  const count = document.createElement('span'); count.className = 'hint';
  const list = document.createElement('div'); list.style.cssText = 'margin-top:8px;max-height:52vh;overflow:auto';
  bar.append(search, filter, count); content.append(bar, list);
  const trackName = id => (data.tracks || []).find(t => t.id === id);
  const render = () => {
    const q = search.value.trim().toLocaleLowerCase();
    const rows = (data.items || []).filter(it => {
      if (filter.value === 'bound' && !it.trackId) return false;
      if (filter.value === 'unbound' && it.trackId) return false;
      const bound = it.trackId ? trackName(it.trackId) : null;
      return [it.filename, it.artist, it.title, bound && bound.name, bound && bound.artist].filter(Boolean).join(' ').toLocaleLowerCase().includes(q);
    });
    count.textContent = `显示 ${rows.length} / 共 ${data.items.length} 份（已绑定 ${data.bound}，未匹配 ${data.unbound}）`;
    list.innerHTML = rows.slice(0, 300).map(it => {
      const bound = it.trackId ? trackName(it.trackId) : null;
      return `<div style="display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:6px 0;border-bottom:1px solid var(--line)">
        <span>${esc(it.filename)} <span class="hint">${it.lines} 行</span> ${bound ? `<span style="color:var(--status-success)">→ ${esc([bound.name, bound.artist].filter(Boolean).join(' · '))}（${esc(it.match || 'auto')}）</span>` : '<span class="hint">未匹配</span>'}</span>
        <span style="display:flex;gap:6px"><button class="btn small" data-preview="${esc(it.id)}">预览</button><button class="btn small" data-bind="${esc(it.id)}">${it.trackId ? '改绑' : '手动绑定'}</button>${it.trackId ? `<button class="btn small" data-unbind="${esc(it.id)}">解绑</button>` : ''}<button class="btn small" data-del="${esc(it.id)}">删除</button></span>
      </div>`;
    }).join('') + (rows.length > 300 ? `<p class="hint">仅显示前 300 份，输入关键词缩小范围</p>` : '') || '<p class="hint">暂无符合条件的歌词</p>';
    list.querySelectorAll('[data-preview]').forEach(b => b.onclick = () => previewLyric(b.dataset.preview));
    list.querySelectorAll('[data-bind]').forEach(b => b.onclick = () => {
      const item = data.items.find(it => it.id === b.dataset.bind);
      if (item) pickLyricTrack(item, async () => { data = await api('/api/admin/music/lyrics'); render(); });
    });
    list.querySelectorAll('[data-unbind]').forEach(b => b.onclick = async () => {
      try {
        await api('/api/admin/music/lyrics/bind', { method: 'POST', body: JSON.stringify({ id: b.dataset.unbind, trackId: null }) });
        data = await api('/api/admin/music/lyrics'); render();
        await Promise.all([refreshMusicLibrary(), refreshLyricsSummary()]); toast('已解绑', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    });
    list.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      const item = data.items.find(it => it.id === b.dataset.del);
      if (!confirm(`确定删除歌词「${item.filename}」？`)) return;
      try {
        await api('/api/admin/music/lyrics/' + encodeURIComponent(b.dataset.del), { method: 'DELETE' });
        data = await api('/api/admin/music/lyrics'); render();
        await Promise.all([refreshMusicLibrary(), refreshLyricsSummary()]);
      } catch (e) { toast(e.message, 'err'); }
    });
  };
  search.oninput = render; filter.onchange = render;
  overlay.querySelector('[data-auto-match]').onclick = async () => {
    try {
      const r = await api('/api/admin/music/lyrics/auto-match', { method: 'POST', body: JSON.stringify({}) });
      data = await api('/api/admin/music/lyrics'); render();
      await Promise.all([refreshMusicLibrary(), refreshLyricsSummary()]);
      toast('已自动匹配 ' + r.matched + ' 首新歌', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };
  render(); search.focus();
}
document.getElementById('lyrics-manage')?.addEventListener('click', () => openLyricsManager());
