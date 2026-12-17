'use strict';

  // 「提醒与闹钟」页：定时提醒 / 闹钟的增删改查、启停、跳过、试播，
  // 以及铃声库上传与全局停止方式设置。数据来自 /api/admin/reminders。
  // 弹窗遵守后台铁律：dialog-head / dialog-body / dialog-foot 三段，内容塞 dialog-body。

  state.reminders = null;
  state.reminderSettings = null;
  state.reminderRings = { alarm: [], reminder: [] };
  state.reminderMachines = null; // [{id,name}] 设备下拉
  state.reminderPollTimer = 0;   // 提醒页可见时的自动刷新定时器

  const REM_DAYS = [
    [0, '日'], [1, '一'], [2, '二'], [3, '三'], [4, '四'], [5, '五'], [6, '六'],
  ];
  const REM_STOP_MODES = [
    ['any_key', '任意按键停止（闹钟响时按任意键立即停）'],
    ['assigned_key', '仅指定按键停止（需在按键动作里绑定「停止提醒/闹钟」）'],
    ['auto', '播完自动停止（不响应按键停止）'],
  ];

  function remEsc(s) { return esc(s); }

  // FormData 上传单独走 XHR（api() 会强加 application/json；fetch 拿不到上传进度）。
  // 服务端转码任务没有独立进度接口，上传完成后用明确文案提示「正在转码」，
  // 不能让用户以为按钮失效而重复点击。
  function remUploadWithProgress(url, form, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      xhr.withCredentials = true;
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) { onProgress(5, '正在上传…'); return; }
        const pct = Math.max(0, Math.min(100, Math.round(event.loaded / event.total * 100)));
        onProgress(Math.min(90, Math.round(pct * 0.9)), `正在上传 ${pct}%`);
      };
      xhr.upload.onload = () => onProgress(92, '已上传，服务端转码中…');
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch (_) {}
        if (xhr.status === 401) {
          if (typeof showLogin === 'function') showLogin();
          reject(new Error('登录已过期'));
          return;
        }
        if (xhr.status !== 200 || !data || data.code !== 0) {
          reject(new Error((data && data.msg) || `上传失败 (HTTP ${xhr.status})`));
          return;
        }
        onProgress(100, '上传完成');
        resolve(data);
      };
      xhr.onerror = () => reject(new Error('上传失败：网络错误'));
      xhr.ontimeout = () => reject(new Error('上传失败：请求超时'));
      xhr.send(form);
    });
  }

  // 设备名与「设备状态」页同源：overview.machines + machineDisplay()。
  // 优先级：设备备注 > 账号展示名 > 账号 id；绝不显示原始 key。
  function loadReminderMachines() {
    const machines = (state.overview && state.overview.machines) || [];
    state.reminderMachines = machines.map((m) => ({
      id: m.id,
      name: typeof machineDisplay === 'function'
        ? machineDisplay(m).name
        : (m.name || m.commDisplayName || m.id),
    })).filter((m) => m.id);
    return state.reminderMachines;
  }

  function remMachineName(id) {
    const m = (state.reminderMachines || []).find((x) => x.id === id);
    return m ? m.name : (id || '未指定');
  }

  async function loadReminders(force = false) {
    if (state.reminders && !force) { renderReminders(); return; }
    if (!state.overview) { try { await loadOverview(false); } catch (_) {} }
    const data = await api('/api/admin/reminders');
    state.reminders = data.reminders || [];
    state.reminderSettings = data.settings || { stopMode: 'any_key' };
    state.reminderRings = data.rings || { alarm: [], reminder: [] };
    loadReminderMachines();
    renderReminders();
  }

  // 提醒页每 15 秒静默刷新一次：语音改了、到点触发后都能立刻反映到界面。
  // 弹窗打开时跳过，避免用户正在编辑时被后台数据打断。
  function startReminderPoll() {
    if (state.reminderPollTimer) return;
    state.reminderPollTimer = setInterval(() => {
      if (state.tab !== 'reminders' || document.hidden || document.querySelector('.overlay')) return;
      loadReminders(true).catch(() => {});
    }, 15000);
  }
  function stopReminderPoll() {
    if (!state.reminderPollTimer) return;
    clearInterval(state.reminderPollTimer);
    state.reminderPollTimer = 0;
  }

  function remTimeText(r) {
    if (r.repeatMode === 'once') return `${r.onceDate || ''} ${r.at || ''}`.trim();
    if (!r.days || r.days.length === 7) return `${r.at} 每天`;
    return `${r.at} 周${(r.days || []).map((d) => REM_DAYS[d] ? REM_DAYS[d][1] : '').join('')}`;
  }

  function remStatusText(r) {
    if (!r.enabled) {
      // 一次性条目响过后服务端会自动置 enabled=false，这里明确标「已完成」。
      if (r.repeatMode === 'once' && r.lastFiredAt) return '已完成（一次性）';
      return '已停用';
    }
    if (r.lastResult === 'failed') return '上次触发失败';
    // 提醒数据写的是 lastFiredAt，不是 smart 场景的 lastRunAt。
    // 之前误判 lastRunAt 导致已触发的条目一直显示「还没触发过」。
    if (!r.lastFiredAt) return '已启用，还没触发过';
    return `最近 ${new Date(r.lastFiredAt).toLocaleString('zh-CN', { hour12: false })} 已触发`;
  }

  function renderReminders() {
    const body = $('rem-body');
    if (!body || !state.reminders) return;
    const alarms = state.reminders.filter((r) => r.kind === 'alarm');
    const remind = state.reminders.filter((r) => r.kind === 'reminder');
    const modeText = (REM_STOP_MODES.find((m) => m[0] === (state.reminderSettings || {}).stopMode) || [])[1] || '任意按键停止';
    const card = (r) => {
      const failed = r.lastResult === 'failed';
      const ring = (state.reminderRings[r.kind] || []).find((x) => x.id === r.ringId);
      return `<div class="smart-card${r.enabled ? '' : ' off'}" data-id="${remEsc(r.id)}" data-key="${r.kind}:${remEsc(r.id)}">
        <div class="smart-card-head">
          <label class="smart-switch" title="${r.enabled ? '点一下停用' : '点一下启用'}">
            <input type="checkbox" data-act="toggle"${r.enabled ? ' checked' : ''}>
            <span></span>
          </label>
          <strong title="${remEsc(r.name)}">${remEsc(r.name)}</strong>
          <span class="smart-card-ops">
            <button class="icon-btn" type="button" data-act="edit" title="编辑">✎</button>
            <button class="icon-btn" type="button" data-act="copy" title="复制">⧉</button>
            <button class="icon-btn danger" type="button" data-act="del" title="删除">×</button>
          </span>
        </div>
        <div class="smart-card-desc">
          <span class="smart-when">${remEsc(remTimeText(r))}</span>
          <span class="smart-arrow">→</span>
          <span class="smart-then">${remEsc(r.text || '（无播报内容）')}</span>
        </div>
        <div class="smart-card-desc rem-params" data-act="edit" title="点此调整响铃次数、停顿秒数、铃声等" style="color:var(--muted-foreground);cursor:pointer">
          ${r.kind === 'alarm' ? `持续 ${Math.round((r.durationSec || 300) / 60)} 分钟` : `响 ${r.repeat || 3} 次`}
          · 停顿 ${r.gapSec || 0} 秒
          · 铃声 ${ring ? remEsc(ring.name) : '无'}
          · 设备 ${remEsc(remMachineName(r.deviceId))}
          <span class="rem-params-edit" style="color:var(--accent);margin-left:6px;white-space:nowrap">✎ 调整</span>
        </div>
        <div class="smart-card-foot">
          <button class="btn small" type="button" data-act="try">试播</button>
          <button class="btn small" type="button" data-act="skip">跳过本次</button>
          <span class="smart-status${failed ? ' failed' : ''}">${remEsc(remStatusText(r))}</span>
        </div>
      </div>`;
    };
    // 骨架只建一次：之后（15 秒轮询、开关、编辑返回）只同步卡片内容。
    // 整块 innerHTML 重绘会让页面高度瞬间塌陷再恢复，表现为「刷新时跳一下」。
    if (!body.querySelector('[data-rem-grid]')) {
      body.innerHTML = `
      <div class="card smart-section">
        <h3>停止方式 <span class="muted" id="rem-stop-mode"></span></h3>
      </div>
      <div class="card smart-section">
        <h3>闹钟</h3>
        <div class="smart-manual-grid" data-rem-grid="alarm"></div>
      </div>
      <div class="card smart-section">
        <h3>定时提醒</h3>
        <div class="smart-manual-grid" data-rem-grid="reminder"></div>
      </div>
      <div class="card smart-section">
        <h3>播放定时 <span class="muted">含语音「N 分钟后停」的倒计时</span>
          <button class="btn small" type="button" id="rem-playback-new" style="margin-left:auto">+ 新建定时播放</button>
        </h3>
        <div id="rem-playback-body"></div>
      </div>`;
      const newPlay = $('rem-playback-new');
      if (newPlay) newPlay.onclick = () => editPlaybackSchedules();
    }
    const modeEl = $('rem-stop-mode');
    if (modeEl) modeEl.textContent = `全局统一：${modeText}`;
    syncCards(body.querySelector('[data-rem-grid="alarm"]'), alarms.map(card), '还没有闹钟。点右上角「+ 闹钟」建一个。');
    syncCards(body.querySelector('[data-rem-grid="reminder"]'), remind.map(card), '还没有提醒。点右上角「+ 提醒」建一个。');
    renderPlaybackSection();
  }

  /**
   * 按 data-key 增量同步卡片：内容完全没变就复用原节点（不重建、不闪、不滚跳），
   * 变了只替换那一张，新卡片插入，多余的移除。
   */
  function syncCards(grid, htmlList, emptyText) {
    if (!grid) return;
    const olds = new Map();
    [...grid.children].forEach((el) => { if (el.dataset.key) olds.set(el.dataset.key, el); });
    if (!htmlList.length) {
      const only = grid.children.length === 1 ? grid.firstElementChild : null;
      if (only && only.classList.contains('empty')) only.textContent = emptyText || '';
      else grid.innerHTML = `<div class="empty" style="grid-column:1/-1">${emptyText || ''}</div>`;
      return;
    }
    if (grid.children.length === 1 && grid.firstElementChild.classList.contains('empty')) grid.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const html of htmlList) {
      const tmp = document.createElement('div');
      tmp.innerHTML = html;
      const fresh = tmp.firstElementChild;
      if (!fresh) continue;
      const key = fresh.dataset.key;
      const old = key ? olds.get(key) : null;
      frag.appendChild(old && old.outerHTML === fresh.outerHTML ? old : fresh);
    }
    grid.replaceChildren(frag);
  }

  // -------- 播放定时（与音乐页「管理定时播放」同一份数据） --------
  // 语音说「放歌，30 分钟后停」不会生成任务，而是设备确认播放后由服务端排一条
  // <runId>:stop 的倒计时记录，所以这里单独列「待执行」，否则在任务列表里看不到。
  const REM_PLAY_ACTIVE = new Set(['queued', 'retry', 'dispatching', 'sent']);
  const REM_RUN_STATUS = {
    queued: '排队中', retry: '重试中', dispatching: '下发中', sent: '已下发',
    applied: '已执行', failed: '失败', cancelled: '已取消', missed: '已错过',
  };
  const remRunStatus = (s) => REM_RUN_STATUS[s] || s || '';

  function remPlayClock(ms) {
    if (!ms) return '—';
    return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function remPlayLeft(ms) {
    const left = Math.round((ms - Date.now()) / 60000);
    if (!Number.isFinite(left)) return '';
    return left > 0 ? `还剩 ${left} 分钟` : '即将执行';
  }

  function remPlayWhen(schedule) {
    if (!schedule) return '—';
    const at = remEsc(schedule.at || '');
    if (schedule.mode === 'once') return `${remEsc(schedule.date || '')} ${at}（一次性）`;
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const days = (schedule.days || []).map((d) => names[d] || d).join('、');
    const weeks = Number(schedule.intervalWeeks || 1);
    return `${days} ${at}${weeks > 1 ? ` · 每 ${weeks} 周` : ''}`;
  }

  async function renderPlaybackSection() {
    const box = $('rem-playback-body');
    if (!box) return;
    let data = null;
    try { data = await api('/api/admin/playback-schedule'); } catch (_) { data = null; }
    const again = $('rem-playback-body');
    if (!again) return;
    if (!data) {
      delete again.dataset.ready;
      again.innerHTML = '<div class="empty">播放定时接口不可用（服务端需要更新到最新版本）。</div>';
      return;
    }
    // 任务按创建时间倒序（新建的排在最前），同一时间再按执行时刻倒序。
    const tasks = (data.tasks || []).slice().sort((a, b) => {
      const byCreate = (b.createdAt || 0) - (a.createdAt || 0);
      if (byCreate) return byCreate;
      return String((b.schedule && b.schedule.at) || '').localeCompare(String((a.schedule && a.schedule.at) || ''));
    });
    const runs = data.runs || [];
    const pending = runs.filter((r) => r.parentRunId && REM_PLAY_ACTIVE.has(r.status));
    // setRun 会把未完成记录排到数组前面，数组顺序不等于时间序，这里统一按最后更新时间倒序。
    const runTime = (r) => r.updatedAt || r.dueAt || 0;
    const runLine = (r) => `<div class="rem-playback-run">
        <span>${remEsc(remPlayClock(r.updatedAt || r.dueAt))}</span>
        <span>${remEsc(r.action === 'stop' ? '停止' : '播放')}${r.parentRunId ? ' · 倒计时' : ''}</span>
        <span class="${r.status === 'failed' ? 'failed' : ''}">${remEsc(remRunStatus(r.status))}${r.reason ? ` · ${remEsc(r.reason)}` : ''}</span>
      </div>`;
    const taskCard = (t) => {
      const mine = runs.filter((r) => r.taskId === t.id).sort((a, b) => runTime(b) - runTime(a)).slice(0, 5);
      return `<div class="smart-card${t.enabled ? '' : ' off'}" data-task="${remEsc(t.id)}" data-key="play:${remEsc(t.id)}">
        <div class="smart-card-head">
          <label class="smart-switch" title="${t.enabled ? '点一下停用' : '点一下启用'}">
            <input type="checkbox" data-act="play-toggle"${t.enabled ? ' checked' : ''}>
            <span></span>
          </label>
          <strong title="${remEsc(t.name)}">${remEsc(t.name)}</strong>
          <span class="smart-card-ops">
            <button class="icon-btn" type="button" data-act="play-edit" title="编辑">✎</button>
            <button class="icon-btn danger" type="button" data-act="play-del" title="删除">×</button>
          </span>
        </div>
        <div class="smart-card-desc">
          <span class="smart-when">${remPlayWhen(t.schedule)}</span>
          <span class="smart-arrow">→</span>
          <span class="smart-then">${t.action === 'stop' ? '停止播放' : `播放${t.durationMin ? ` ${t.durationMin} 分钟` : ''}`}</span>
        </div>
        <div class="smart-card-desc rem-params" style="color:var(--muted-foreground)">
          设备 ${remEsc(remMachineName(t.deviceId))}
          · 下次 ${t.nextAt ? remPlayClock(t.nextAt) : '无'}
          · 来源 ${remEsc(t.origin || '')}
          <button class="btn small" type="button" data-act="play-detail" style="margin-left:8px">详情</button>
        </div>
        <div class="rem-playback-runs" hidden>
          ${mine.length ? mine.map(runLine).join('') : '<div class="hint">还没有执行记录</div>'}
          <div class="hint">计划：${remEsc(JSON.stringify(t.schedule || {}))}</div>
          ${t.command ? `<div class="hint">动作：${remEsc(JSON.stringify(t.command))}</div>` : ''}
        </div>
      </div>`;
    };
    // 骨架只建一次，之后只同步卡片：轮询时内容没变就不动 DOM。
    if (!again.dataset.ready) {
      again.innerHTML = `
        <div class="smart-manual-grid" data-play-grid="pending"></div>
        <div class="smart-manual-grid" data-play-grid="recent"></div>
        <div class="rem-play-sub">定时任务</div>
        <div class="smart-manual-grid" data-play-grid="tasks"></div>`;
      again.dataset.ready = '1';
      bindPlaybackActions(again);
    }
    const pendingCard = (list) => `<div class="smart-card rem-playback-wide${list.length ? '' : ' off'}" data-key="pending">
        <div class="smart-card-head"><strong>待执行倒计时</strong><span class="hint">${list.length} 条</span></div>
        ${list.length
          ? list.map((r) => `<div class="rem-playback-run">
                <span>${remEsc(remPlayClock(r.dueAt))}</span>
                <span>停止播放</span>
                <span>${remEsc(remMachineName(r.deviceId))}</span>
                <span class="hint">${remPlayLeft(r.dueAt)}</span>
              </div>`).join('')
          : '<div class="empty">没有待执行的倒计时。</div>'}
      </div>`;
    // 语音「放歌」「停下」这种一次性执行不属于任何任务卡片，只能在这里看到。
    // 固定高度滚动：列表再长也不撑高页面；每条右侧可单独删除。
    const recent = runs.slice().sort((a, b) => runTime(b) - runTime(a)).slice(0, 60);
    const recentCard = `<div class="smart-card rem-playback-wide" data-key="recent">
        <div class="smart-card-head"><strong>最近执行</strong><span class="hint">共 ${runs.length} 条 · 滚动查看最近 ${recent.length} 条</span></div>
        <div class="rem-playback-scroll">
        ${recent.length
          ? recent.map((r) => `<div class="rem-playback-run">
                <span>${remEsc(remPlayClock(r.updatedAt || r.dueAt))}</span>
                <span>${remEsc(r.action === 'stop' ? '停止播放' : '播放')}${r.parentRunId ? ' · 倒计时' : ''}</span>
                <span>${remEsc(remMachineName(r.deviceId))}</span>
                <span class="${r.status === 'failed' ? 'failed' : ''}">${remEsc(remRunStatus(r.status))}${r.reason ? ` · ${remEsc(r.reason)}` : ''}</span>
                <span class="rem-run-tail">
                  <span class="hint">${remEsc(r.origin === 'voice' ? '语音' : r.origin || '')}</span>
                  <button class="icon-btn" type="button" data-act="run-del" data-run="${remEsc(r.id)}" title="${REM_PLAY_ACTIVE.has(r.status) ? '执行中，先取消再删' : '删除这条记录'}">×</button>
                </span>
              </div>`).join('')
          : '<div class="empty">还没有执行记录。</div>'}
        </div>
      </div>`;
    // 删除一条记录后整张卡会重建，记住滚动位置再恢复，不然会跳回顶部。
    const oldScroll = again.querySelector('.rem-playback-scroll');
    const keepScroll = oldScroll ? oldScroll.scrollTop : 0;
    syncCards(again.querySelector('[data-play-grid="pending"]'), [pendingCard(pending)], '');
    syncCards(again.querySelector('[data-play-grid="recent"]'), [recentCard], '');
    syncCards(again.querySelector('[data-play-grid="tasks"]'), tasks.map(taskCard), '还没有定时播放任务。');
    const scrollEl = again.querySelector('.rem-playback-scroll');
    if (scrollEl && keepScroll) scrollEl.scrollTop = keepScroll;
  }

  // 事件委托绑在容器上（只绑一次），卡片被增量替换后依然有效。
  function bindPlaybackActions(box) {
    box.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-act]');
      if (!btn || !box.contains(btn)) return;
      const act = btn.dataset.act;
      if (act === 'run-del') {
        const runId = btn.dataset.run;
        if (!runId) return;
        if (!confirm('删除这条执行记录？')) return;
        try { await api('/api/admin/playback-schedule/runs/' + encodeURIComponent(runId), { method: 'DELETE' }); renderPlaybackSection(); }
        catch (e) { toast(e.message, 'err'); }
        return;
      }
      const card = btn.closest('[data-task]');
      const id = card ? card.dataset.task : '';
      if (act === 'play-edit' && id) { editPlaybackSchedules(id); return; }
      if (act === 'play-detail') {
        const detail = card && card.querySelector('.rem-playback-runs');
        if (detail) detail.hidden = !detail.hidden;
        return;
      }
      if (act === 'play-del' && id) {
        const strong = card.querySelector('strong');
        const name = (strong && strong.textContent) || '该任务';
        if (!confirm(`删除定时「${name}」？`)) return;
        try { await api('/api/admin/playback-schedule/' + id, { method: 'DELETE' }); renderPlaybackSection(); } catch (e) { toast(e.message, 'err'); }
      }
    });
    box.addEventListener('change', async (event) => {
      const input = event.target.closest('[data-act="play-toggle"]');
      if (!input) return;
      const card = input.closest('[data-task]');
      const id = card && card.dataset.task;
      if (!id) return;
      try {
        await api('/api/admin/playback-schedule/' + id, { method: 'PUT', body: JSON.stringify({ enabled: input.checked }) });
      } catch (e) { toast(e.message, 'err'); }
      renderPlaybackSection();
    });
  }

  function findReminder(id) {
    return (state.reminders || []).find((r) => r.id === id) || null;
  }

  // -------- 编辑弹窗（三段结构） --------
  function openReminderEditor(existing, kind) {
    const src = existing || {};
    const k = existing ? existing.kind : (kind === 'alarm' ? 'alarm' : 'reminder');
    const at = src.at || '07:00';
    const days = Array.isArray(src.days) && src.days.length ? src.days : [0, 1, 2, 3, 4, 5, 6];
    const onceDate = src.onceDate || '';
    const repeatMode = src.repeatMode || (onceDate ? 'once' : 'daily');
    const rings = state.reminderRings[k] || [];
    const machines = state.reminderMachines || [];
    const ringOpts = [{ id: '', name: '（不用铃声，仅 TTS）' }].concat(rings);
    // 新建时默认选中对应铃声组第一首（后台有铃声就自动用）；编辑时尊重已保存值，
    // 包括显式保存的空值（= 后台明确选择「不用铃声，仅 TTS」）。
    const curRing = src.ringId != null ? String(src.ringId) : (rings[0] ? rings[0].id : '');
    const machineOpts = [{ id: '', name: '（未指定）' }].concat(machines);
    const root = document.createElement('div');
    root.innerHTML = `<div class="overlay">
      <div class="card dialog" role="dialog" aria-modal="true">
        <div class="dialog-head">
          <h3>${existing ? '编辑' : '新建'}${k === 'alarm' ? '闹钟' : '提醒'}</h3>
          <button class="icon-btn" type="button" data-close>×</button>
        </div>
        <div class="dialog-body">
          <label class="field"><span>名称</span><input type="text" data-f="name" value="${remEsc(src.name || '')}" maxlength="40"></label>
          <label class="field"><span>触发时间</span><input type="time" data-f="at" value="${remEsc(at)}"></label>
          <div class="field"><span>重复</span>
            <div class="row gap-2">
              <label><input type="radio" name="rem-repeat" value="daily"${repeatMode !== 'once' ? ' checked' : ''}> 每天/指定星期</label>
              <label><input type="radio" name="rem-repeat" value="once"${repeatMode === 'once' ? ' checked' : ''}> 仅一次（指定日期）</label>
            </div>
          </div>
          <div class="field" data-days><span>星期</span><div class="row gap-2">${REM_DAYS.map(([v, n]) => `<label><input type="checkbox" data-day="${v}"${days.includes(v) ? ' checked' : ''}> ${n}</label>`).join('')}</div></div>
          <div class="field" data-once hidden><span>日期</span><input type="date" data-f="onceDate" value="${remEsc(onceDate)}"></div>
          <label class="field"><span>播报内容（TTS）</span><input type="text" data-f="text" value="${remEsc(src.text || '')}" maxlength="200"></label>
          ${k === 'alarm'
            ? `<label class="field"><span>持续分钟（闹钟循环总时长）</span><input type="number" data-f="durationMin" min="1" max="15" value="${Math.round((src.durationSec || 300) / 60)}"></label>`
            : `<label class="field"><span>响几次（提醒播报次数）</span><input type="number" data-f="repeat" min="1" max="20" value="${Number(src.repeat || 3)}"></label>`}
          <label class="field"><span>停顿秒数（每轮之间）</span><input type="number" data-f="gapSec" min="0" max="60" value="${Number(src.gapSec != null ? src.gapSec : 3)}"></label>
          <label class="field"><span>铃声</span><select data-f="ringId">${ringOpts.map((o) => `<option value="${remEsc(o.id)}"${o.id === curRing ? ' selected' : ''}>${remEsc(o.name)}</option>`).join('')}</select></label>
          <label class="field"><span>目标设备</span><select data-f="deviceId">${machineOpts.map((o) => `<option value="${remEsc(o.id)}"${o.id === (src.deviceId || '') ? ' selected' : ''}>${remEsc(o.name)}</option>`).join('')}</select></label>
        </div>
        <div class="dialog-foot">
          <button class="btn" type="button" data-cancel>取消</button>
          <button class="btn primary" type="button" data-save>保存</button>
        </div>
      </div>
    </div>`;
    document.body.appendChild(root);
    const q = (sel) => root.querySelector(sel);
    const close = () => root.remove();
    q('[data-close]').onclick = close;
    q('[data-cancel]').onclick = close;
    root.querySelector('.overlay').addEventListener('click', (e) => { if (e.target.classList.contains('overlay')) close(); });
    const daysBox = q('[data-days]'), onceBox = q('[data-once]');
    const sync = () => {
      const once = root.querySelector('input[name="rem-repeat"]:checked').value === 'once';
      daysBox.hidden = once; onceBox.hidden = !once;
    };
    root.querySelectorAll('input[name="rem-repeat"]').forEach((el) => el.addEventListener('change', sync));
    sync();
    q('[data-save]').addEventListener('click', async () => {
      const val = (f) => { const el = q(`[data-f="${f}"]`); return el ? el.value : ''; };
      const mode = root.querySelector('input[name="rem-repeat"]:checked').value;
      const payload = {
        kind: k,
        name: val('name'),
        at: val('at'),
        repeatMode: mode,
        text: val('text'),
        ringId: val('ringId'),
        deviceId: val('deviceId'),
        gapSec: Number(val('gapSec')),
        onceDate: mode === 'once' ? val('onceDate') : '',
        days: mode === 'daily' ? Array.from(root.querySelectorAll('[data-day]:checked')).map((el) => Number(el.dataset.day)) : [],
        enabled: existing ? existing.enabled : true,
      };
      if (k === 'alarm') payload.durationSec = Number(val('durationMin')) * 60;
      else payload.repeat = Number(val('repeat'));
      if (mode === 'once' && !payload.onceDate) return toast('请选择单次日期', 'err');
      if (mode === 'daily' && !payload.days.length) return toast('至少选一个星期', 'err');
      if (!payload.deviceId) return toast('请选择目标设备', 'err');
      try {
        if (existing) await api(`/api/admin/reminders/${encodeURIComponent(existing.id)}`, { method: 'PUT', body: JSON.stringify(payload) });
        else await api('/api/admin/reminders', { method: 'POST', body: JSON.stringify(payload) });
        root.remove();
        state.reminders = null;
        await loadReminders(true);
        toast('已保存', 'ok');
      } catch (error) { toast(error.message, 'err'); }
    });
  }

  // 对外统一入口
  function openReminder(existing, kind) { return openReminderEditor(existing, kind); }

  // -------- 停止方式设置弹窗 --------
  function openStopModeSettings() {
    const cur = (state.reminderSettings || {}).stopMode || 'any_key';
    const root = document.createElement('div');
    root.innerHTML = `<div class="overlay">
      <div class="card dialog" role="dialog" aria-modal="true">
        <div class="dialog-head">
          <h3>停止方式设置</h3>
          <button class="icon-btn" type="button" data-close>×</button>
        </div>
        <div class="dialog-body">
          <p class="hint">全局统一决定闹钟/提醒响铃时按键如何停止。改动对所有条目生效。</p>
          ${REM_STOP_MODES.map(([v, label]) => `<label class="field"><input type="radio" name="rem-stop" value="${v}"${v === cur ? ' checked' : ''}> ${remEsc(label)}</label>`).join('')}
        </div>
        <div class="dialog-foot">
          <button class="btn" type="button" data-cancel>取消</button>
          <button class="btn primary" type="button" data-save>保存</button>
        </div>
      </div>
    </div>`;
    document.body.appendChild(root);
    const q = (s) => root.querySelector(s);
    const close = () => root.remove();
    q('[data-close]').onclick = close; q('[data-cancel]').onclick = close;
    q('[data-save]').addEventListener('click', async () => {
      const stopMode = root.querySelector('input[name="rem-stop"]:checked').value;
      try {
        await api('/api/admin/reminders/settings', { method: 'PUT', body: JSON.stringify({ stopMode }) });
        root.remove();
        state.reminderSettings = { stopMode };
        renderReminders();
        toast('已保存', 'ok');
      } catch (error) { toast(error.message, 'err'); }
    });
  }

  // -------- 铃声库弹窗 --------
  function openRingLibrary() {
    const root = document.createElement('div');
    root.innerHTML = `<div class="overlay">
      <div class="card dialog wide" role="dialog" aria-modal="true">
        <div class="dialog-head">
          <h3>铃声库</h3>
          <button class="icon-btn" type="button" data-close>×</button>
        </div>
        <div class="dialog-body" id="rem-ring-body">
          <p class="hint">分「闹钟铃声」和「提醒铃声」两组上传；上传后自动转码为固件可播格式。</p>
          ${['alarm', 'reminder'].map((kind) => `
            <div class="card smart-section">
              <h3>${kind === 'alarm' ? '闹钟铃声' : '提醒铃声'}</h3>
              <div class="row gap-2" style="align-items:center;margin-bottom:8px">
                <input type="file" accept="audio/*" data-ring-file="${kind}">
                <input type="text" data-ring-name="${kind}" placeholder="铃声名称" maxlength="40">
                <button class="btn small primary" type="button" data-ring-upload="${kind}" title="上传期间按钮会锁定，请勿重复点击">上传</button>
              </div>
              <div class="esp-upload-progress" data-ring-progress="${kind}" hidden>
                <div class="esp-upload-track"><span data-ring-fill="${kind}"></span></div>
                <div class="esp-upload-text" data-ring-text="${kind}">准备上传…</div>
              </div>
              <div data-ring-list="${kind}"></div>
            </div>`).join('')}
        </div>
        <div class="dialog-foot">
          <button class="btn" type="button" data-cancel>关闭</button>
        </div>
      </div>
    </div>`;
    document.body.appendChild(root);
    const q = (s) => root.querySelector(s);
    const uploading = new Set();          // 每组同时只允许一个上传，防止连点生成重复铃声
    const progressTimers = {};
    const setProgress = (kind, pct, text) => {
      const box = q(`[data-ring-progress="${kind}"]`);
      if (!box) return;
      box.hidden = false;
      const fill = q(`[data-ring-fill="${kind}"]`);
      if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
      const label = q(`[data-ring-text="${kind}"]`);
      if (label) label.textContent = text;
    };
    const hideProgress = (kind) => {
      const box = q(`[data-ring-progress="${kind}"]`);
      if (box) box.hidden = true;
      const fill = q(`[data-ring-fill="${kind}"]`);
      if (fill) fill.style.width = '0%';
      if (progressTimers[kind]) { clearTimeout(progressTimers[kind]); progressTimers[kind] = 0; }
    };
    // 预览播放：同一时刻只播一条；关闭弹窗 / 上传 / 删除时自动停播。
    // 直接播服务端给的 url（同源接口带 cookie，绝对 URL 走 <audio> 不受 CORS 限制）。
    let ringAudio = null;
    let playingKey = '';
    const resetPlayButtons = () => {
      root.querySelectorAll('[data-ring-play]').forEach((b) => {
        b.textContent = '▶';
        b.classList.remove('ring-playing');
        b.title = '预览播放';
      });
    };
    const stopRingPreview = () => {
      const audio = ringAudio;
      ringAudio = null;   // 先置空：stop 时浏览器可能派发 error，避免误报
      playingKey = '';
      resetPlayButtons();
      if (audio) {
        try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (_) {}
      }
    };
    const toggleRingPreview = (btn) => {
      const kind = btn.dataset.ringPlay, id = btn.dataset.ringId;
      const url = btn.dataset.ringUrl || '';
      const key = `${kind}:${id}`;
      if (!url) { toast('该铃声没有可播放文件', 'err'); return; }
      if (playingKey === key) { stopRingPreview(); return; }
      stopRingPreview();
      const audio = new Audio();
      audio.preload = 'auto';
      audio.src = url;
      audio.addEventListener('ended', () => { if (ringAudio === audio) stopRingPreview(); });
      audio.addEventListener('error', () => {
        if (ringAudio !== audio) return;
        stopRingPreview();
        toast('铃声预览失败', 'err');
      });
      ringAudio = audio;
      playingKey = key;
      btn.textContent = '⏸';
      btn.classList.add('ring-playing');
      btn.title = '停止预览';
      const p = audio.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          if (ringAudio !== audio) return;
          stopRingPreview();
          toast('无法播放该铃声', 'err');
        });
      }
    };

    const close = () => {
      stopRingPreview();
      Object.keys(progressTimers).forEach((k) => clearTimeout(progressTimers[k]));
      root.remove();
    };
    q('[data-close]').onclick = close; q('[data-cancel]').onclick = close;

    const renderLists = () => {
      stopRingPreview();   // 列表重建会换掉按钮节点，先停播避免状态残留
      ['alarm', 'reminder'].forEach((kind) => {
        const list = (state.reminderRings[kind] || []);
        const box = q(`[data-ring-list="${kind}"]`);
        box.innerHTML = list.length ? list.map((r) => `<div class="row gap-2" style="align-items:center;padding:4px 0">
          <button class="icon-btn ring-preview" type="button" data-ring-play="${kind}"
            data-ring-id="${remEsc(r.id)}" data-ring-url="${remEsc(r.url || '')}"
            title="预览播放" ${r.url ? '' : 'disabled'}>▶</button>
          <span>${remEsc(r.name)}</span>
          <span class="muted" style="font-size:12px">${Math.round((r.durationMs || 0) / 1000)}s</span>
          <button class="icon-btn danger" type="button" data-ring-del="${kind}" data-ring-id="${remEsc(r.id)}">×</button>
        </div>`).join('') : '<div class="empty">还没有铃声</div>';
      });
    };
    renderLists();

    root.querySelectorAll('[data-ring-upload]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const kind = btn.dataset.ringUpload;
        if (uploading.has(kind)) return;
        const fileEl = q(`[data-ring-file="${kind}"]`);
        const nameEl = q(`[data-ring-name="${kind}"]`);
        const file = fileEl.files && fileEl.files[0];
        if (!file) return toast('请选择音频文件', 'err');
        if (progressTimers[kind]) { clearTimeout(progressTimers[kind]); progressTimers[kind] = 0; }
        uploading.add(kind);
        stopRingPreview();
        btn.disabled = true;
        btn.classList.add('is-busy');
        btn.textContent = '上传中…';
        fileEl.disabled = true;
        nameEl.disabled = true;
        root.querySelectorAll(`[data-ring-del="${kind}"]`).forEach((b) => { b.disabled = true; });
        root.querySelectorAll(`[data-ring-play="${kind}"]`).forEach((b) => { b.disabled = true; });
        setProgress(kind, 3, '准备上传…');
        const form = new FormData();
        form.append('file', file);
        try {
          const result = await remUploadWithProgress(
            `/api/admin/reminders/rings/${kind}?name=${encodeURIComponent(nameEl.value || file.name)}`,
            form,
            (pct, text) => setProgress(kind, pct, text),
          );
          const data = await api('/api/admin/reminders');
          state.reminderRings = data.rings || state.reminderRings;
          fileEl.value = ''; nameEl.value = '';
          renderLists();
          setProgress(kind, 100, '上传完成');
          toast((result && result.msg) || '铃声已上传', 'ok');
          progressTimers[kind] = setTimeout(() => hideProgress(kind), 900);
        } catch (error) {
          hideProgress(kind);
          toast(error.message, 'err');
        } finally {
          uploading.delete(kind);
          btn.disabled = false;
          btn.classList.remove('is-busy');
          btn.textContent = '上传';
          fileEl.disabled = false;
          nameEl.disabled = false;
          root.querySelectorAll(`[data-ring-del="${kind}"]`).forEach((b) => { b.disabled = false; });
          root.querySelectorAll(`[data-ring-play="${kind}"]`).forEach((b) => { b.disabled = false; });
        }
      });
    });
    // 用事件委托：renderLists() 会替换列表节点，直接绑定会让上传后的按钮失效。
    root.addEventListener('click', async (event) => {
      const playBtn = event.target.closest('[data-ring-play]');
      if (playBtn) {
        if (!playBtn.disabled) toggleRingPreview(playBtn);
        return;
      }
      const btn = event.target.closest('[data-ring-del]');
      if (!btn || btn.disabled) return;
      const kind = btn.dataset.ringDel, id = btn.dataset.ringId;
      try {
        btn.disabled = true;
        if (playingKey === `${kind}:${id}`) stopRingPreview();
        await api(`/api/admin/reminders/rings/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        const data = await api('/api/admin/reminders');
        state.reminderRings = data.rings || state.reminderRings;
        renderLists();
        toast('已删除', 'ok');
      } catch (error) { toast(error.message, 'err'); }
      finally { if (btn.isConnected) btn.disabled = false; }
    });
  }

  function bindRemindersOnce() {
    if (bindRemindersOnce.done) return;
    bindRemindersOnce.done = true;
    $('rem-reload').addEventListener('click', () => loadReminders(true).then(() => toast('已刷新', 'ok')).catch((e) => toast(e.message, 'err')));
    $('rem-new-alarm').addEventListener('click', () => openReminder(null, 'alarm'));
    $('rem-new-reminder').addEventListener('click', () => openReminder(null, 'reminder'));
    $('rem-settings').addEventListener('click', openStopModeSettings);
    $('rem-rings').addEventListener('click', openRingLibrary);
    $('rem-body').addEventListener('click', async (event) => {
      const trigger = event.target.closest('[data-act]');
      if (!trigger) return;
      if (trigger.dataset.act === 'toggle') return; // change 处理
      const host = trigger.closest('[data-id]');
      const item = host ? findReminder(host.dataset.id) : null;
      if (!item) return;
      const act = trigger.dataset.act;
      try {
        if (act === 'edit') return openReminder(item, item.kind);
        if (act === 'copy') {
          const copy = { ...item }; delete copy.id; delete copy.lastFiredAt; delete copy.lastResult;
          copy.name = item.name + ' 副本';
          await api('/api/admin/reminders', { method: 'POST', body: JSON.stringify(copy) });
        } else if (act === 'del') {
          if (!confirm(`确定删除「${item.name}」？`)) return;
          await api(`/api/admin/reminders/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        } else if (act === 'skip') {
          await api(`/api/admin/reminders/${encodeURIComponent(item.id)}/skip`, { method: 'POST', body: '{}' });
        } else if (act === 'try') {
          await api(`/api/admin/reminders/${encodeURIComponent(item.id)}/try`, { method: 'POST', body: '{}' });
        }
        state.reminders = null;
        await loadReminders(true);
        if (act !== 'copy') toast('已完成', 'ok');
      } catch (error) { toast(error.message, 'err'); }
    });
    $('rem-body').addEventListener('change', async (event) => {
      const input = event.target;
      if (input.dataset.act !== 'toggle') return;
      const host = input.closest('[data-id]');
      const item = host ? findReminder(host.dataset.id) : null;
      if (!item) return;
      try {
        await api(`/api/admin/reminders/${encodeURIComponent(item.id)}/enabled`, {
          method: 'PATCH', body: JSON.stringify({ enabled: input.checked }),
        });
        item.enabled = input.checked;
        renderReminders();
        toast(input.checked ? '已启用' : '已停用', 'ok');
      } catch (error) { toast(error.message, 'err'); input.checked = !input.checked; }
    });
  }
