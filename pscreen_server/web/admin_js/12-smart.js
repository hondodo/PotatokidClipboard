'use strict';

  // 「智能」Tab：手动控制（点一下执行一组动作）+ 自动化（条件满足自动执行）。
  //
  // 数据来自 /api/admin/scenes；动作编辑复用 04-ha.js 的 openEntityPicker（与
  // ESP「插入实体」同一个窗口）和 /api/admin/remote/devices 的能力表，
  // 保证后台配的动作和小屏按键可用命令一致。
  //
  // 触发编辑是「规则卡片」结构：规则内 AND、规则间 OR。服务端每 15 秒（可配）
  // 轮询一次 HA 状态，所以实体状态条件不是秒级，界面上要写明轮询间隔。

  const SMART_MAX_RULES = 8;
  const SMART_MAX_CONDITIONS_PER_RULE = 8;
  const SMART_MAX_CONDITIONS_TOTAL = 16;
  // 手动控制的执行分支：与后台触发条件共用 UI 组件，但只允许即时可读的条件。
  const SMART_MAX_BRANCHES = 8;
  const SMART_BRANCH_COND_LABEL = {
    ha_state: '实体状态', window: '允许触发时间',
  };

  state.scenes = null;
  state.sceneSettings = null;
  state.smartPresence = null;
  // 遥控设备目录与 ESP 页共用同一份（都在 /api/admin/remote/devices）。
  // 之前这里单独存 state.smartRemote，两页各拉一次、各缓存一份；任一页拉失败
  // 就把它设成 []，而 [] 是 truthy，之后就再也不重试——表现为「第一次能看到，
  // 切到别的页再回来选项就没了」。现在别名指向 ESP 那份，一处加载处处可用。
  state.smartRemote = state.espRemoteDevices || null;

  const SMART_HA_ACTIONS = [
    ['turn_on', '开'],
    ['turn_off', '关'],
    ['toggle', '切换'],
    ['run', '执行'],
    ['set_temperature(+0.5)', '温度 +0.5'],
    ['set_temperature(-0.5)', '温度 −0.5'],
    ['set_percentage(+25)', '数值 +25'],
    ['set_percentage(-25)', '数值 −25'],
    ['brightness(+10)', '亮度 +10%'],
    ['brightness(-10)', '亮度 −10%'],
    ['color_temp(+500)', '色温 +500K'],
    ['color_temp(-500)', '色温 −500K'],
    ['set_position(+25)', '开合 +25%'],
    ['set_position(-25)', '开合 −25%'],
    ['fan_oscillate(true)', '开启摇头'],
    ['fan_oscillate(false)', '关闭摇头'],
    ['volume_up', '音量 +'],
    ['volume_down', '音量 −'],
    ['volume_set', '设定音量'],
    ['volume_mute', '静音'],
    ['media_play_pause', '播放/暂停'],
    ['media_next_track', '下一集'],
    ['media_previous_track', '上一集'],
    ['select_source', '切换信源'],
    ['next_effect', '下个效果'],
    // 绝对设值动作：动作名本身就是 service，具体值填在「参数」里。
    // 封装（如灯的「二档」）翻译出来就是这种 {action:'brightness', param:'30'}；
    // 下拉缺这些项时，选完封装会显示空白，看着像没填。必须与服务端 ACTION_SPECS 同步。
    ['brightness', '设亮度'],
    ['color_temp', '设色温'],
    ['set_position', '设开合度'],
    ['set_percentage', '设百分比'],
    ['set_temperature', '设温度'],
    ['set_hvac_mode', '设空调模式'],
    ['set_operation_mode', '设运行模式'],
    ['fan_mode', '设风扇模式'],
    ['notify', '打开应用'],
    ['select_option', '选择选项'],
    ['number_set', '设数值'],
  ];

  const SMART_PRESENCE_LABEL = {
    present: '有人',
    absent: '无人',
  };

  function smartClock(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    const now = new Date();
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    if (d.toDateString() === now.toDateString()) return hm;
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
  }

  function smartResultText(scene) {
    if (scene.kind === 'manual') {
      if (!scene.lastRunAt) return '还没执行过';
      if (scene.lastResult === 'ok') return `最近 ${smartClock(scene.lastRunAt)} 成功`;
      return `最近 ${smartClock(scene.lastRunAt)} 失败`;
    }
    if (!scene.enabled) return '已停用';
    if (!scene.lastRunAt) return '还没触发过';
    if (scene.lastResult === 'ok') return `最近 ${smartClock(scene.lastRunAt)} 成功`;
    if (scene.lastResult === 'partial') return `最近 ${smartClock(scene.lastRunAt)} 部分失败`;
    return `最近 ${smartClock(scene.lastRunAt)} 失败`;
  }

  async function loadScenes(force = false) {
    if (state.scenes && !force) { renderSmart(); return; }
    const body = $('smart-body');
    if (body && !state.scenes) body.innerHTML = '<div class="empty">加载中…</div>';
    const [data] = await Promise.all([
      api('/api/admin/scenes'),
      // 动作编辑器要用：HA 实体目录 + 遥控目标能力表。已有缓存就不再重取——
      // 实体目录上千条，每次保存都重拉会让「点保存」到「弹窗关闭」空好几秒。
      state.haEntities ? null : loadHaEntities().catch(() => {}),
      state.smartRemote ? null : loadSmartRemote().catch(() => {}),
    ]);
    state.scenes = data.scenes || [];
    state.sceneSettings = data.settings || { occupiedWindowSec: 90 };
    state.smartPresence = data.presence || [];
    renderSmart();
  }

  async function loadSmartRemote(force = false) {
    // 与 ESP 页共用缓存：任一侧加载过，另一侧直接用，不再各拉一份。
    if (state.espRemoteDevices && !force) {
      state.smartRemote = state.espRemoteDevices;
      return state.smartRemote;
    }
    // 请求成功才写缓存（含真实的空列表）。异常不会走到这里，由调用处的 catch
    // 兜住并保留旧值——避免「刷新失败 → 缓存被清成 [] → 选项凭空消失」。
    const data = await api('/api/admin/remote/devices');
    state.espRemoteDevices = data.devices || [];
    state.smartRemote = state.espRemoteDevices;
    return state.smartRemote;
  }

  // 与 ESP 按键一致的默认参数：枚举取第一项、数字取下限、文本留空。
  function smartDefaultRemoteParam(cap) {
    const arg = cap && cap.args && cap.args[0];
    if (!arg) return '';
    if (arg.type === 'number') return String(arg.min == null ? 0 : arg.min);
    if (arg.type === 'text') return '';
    const first = (arg.options || [])[0];
    return first ? first.value : '';
  }

  // ------------------------------------------------------------ 列表渲染

  function renderSmart() {
    const body = $('smart-body');
    if (!body) return;
    if (!state.scenes) { body.innerHTML = '<div class="empty">加载中…</div>'; return; }
    const manuals = state.scenes.filter((item) => item.kind === 'manual');
    const autos = state.scenes.filter((item) => item.kind === 'auto');
    // 手动控制被别的场景当动作引用的次数：卡片上标出来，删之前心里有数。
    const usedBy = new Map();
    state.scenes.forEach((item) => {
      (item.actions || []).forEach((action) => {
        if (!action || action.type !== 'scene') return;
        usedBy.set(action.sceneId, (usedBy.get(action.sceneId) || 0) + 1);
      });
    });
    const running = autos.filter((item) => item.enabled).length;
    const windowSec = (state.sceneSettings && state.sceneSettings.occupiedWindowSec) || 90;
    $('smart-hint').textContent = `手动控制 ${manuals.length} 个 · 自动化 ${autos.length} 个（${running} 个已开启）`
      + ` · 感应实体 ${(state.smartPresence || []).length} 个（判空闲窗口 ${windowSec} 秒）`;

    body.innerHTML = `
      <div class="card smart-section">
        <h3>手动控制 <span class="muted">点「执行」立即跑一遍，可以反复用</span></h3>
        ${manuals.length
          ? `<div class="smart-manual-grid">${manuals.map((item) => smartManualCard(item, usedBy.get(item.id) || 0)).join('')}</div>`
          : '<div class="empty">还没有手动控制。点右上角「+ 手动控制」建一个，比如「回家模式：开客厅灯 + 中控切首页 + 开夜灯」。</div>'}
      </div>
      <div class="card smart-section">
        <h3>自动化 <span class="muted">条件满足时自己执行，关掉开关立即停用</span></h3>
        ${autos.length
          ? `<div class="smart-manual-grid">${autos.map(smartAutoRow).join('')}</div>`
          : '<div class="empty">还没有自动化。点右上角「+ 自动化」建一个，比如「小屏持续有人 10 秒 → 开客厅灯」，或「每天 22:00 → 中控切首页」。</div>'}
      </div>`;
  }

  function smartManualCard(scene, refCount = 0) {
    const mainActions = scene.actionTexts || [];
    const branchTexts = Array.isArray(scene.branchTexts) ? scene.branchTexts : [];
    const branchCount = branchTexts.length;
    const mainCount = mainActions.length;
    // 正文第一行直接给统计，配了分支却只显示「（没有动作）」太误导。
    const stat = `${branchCount} 个条件分支 · ${mainCount} 个分支外动作`;
    // 完整描述（hover title）把各分支条件、分支动作、兜底动作都列出来。
    const detail = [];
    branchTexts.forEach((branch, i) => {
      const when = branch.when || '—';
      const acts = (branch.actions || []).join('、') || '空动作';
      detail.push(`分支${i + 1}${branch.name ? `「${branch.name}」` : ''}：当 ${when} → ${acts}`);
    });
    if (mainCount) detail.push(`分支外动作：${mainActions.join('、')}`);
    if (!detail.length) detail.push('（没有动作）');
    const failed = scene.lastResult && scene.lastResult !== 'ok' && scene.lastRunAt;
    return `<div class="smart-card" data-id="${esc(scene.id)}">
      <div class="smart-card-head">
        <strong title="${esc(scene.name)}">${esc(scene.name)}</strong>
        <span class="smart-card-ops">
          <button class="icon-btn" type="button" data-act="copy" title="复制一份">⧉</button>
          <button class="icon-btn" type="button" data-act="edit" title="编辑">✎</button>
          <button class="icon-btn danger" type="button" data-act="del" title="删除">×</button>
        </span>
      </div>
      <div class="smart-card-desc" title="${esc(detail.join('\n'))}">
        <span class="smart-branch-stat">${esc(stat)}</span>
        <span class="smart-card-summary">${esc(detail.join('；'))}</span>
      </div>
      ${refCount ? `<div class="smart-ref">被 ${refCount} 处动作引用</div>` : ''}
      <div class="smart-card-foot">
        <button class="btn small primary" type="button" data-act="run">执行</button>
        <span class="smart-status${failed ? ' failed' : ''}">${esc(smartResultText(scene))}</span>
      </div>
    </div>`;
  }

  function smartAutoRow(scene) {
    const actions = (scene.actionTexts || []).join('、') || '（没有动作）';
    const failed = scene.enabled && scene.lastResult && scene.lastResult !== 'ok';
    // 与「手动控制」同一套卡片骨架，避免紧凑列表让人误以为还没添加。
    // 开关放在标题左侧，执行/编辑/删除放底部，和手动卡片的「执行」按钮位置对齐。
    return `<div class="smart-card smart-auto-card${scene.enabled ? '' : ' off'}" data-id="${esc(scene.id)}">
      <div class="smart-card-head">
        <label class="smart-switch" title="${scene.enabled ? '点一下停用' : '点一下启用'}">
          <input type="checkbox" data-act="toggle"${scene.enabled ? ' checked' : ''}>
          <span></span>
        </label>
        <strong title="${esc(scene.name)}">${esc(scene.name)}</strong>
        <span class="smart-card-ops">
          <button class="icon-btn" type="button" data-act="copy" title="复制一份">⧉</button>
          <button class="icon-btn" type="button" data-act="edit" title="编辑">✎</button>
          <button class="icon-btn danger" type="button" data-act="del" title="删除">×</button>
        </span>
      </div>
      <div class="smart-card-desc smart-auto-desc" title="当 ${esc(scene.triggerText || '—')} → ${esc(actions)}">
        <span class="smart-when">当 ${esc(scene.triggerText || '—')}</span>
        <span class="smart-arrow">→</span>
        <span class="smart-then">${esc(actions)}</span>
      </div>
      <div class="smart-card-foot">
        <button class="btn small primary" type="button" data-act="run">执行</button>
        <span class="smart-status${failed ? ' failed' : ''}">${esc(smartResultText(scene))}</span>
      </div>
    </div>`;
  }

  function findSceneById(id) {
    return (state.scenes || []).find((item) => item.id === id) || null;
  }

  function bindSmartOnce() {
    if (bindSmartOnce.done) return;
    bindSmartOnce.done = true;
    $('smart-reload').addEventListener('click', () => {
      loadScenes(true).then(() => toast('已刷新', 'ok')).catch((error) => toast(error.message, 'error'));
      loadSmartRemote(true).catch(() => {});
    });
    $('smart-new-manual').addEventListener('click', () => openSceneEditor(null, 'manual'));
    $('smart-new-auto').addEventListener('click', () => openSceneEditor(null, 'auto'));
    $('smart-presence').addEventListener('click', openPresencePanel);

    $('smart-body').addEventListener('click', async (event) => {
      const trigger = event.target.closest('[data-act]');
      if (!trigger) return;
      // 开关是 checkbox，click 会被后面的 change 处理，这里跳过避免执行两次。
      if (trigger.dataset.act === 'toggle') return;
      const host = trigger.closest('[data-id]');
      const scene = host ? findSceneById(host.dataset.id) : null;
      if (!scene) return;
      const act = trigger.dataset.act;
      if (act === 'edit') return openSceneEditor(scene);
      if (act === 'copy') return copyScene(scene);
      if (act === 'del') return deleteScene(scene);
      if (act === 'run') return runSceneNow(scene, trigger);
    });

    $('smart-body').addEventListener('change', async (event) => {
      const input = event.target;
      if (input.dataset.act !== 'toggle') return;
      const host = input.closest('[data-id]');
      const scene = host ? findSceneById(host.dataset.id) : null;
      if (!scene) return;
      const enabled = input.checked;
      try {
        await api(`/api/admin/scenes/${encodeURIComponent(scene.id)}/enabled`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled }),
        });
        scene.enabled = enabled;
        if (!enabled) scene.lastResult = '';
        renderSmart();
        toast(enabled ? '已开启' : '已停用', 'ok');
      } catch (error) {
        input.checked = !enabled;
        toast(error.message, 'error');
      }
    });
  }

  async function deleteScene(scene) {
    const ok = window.confirm(`删除「${scene.name}」？删除后无法恢复。`);
    if (!ok) return;
    try {
      await api(`/api/admin/scenes/${encodeURIComponent(scene.id)}`, { method: 'DELETE' });
      state.scenes = state.scenes.filter((item) => item.id !== scene.id);
      renderSmart();
      toast('已删除', 'ok');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  /**
   * 执行。成功只 toast，失败弹逐步结果 —— 日常点一次不该被弹窗打断，
   * 但失败必须能看清是哪一步、为什么，否则用户只能瞎猜。
   *
   * 动作里可能带「等待 N 秒」，点下去到出结果可能好几秒，按钮要自己说明在干活。
   */
  async function runSceneNow(scene, btn) {
    const restore = setBtnBusy(btn, '执行中…');
    try {
      const result = await api(`/api/admin/scenes/${encodeURIComponent(scene.id)}/run`, { method: 'POST' });
      scene.lastRunAt = Date.now();
      scene.lastResult = result.result;
      scene.runCount = (scene.runCount || 0) + 1;
      renderSmart();
      if (result.ok) {
        toast(`已执行 ${result.steps.length} 个动作`, 'ok');
        return;
      }
      showSceneResult(scene, result);
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      restore();
    }
  }

  function showSceneResult(scene, result) {
    const box = document.createElement('div');
    box.className = 'smart-result';
    box.innerHTML = `<p class="smart-result-head">「${esc(scene.name)}」执行结果：${
      result.result === 'partial' ? '部分动作失败（后面的已按「失败即停」跳过）' : '执行失败'
    }</p>`
      + '<ol class="smart-result-steps">'
      + result.steps.map((step) => `<li class="step-${esc(step.status)}">
          <span class="step-no">${step.i}</span>
          <span class="step-label">${esc(step.label)}</span>
          <span class="step-status">${step.status === 'ok' ? `${step.ms}ms` : esc(step.error || '失败')}</span>
        </li>`).join('')
      + '</ol>';
    openDialog({
      title: '执行结果',
      content: box,
      saveLabel: '知道了',
      onSave: async () => {},
    });
  }

  // ------------------------------------------------------------ 人体感应实体

  /**
   * 每日「有人」次数柱状图（仿语音训练页的每日趋势）：多设备同一天并排画柱，
   * 悬浮 title 看每台的具体数字。数据来自 presence-YYYY-MM-DD.jsonl。
   */
  function presenceDailySvg(history) {
    const days = history.days || [];
    const devices = history.devices || [];
    const colors = ['#2dd4bf', '#60a5fa', '#f59e0b'];
    const w = 640; const h = 200; const padL = 46; const padB = 40; const padT = 14; const padR = 12;
    const plotW = w - padL - padR; const plotH = h - padT - padB;
    const totals = days.map((_, i) => devices.reduce((sum, d) => sum + (d.enters[i] || 0), 0));
    const max = Math.max(1, ...totals);
    const n = Math.max(1, days.length);
    const slot = plotW / n;
    const cols = Math.max(1, devices.length);
    const bw = Math.max(3, Math.min(16, (slot - 8) / cols - 2));
    const groupW = cols * (bw + 2) - 2;
    const yOf = (v) => padT + plotH - (v / max) * plotH;
    let s = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px;display:block" role="img" aria-label="每日有人次数">`;
    for (let i = 0; i <= 4; i += 1) {
      const v = Math.round(max * i / 4); const y = yOf(v);
      s += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--line)" stroke-width="1"/>`;
      s += `<text x="${padL - 6}" y="${y + 3}" text-anchor="end" font-size="11" fill="var(--muted)">${v}</text>`;
    }
    days.forEach((day, i) => {
      const cx = padL + slot * i + slot / 2;
      const x0 = cx - groupW / 2;
      devices.forEach((d, k) => {
        const v = d.enters[i] || 0;
        if (!v) return;
        const y = yOf(v);
        s += `<rect x="${x0 + k * (bw + 2)}" y="${y}" width="${bw}" height="${padT + plotH - y}" fill="${colors[k % colors.length]}" opacity="0.9"><title>${day} ${esc(d.name)} ${v} 次</title></rect>`;
      });
      s += `<text x="${cx}" y="${h - padB + 14}" text-anchor="middle" font-size="9" fill="var(--muted)">${day.slice(5)}</text>`;
      if (totals[i] > 0) {
        s += `<text x="${cx}" y="${yOf(totals[i]) - 4}" text-anchor="middle" font-size="10" fill="var(--text)">${totals[i]}</text>`;
      }
    });
    s += `<text x="${padL}" y="${h - 4}" font-size="11" fill="var(--muted)">日期 · 每根柱=当天「有人」次数（多设备并排）· 纵轴=次数</text>`;
    s += '</svg>';
    const legend = devices.map((d, k) => `<span style="display:inline-flex;align-items:center;gap:4px;margin-right:12px;font-size:12px"><i style="width:10px;height:10px;background:${colors[k % colors.length]};display:inline-block;border-radius:2px"></i>${esc(d.name)}</span>`).join('');
    return `${legend ? `<div style="margin:0 0 4px">${legend}</div>` : ''}${s}`;
  }

  async function openPresencePanel() {
    const entities = state.smartPresence || [];
    const windowSec = (state.sceneSettings && state.sceneSettings.occupiedWindowSec) || 90;
    const haPollSec = (state.sceneSettings && state.sceneSettings.haPollSec) || 15;
    // 近 7 天有人次数：接口失败（服务端还没更新）时只显示状态卡片，不影响原有功能。
    let history = null;
    try { history = await api('/api/admin/esp/presence/history?days=7'); } catch (_) { history = null; }
    const historyById = new Map(((history && history.devices) || []).map((item) => [item.deviceId, item]));
    const chartCard = history
      ? `<div class="card" style="margin:0 0 12px">
          <h4 style="margin:0 0 6px">每日有人次数（近 ${history.days.length} 天）</h4>
          ${presenceDailySvg(history)}
          <p class="smart-note">口径：PIR 每次「无人 → 有人」算 1 次。从 2026-12-17 上线起开始记录，更早的日期补不回来。</p>
        </div>`
      : '';
    const box = document.createElement('div');
    box.className = 'smart-presence';
    if (!entities.length) {
      box.innerHTML = `${chartCard}<div class="empty">还没有小屏上报过人体感应。设备需要接 PIR 并在本机设置页配好 GPIO。</div>`;
    } else {
      box.innerHTML = `
        ${chartCard}
        <p class="smart-note">这是服务里的<strong>虚拟实体</strong>（<code>presence.&lt;设备ID&gt;</code>），不是 HA 里的 binary_sensor。
        <code>presence</code> 是传感器当前电平，人坐着不动约 2 秒就会变无人；<code>occupied</code> 是「最近 ${windowSec} 秒内出现过有人」的去抖值，
        判断「人还在不在」用它。</p>
        ${entities.map((entity) => {
          const stat = historyById.get(entity.deviceId);
          return `<div class="smart-presence-card">
          <div class="smart-presence-head">
            <strong>${esc(entity.name)}</strong>
            <code>${esc(entity.entityId)}</code>
          </div>
          ${stat ? `<div class="smart-presence-times"><span>今日有人 <b>${stat.today}</b> 次</span><span>近 ${history.days.length} 天 ${stat.total} 次</span></div>` : ''}
          <div class="smart-presence-states">
            <div class="smart-state${entity.presence === 'present' ? ' on' : ''}">
              <span>presence</span><b>${esc(entity.presenceText)}</b>
            </div>
            <div class="smart-state${entity.occupied ? ' on' : ''}">
              <span>occupied</span><b>${esc(entity.occupiedText)}</b>
              <small>${entity.occupied ? `还剩约 ${entity.occupiedLeftSec} 秒转空闲` : '已超过窗口'}</small>
            </div>
          </div>
          ${entity.presence === 'sleep' ? '<div class="smart-note">💤 深睡从机休眠中（预计唤醒时间见设备列表）。休眠按「无人」判定：人来了 PIR 会唤醒设备并立刻上报有人。</div>' : ''}
          ${entity.presence === 'unknown' ? '<div class="smart-note">⚠️ 设备离线（心跳超时），感应状态停留在最后一次上报值；离线期间涉及它的「有人/无人」条件一律不判定，恢复心跳后继续。</div>' : ''}
          <div class="smart-presence-times">
            <span>进入 ${smartClock(entity.lastEnterAt)}</span>
            <span>离开 ${smartClock(entity.lastLeaveAt)}</span>
            <span>空闲 ${entity.idleSec == null ? '—' : `${entity.idleSec} 秒`}</span>
          </div>
        </div>`;
        }).join('')}
        <label class="smart-field smart-presence-window">
          <span>判空闲窗口（秒）</span>
          <input type="number" id="smart-presence-window" min="10" max="3600" value="${windowSec}">
          <small>传感器只认移动。人坐着不动会一直算「无人」，超过这个秒数才判空闲。调大更稳但「人走了灯还亮」更久。</small>
        </label>`;
    }
    // 实体状态条件的轮询间隔：无论有没有感应设备都要能改。
    box.insertAdjacentHTML('beforeend', `
      <label class="smart-field smart-presence-window">
        <span>实体状态轮询（秒）</span>
        <input type="number" id="smart-ha-poll" min="5" max="60" value="${haPollSec}">
        <small>「实体状态」触发条件多久读一次 HA / 遥控状态。默认 15 秒；调小更灵敏但请求更多。范围 5–60 秒。</small>
      </label>`);
    openDialog({
      title: '感应与状态设置',
      content: box,
      saveLabel: '保存设置',
      onSave: async () => {
        const patch = {};
        const winInput = $('smart-presence-window');
        if (winInput) {
          const value = Number(winInput.value);
          if (!Number.isFinite(value) || value < 10 || value > 3600) throw new Error('判空闲窗口需要在 10–3600 秒之间');
          patch.occupiedWindowSec = value;
        }
        const pollInput = $('smart-ha-poll');
        if (pollInput) {
          const value = Number(pollInput.value);
          if (!Number.isFinite(value) || value < 5 || value > 60) throw new Error('轮询间隔需要在 5–60 秒之间');
          patch.haPollSec = value;
        }
        if (!Object.keys(patch).length) return;
        const saved = await api('/api/admin/scenes/settings', {
          method: 'PUT',
          body: JSON.stringify(patch),
        });
        state.sceneSettings = saved;
        await loadScenes(true);
      },
    });
  }

  // ------------------------------------------------------------ 编辑弹层

  function smartNewCondition(type = 'presence') {
    const base = { type };
    if (type === 'presence') return { ...base, deviceId: '', state: 'present', holdSec: 10 };
    if (type === 'button') return { ...base, deviceId: '', slot: 0 };
    if (type === 'time') return { ...base, at: '07:30' };
    if (type === 'ha_state') return { ...base, entityId: '', attr: '', op: 'eq', value: '' };
    return { ...base, days: [], start: '', end: '' }; // window
  }

  /** 执行分支的默认条件：实体状态。分支只支持实体状态/时间窗。 */
  function smartBranchCondition(type = 'ha_state') {
    if (type === 'window') return { type: 'window', days: [], start: '', end: '' };
    return { type: 'ha_state', entityId: '', attr: '', op: 'eq', value: '' };
  }

  /**
   * 把历史 trigger 迁移成规则卡片结构（与服务端 scenes.js 的 ruleListOf 同口径）：
   * - 旧 AND 组 → 一条规则放全部条件；旧 OR 组 → 一条条件一条规则（规则间本来就是 OR）
   * - 更早的单 trigger → 一条规则一条条件
   * 读时迁移，不改落库数据，直到用户点保存。
   */
  function smartRulesOf(trigger) {
    if (!trigger || typeof trigger !== 'object') return [];
    if (Array.isArray(trigger.rules)) {
      return trigger.rules
        .filter((rule) => rule && Array.isArray(rule.conditions) && rule.conditions.length)
        .map((rule) => ({ conditions: rule.conditions.map((c) => ({ ...c })) }));
    }
    if (Array.isArray(trigger.conditions) && trigger.conditions.length) {
      if (trigger.logic === 'or') return trigger.conditions.map((c) => ({ conditions: [{ ...c }] }));
      return [{ conditions: trigger.conditions.map((c) => ({ ...c })) }];
    }
    if (trigger.type) return [{ conditions: [{ ...trigger }] }];
    return [];
  }

  function smartTriggerGroup(trigger) {
    const rules = smartRulesOf(trigger);
    return { rules: rules.length ? rules : [{ conditions: [smartNewCondition()] }] };
  }

  const SMART_COND_LABEL = {
    presence: '人体感应', button: '小屏按键', time: '定时', ha_state: '实体状态', window: '允许触发时间',
  };

  /** 复制一条手动控制/自动化：带原数据打开编辑器，但按「新建」保存。 */
  function copyScene(scene) {
    openSceneEditor(scene, null, true);
  }

  function openSceneEditor(scene, kind, asCopy = false) {
    const isNew = !scene || asCopy;
    const draft = isNew ? (asCopy
      ? JSON.parse(JSON.stringify(scene)) // 复制：用原场景数据当草稿
      : {
        id: '',
        kind: kind || 'auto',
        name: '',
        enabled: true,
        cooldownSec: 30,
        trigger: { rules: [{ conditions: [smartNewCondition()] }] },
        window: { days: [], start: '', end: '' },
        branches: [],
        actions: [{ type: 'ha', entityId: '', action: 'turn_on', param: '', onError: 'stop' }],
      }) : JSON.parse(JSON.stringify(scene));
    if (asCopy) {
      draft.id = '';
      draft.name = `${draft.name || ''} 副本`.slice(0, 40);
      // 运行统计属于原场景，副本从零开始。
      delete draft.lastRunAt; delete draft.lastResult; delete draft.runCount; delete draft.lastResultAt;
      // 分支 id 去掉，让下面归一化重新生成，避免与原场景重合。
      if (Array.isArray(draft.branches)) draft.branches.forEach((branch) => { delete branch.id; });
    }
    if (draft.kind === 'manual') {
      draft.trigger = null;
      // 老手动控制没有 branches；编辑时统一成规则卡片结构。
      const rawBranches = Array.isArray(draft.branches) ? draft.branches : [];
      draft.branches = rawBranches.map((branch, index) => {
        const rules = smartTriggerGroup(branch && branch.when).rules;
        rules.forEach((rule) => {
          rule.conditions = (rule.conditions || []).map((cond) =>
            (SMART_BRANCH_COND_LABEL[cond && cond.type] ? cond : smartBranchCondition()));
        });
        return {
          id: (branch && branch.id) || `b_${index + 1}_${Date.now().toString(36)}`,
          name: (branch && branch.name) || '',
          when: { rules },
          actions: Array.isArray(branch && branch.actions) ? branch.actions : [],
        };
      });
      // 有分支时默认动作允许为空（都不命中 = 空操作）。
    } else {
      draft.trigger = smartTriggerGroup(draft.trigger);
      draft.branches = [];
    }
    if (!draft.actions) draft.actions = [];

    const form = document.createElement('div');
    form.className = 'smart-form';
    form.innerHTML = `
      <label class="smart-field">
        <span>名称</span>
        <input data-f="name" maxlength="40" placeholder="${draft.kind === 'manual' ? '例如：回家模式' : '例如：回家自动开灯'}">
      </label>
      <div class="smart-trigger-block"${draft.kind === 'manual' ? ' hidden' : ''}>
        <div class="smart-trigger-head">
          <span class="smart-trigger-label">触发条件</span>
          <span class="smart-trigger-actions">
            <button class="btn small" type="button" data-op="add-rule">+ 添加规则</button>
            <button class="btn small" type="button" data-op="add-condition">+ 添加条件</button>
          </span>
        </div>
        <div class="smart-rules"></div>
        <p class="smart-note">规则之间是「或」：任意一条规则满足就触发。每条规则内的条件是「且」：必须全部满足。条件满足即触发，重复执行由下面的「冷却时间」拦住。</p>
      </div>
      <label class="smart-field">
        <span>冷却时间（秒）</span>
        <input type="number" data-f="cooldown" min="0" max="3600">
        <small>一次执行后多少秒内不再触发，防止传感器抖动连续执行。0 = 不限制。</small>
      </label>
      <div class="smart-branch-block"${draft.kind === 'manual' ? '' : ' hidden'}>
        <div class="smart-actions-head">
          <span>执行分支（按顺序判断，第一条命中即执行）</span>
          <button class="btn small" type="button" data-op="add-branch">+ 添加分支</button>
        </div>
        <p class="smart-note">分支只在手动点击、语音或被自动化引用这条手动控制时判断，<strong>不会被后台自动触发</strong>。分支只支持「实体状态 / 允许触发时间」，执行时实时读一次状态，不使用自动化的轮询缓存。都不命中时执行下面的默认动作。</p>
        <div class="smart-branches"></div>
      </div>
      <div class="smart-actions-head">
        <span data-role="actions-label">动作（按顺序执行）</span>
        <small data-role="actions-hint">默认「失败即停」——前面失败就不做后面（例如灯没开就不该切台）</small>
      </div>
      <div class="smart-actions"></div>
      <button class="btn small" type="button" data-op="add-action">+ 添加动作</button>
      <p class="smart-form-error" data-role="error" hidden></p>`;

    const nameInput = form.querySelector('[data-f="name"]');
    nameInput.value = draft.name || '';
    form.querySelector('[data-f="cooldown"]').value = String(draft.cooldownSec == null ? 30 : draft.cooldownSec);
    form.querySelector('[data-f="cooldown"]').addEventListener('input', (event) => {
      draft.cooldownSec = Number(event.target.value) || 0;
    });
    nameInput.addEventListener('input', (event) => { draft.name = event.target.value; });

    const rulesBox = form.querySelector('.smart-rules');
    const actionsBox = form.querySelector('.smart-actions');
    const branchesBox = form.querySelector('.smart-branches');
    const actionsLabel = form.querySelector('[data-role="actions-label"]');
    const actionsHint = form.querySelector('[data-role="actions-hint"]');

    /** 触发源设备下拉：感应 / 按键都只列 ESP 小屏。 */
    function espDeviceOptions() {
      const seen = new Set();
      const devices = [];
      const push = (id, name) => {
        if (!id || seen.has(id)) return;
        seen.add(id);
        devices.push({ id, name: name || id });
      };
      (state.smartPresence || []).forEach((entity) => push(entity.deviceId, entity.name));
      const overviewMachines = (state.overview && state.overview.machines) || [];
      overviewMachines.forEach((machine) => {
        const isEsp = /esp|oled/i.test(`${machine.platform || ''}${machine.model || ''}`)
          || Array.isArray(machine.espPages);
        if (isEsp) push(machine.id, machine.name);
      });
      return devices.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
    }

    /** 单个条件的参数区。ha_state 复用「插入实体」弹窗（含遥控伪实体）。 */
    function renderConditionBody(box, cond, opts = {}) {
      const devOptions = espDeviceOptions();
      if (cond.type === 'presence') {
        box.innerHTML = `<div class="smart-field-row">
          <label class="smart-field"><span>哪台小屏</span>
            <select data-c="deviceId"><option value="">请选择…</option>${devOptions}</select></label>
          <label class="smart-field"><span>状态</span>
            <select data-c="state">
              <option value="present">有人</option>
              <option value="absent">无人</option>
            </select></label>
          <label class="smart-field"><span>持续（秒）</span>
            <input type="number" data-c="holdSec" min="0" max="3600" value="${Number(cond.holdSec) || 0}"></label>
        </div>
        <p class="smart-note">持续 0 秒 = 检测到就执行。传感器只认移动，建议 5–15 秒。</p>`;
        const sel = box.querySelector('[data-c="deviceId"]');
        sel.value = cond.deviceId || '';
        sel.addEventListener('change', (e) => { cond.deviceId = e.target.value; });
        const stateSel = box.querySelector('[data-c="state"]');
        stateSel.value = cond.state || 'present';
        stateSel.addEventListener('change', (e) => { cond.state = e.target.value; });
        box.querySelector('[data-c="holdSec"]').addEventListener('input', (e) => {
          cond.holdSec = Number(e.target.value) || 0;
        });
      } else if (cond.type === 'button') {
        box.innerHTML = `<div class="smart-field-row">
          <label class="smart-field"><span>哪台小屏</span>
            <select data-c="deviceId"><option value="">请选择…</option>${devOptions}</select></label>
          <label class="smart-field"><span>槽位</span>
            <select data-c="slot">
              <option value="0">任意按键</option>
              ${[1, 2, 3, 4, 5, 6, 7, 8].map((s) => `<option value="${s}">槽位 ${s}</option>`).join('')}
            </select></label>
        </div>
        <p class="smart-note">按下按键时触发。按键自己的动作照常执行，这里是额外的联动。</p>`;
        const sel = box.querySelector('[data-c="deviceId"]');
        sel.value = cond.deviceId || '';
        sel.addEventListener('change', (e) => { cond.deviceId = e.target.value; });
        const slotSel = box.querySelector('[data-c="slot"]');
        slotSel.value = String(cond.slot || 0);
        slotSel.addEventListener('change', (e) => { cond.slot = Number(e.target.value) || 0; });
      } else if (cond.type === 'time') {
        box.innerHTML = `<label class="smart-field"><span>每天几点</span>
          <input type="time" data-c="at" value="${esc(cond.at || '07:30')}"></label>
          <p class="smart-note">按服务器时间，每分钟最多触发一次。</p>`;
        box.querySelector('[data-c="at"]').addEventListener('input', (e) => { cond.at = e.target.value; });
      } else if (cond.type === 'ha_state') {
        const pollNote = opts.branch
          ? '执行分支在手动执行时实时读一次状态，不使用后台轮询缓存；数值比较用于温度、音量等。选「有值」时不用填比较值。'
          : `服务端每 ${esc(String((state.sceneSettings || {}).haPollSec || 15))} 秒读一次状态；数值比较用于温度、音量等。选「有值」时不用填比较值。`;
        box.innerHTML = `
          <div class="smart-field-row">
            <label class="smart-field"><span>实体（含遥控状态）</span>
              <span class="smart-ent-pick"><input data-c="entityId" placeholder="点选择或输入 entity_id" value="${esc(cond.entityId || '')}">
                <button class="btn small" type="button" data-c="pick">选择</button></span></label>
            <label class="smart-field"><span>属性（可空=状态本身）</span>
              <input data-c="attr" placeholder="如 temperature" value="${esc(cond.attr || '')}"></label>
          </div>
          <div class="smart-field-row">
            <label class="smart-field"><span>比较</span>
              <select data-c="op">
                <option value="eq">等于</option><option value="neq">不等于</option>
                <option value="contains">包含</option><option value="gt">大于（数字或时间）</option>
                <option value="lt">小于（数字或时间）</option><option value="exists">有值</option>
              </select></label>
            <label class="smart-field"><span>比较值来源</span>
              <select data-c="valueMode">
                <option value="fixed">固定值</option>
                <option value="entity">另一个实体（动态）</option>
              </select></label>
          </div>
          <div data-c="compareValue"></div>
          <p class="smart-note" data-c="ha-note">${pollNote}</p>`;
        box.querySelector('[data-c="op"]').value = cond.op || 'eq';
        box.querySelector('[data-c="entityId"]').addEventListener('input', (e) => { cond.entityId = e.target.value.trim(); });
        box.querySelector('[data-c="attr"]').addEventListener('input', (e) => { cond.attr = e.target.value.trim(); });
        box.querySelector('[data-c="op"]').addEventListener('change', (e) => { cond.op = e.target.value; });

        // 比较值两种来源：固定字面量 / 另一个实体的当前值（实体对实体）。
        // 后者用来做「开机事件时间 > 关机事件时间」这类动态判断——手填时间戳
        // 是死值，设备每次开关机后都不再成立。
        const valueBox = box.querySelector('[data-c="compareValue"]');
        const noteEl = box.querySelector('[data-c="ha-note"]');
        const modeSel = box.querySelector('[data-c="valueMode"]');
        modeSel.value = cond.valueFrom ? 'entity' : 'fixed';

        function renderCompareValue() {
          noteEl.textContent = pollNote;
          if (modeSel.value === 'entity') {
            if (!cond.valueFrom) cond.valueFrom = { entityId: '', attr: '' };
            valueBox.innerHTML = `
              <div class="smart-field-row">
                <label class="smart-field"><span>比较实体（右侧值）</span>
                  <span class="smart-ent-pick"><input data-c="fromId" placeholder="点选择或输入 entity_id" value="${esc(cond.valueFrom.entityId || '')}">
                    <button class="btn small" type="button" data-c="fromPick">选择</button></span></label>
                <label class="smart-field"><span>属性（可空=状态本身）</span>
                  <input data-c="fromAttr" placeholder="如 temperature" value="${esc(cond.valueFrom.attr || '')}"></label>
              </div>
              <p class="smart-note">两侧都是 ISO 时间戳时，「大于/小于」按时间先后比较：开机时间 > 关机时间 = 当前已开机。右侧读不到则本条不命中。</p>`;
            valueBox.querySelector('[data-c="fromId"]').addEventListener('input', (e) => { cond.valueFrom.entityId = e.target.value.trim(); });
            valueBox.querySelector('[data-c="fromAttr"]').addEventListener('input', (e) => { cond.valueFrom.attr = e.target.value.trim(); });
            valueBox.querySelector('[data-c="fromPick"]').addEventListener('click', async () => {
              const fromInput = valueBox.querySelector('[data-c="fromId"]');
              const fromAttr = valueBox.querySelector('[data-c="fromAttr"]');
              const wrappers = typeof buildWrapperPickerEntities === 'function'
                ? await buildWrapperPickerEntities(['state', 'attr']) : [];
              openEntityPicker({
                title: opts.branch ? '选择比较实体 · 执行分支条件' : '选择比较实体 · 触发条件',
                value: cond.valueFrom.entityId || '',
                extraEntities: typeof espRemoteStatusEntities === 'function' ? espRemoteStatusEntities() : null,
                wrappers,
                withAttributes: true,
                onPick: (entity) => {
                  let pickedId = entity.id;
                  let pickedAttr = entity.attr || '';
                  if (entity.__wrapper && typeof wrapperStateOf === 'function') {
                    const wrapped = wrapperStateOf(entity);
                    if (!wrapped) {
                      noteEl.textContent = '该封装的状态读不到（实体未命中或已停用），请改用原始实体';
                      return;
                    }
                    pickedId = wrapped.entityId;
                    pickedAttr = wrapped.attr;
                  }
                  cond.valueFrom.entityId = pickedId;
                  cond.valueFrom.attr = pickedAttr;
                  fromInput.value = pickedId;
                  fromAttr.value = pickedAttr;
                  noteEl.textContent = `${entity.name || entity.id}｜当前值：${entity.state || '—'}${pickedAttr ? ` · 属性 ${pickedAttr}` : ''}（作为比较值）`;
                },
              });
            });
          } else {
            valueBox.innerHTML = `<label class="smart-field"><span>比较值</span>
              <input data-c="value" placeholder="如 on / 26 / 打开" value="${esc(cond.value || '')}"></label>`;
            valueBox.querySelector('[data-c="value"]').addEventListener('input', (e) => { cond.value = e.target.value; });
          }
        }
        modeSel.addEventListener('change', (e) => {
          if (e.target.value === 'entity') cond.valueFrom = cond.valueFrom || { entityId: '', attr: '' };
          else cond.valueFrom = null;
          renderCompareValue();
        });
        renderCompareValue();
        box.querySelector('[data-c="pick"]').addEventListener('click', async () => {
          const entityInput = box.querySelector('[data-c="entityId"]');
          const attrInput = box.querySelector('[data-c="attr"]');
          const note = box.querySelector('[data-c="ha-note"]');
          // 触发条件也可用「状态/属性封装」（判定规则里定义、语义化命名）。
          // 执行链路只认真实 entity_id + 属性名，故 onPick 时把封装翻译成真实实体；
          // 取不到封装目录时退化为原实体选择，不影响老功能。
          const wrappers = typeof buildWrapperPickerEntities === 'function'
            ? await buildWrapperPickerEntities(['state', 'attr']) : [];
          openEntityPicker({
            title: opts.branch ? '选择执行分支条件 · 实体状态' : '选择触发条件 · 实体状态',
            value: cond.entityId || '',
            // 与 ESP「插入实体到主状态」同源：HA 实体 + 遥控状态伪实体混选。
            extraEntities: typeof espRemoteStatusEntities === 'function' ? espRemoteStatusEntities() : null,
            wrappers,
            withAttributes: true,
            onPick: (entity) => {
              if (entity.__wrapper && typeof wrapperStateOf === 'function') {
                const wrapped = wrapperStateOf(entity);
                if (!wrapped) {
                  note.textContent = '该封装的状态读不到（实体未命中或已停用），请改用原始实体';
                  return;
                }
                cond.entityId = wrapped.entityId;
                cond.attr = wrapped.attr;
                entityInput.value = wrapped.entityId;
                attrInput.value = cond.attr;
                note.textContent = `${wrapped.name}（封装 → ${wrapped.entityName}）｜当前值：${wrapped.sampleState || '—'}${cond.attr ? ` · 属性 ${cond.attr}` : ''}`;
                return;
              }
              cond.entityId = entity.id;
              cond.attr = entity.attr || '';
              entityInput.value = cond.entityId;
              attrInput.value = cond.attr;
              note.textContent = `${entity.name || entity.id}｜当前值：${entity.state || '—'}${cond.attr ? ` · 属性 ${cond.attr}` : ''}`;
            },
          });
        });
      } else if (cond.type === 'window') {
        const labelMap = ['日', '一', '二', '三', '四', '五', '六'];
        box.innerHTML = `
          <div class="smart-weekdays">
            ${labelMap.map((label, i) => `<label class="smart-day"><input type="checkbox" data-c="day" value="${i}" ${(cond.days || []).includes(i) ? 'checked' : ''}>${label}</label>`).join('')}
          </div>
          <div class="smart-field-row">
            <label class="smart-field"><span>开始</span><input type="time" data-c="start" value="${esc(cond.start || '')}"></label>
            <label class="smart-field"><span>结束</span><input type="time" data-c="end" value="${esc(cond.end || '')}"></label>
          </div>
          <p class="smart-note">都不填 = 全天；支持跨零点（如 22:00–02:00）；星期都不勾 = 每天。</p>`;
        box.querySelectorAll('[data-c="day"]').forEach((input) => {
          input.addEventListener('change', () => {
            cond.days = [...box.querySelectorAll('[data-c="day"]:checked')].map((item) => Number(item.value));
          });
        });
        box.querySelector('[data-c="start"]').addEventListener('input', (e) => { cond.start = e.target.value; });
        box.querySelector('[data-c="end"]').addEventListener('input', (e) => { cond.end = e.target.value; });
      }
    }

    function conditionsCount(rules) {
      return (rules || []).reduce((sum, rule) => sum + ((rule && rule.conditions) || []).length, 0);
    }
    function totalConditions() {
      return draft.trigger ? conditionsCount(draft.trigger.rules) : 0;
    }

    /**
     * 新增后重画整块，旧 DOM 会失效；用 rAF 再定位新卡片并滚过去。
     * box 限定作用域：触发规则和多个分支同时存在时 data-rule-index 会重复，
     * 不能再用 form.querySelector 全局找。
     */
    function scrollSmartInto(box, ruleIndex, condIndex) {
      requestAnimationFrame(() => {
        const selector = condIndex == null
          ? `.smart-rule[data-rule-index="${ruleIndex}"]`
          : `.smart-rule[data-rule-index="${ruleIndex}"] .smart-condition[data-cond-index="${condIndex}"]`;
        const target = box.querySelector(selector);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    }

    function addCondition(box, rules, opts, ruleIndex) {
      const rule = rules[ruleIndex];
      if (!rule) return;
      if (conditionsCount(rules) >= SMART_MAX_CONDITIONS_TOTAL) {
        toast(`最多 ${SMART_MAX_CONDITIONS_TOTAL} 条条件`, 'error');
        return;
      }
      if (rule.conditions.length >= SMART_MAX_CONDITIONS_PER_RULE) {
        toast(`每条规则最多 ${SMART_MAX_CONDITIONS_PER_RULE} 条条件`, 'error');
        return;
      }
      rule.conditions.push(opts.branch ? smartBranchCondition() : smartNewCondition());
      renderRulesInto(box, rules, opts);
      scrollSmartInto(box, ruleIndex, rule.conditions.length - 1);
    }

    /** 触发规则与执行分支共用同一套「规则内 AND / 规则间 OR」卡片。 */
    function renderRulesInto(box, rules, opts = {}) {
      const branch = opts.branch === true;
      const labelMap = branch ? SMART_BRANCH_COND_LABEL : SMART_COND_LABEL;
      const hint = branch ? '本规则全部满足即命中分支' : '本规则的条件全部满足即触发';
      box.innerHTML = '';
      rules.forEach((rule, ruleIndex) => {
        if (ruleIndex > 0) {
          const joiner = document.createElement('div');
          joiner.className = 'smart-rule-or';
          joiner.textContent = '或';
          box.appendChild(joiner);
        }
        const card = document.createElement('div');
        card.className = 'smart-rule';
        card.dataset.ruleIndex = String(ruleIndex);
        card.innerHTML = `
          <div class="smart-rule-head">
            <span class="smart-rule-no">规则 ${ruleIndex + 1}</span>
            <span class="smart-rule-hint">${hint}</span>
            <button class="icon-btn danger" type="button" data-r="del" title="删除这条规则">×</button>
          </div>
          <div class="smart-rule-conditions"></div>
          <button class="btn small smart-rule-add" type="button" data-r="add-condition">+ 条件</button>`;

        const list = card.querySelector('.smart-rule-conditions');
        rule.conditions.forEach((cond, index) => {
          if (branch && !labelMap[cond.type]) {
            rule.conditions[index] = cond = smartBranchCondition();
          }
          if (index > 0) {
            const joiner = document.createElement('div');
            joiner.className = 'smart-rule-and';
            joiner.textContent = '且';
            list.appendChild(joiner);
          }
          const item = document.createElement('div');
          item.className = 'smart-condition';
          item.dataset.condIndex = String(index);
          item.innerHTML = `
            <div class="smart-condition-head">
              <span class="smart-condition-no">${index + 1}</span>
              <select data-c="type">
                ${Object.entries(labelMap).map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}
              </select>
              <button class="icon-btn" type="button" data-c="remove" title="删除这条条件">×</button>
            </div>
            <div class="smart-condition-body"></div>`;
          const typeSel = item.querySelector('[data-c="type"]');
          typeSel.value = cond.type;
          typeSel.addEventListener('change', (event) => {
            rule.conditions[index] = branch
              ? smartBranchCondition(event.target.value)
              : smartNewCondition(event.target.value);
            renderRulesInto(box, rules, opts);
            scrollSmartInto(box, ruleIndex, index);
          });
          item.querySelector('[data-c="remove"]').addEventListener('click', () => {
            if (rule.conditions.length <= 1) {
              toast('每条规则至少保留一条条件；要删就删整条规则', 'error');
              return;
            }
            rule.conditions.splice(index, 1);
            renderRulesInto(box, rules, opts);
            scrollSmartInto(box, ruleIndex, Math.min(index, rule.conditions.length - 1));
          });
          renderConditionBody(item.querySelector('.smart-condition-body'), cond, opts);
          list.appendChild(item);
        });

        card.querySelector('[data-r="del"]').addEventListener('click', () => {
          if (branch) {
            toast('分支至少保留一条规则；要删就删整条分支', 'error');
            return;
          }
          if (rules.length <= 1) { toast('至少保留一条触发规则', 'error'); return; }
          rules.splice(ruleIndex, 1);
          renderRulesInto(box, rules, opts);
          scrollSmartInto(box, Math.min(ruleIndex, rules.length - 1), null);
        });
        card.querySelector('[data-r="add-condition"]').addEventListener('click', () => addCondition(box, rules, opts, ruleIndex));
        box.appendChild(card);
      });
    }

    function renderRules() {
      if (!draft.trigger) return;
      renderRulesInto(rulesBox, draft.trigger.rules, { branch: false });
    }

    form.querySelector('[data-op="add-rule"]').addEventListener('click', () => {
      if (!draft.trigger) return;
      if (draft.trigger.rules.length >= SMART_MAX_RULES) {
        toast(`最多 ${SMART_MAX_RULES} 条触发规则`, 'error');
        return;
      }
      if (totalConditions() >= SMART_MAX_CONDITIONS_TOTAL) {
        toast(`最多 ${SMART_MAX_CONDITIONS_TOTAL} 条触发条件`, 'error');
        return;
      }
      draft.trigger.rules.push({ conditions: [smartNewCondition()] });
      renderRules();
      scrollSmartInto(rulesBox, draft.trigger.rules.length - 1, null);
    });

    form.querySelector('[data-op="add-condition"]').addEventListener('click', () => {
      if (!draft.trigger) return;
      // 顶部按钮加到「离用户最近」的一条规则：从后往前找还有空位的那条。
      for (let i = draft.trigger.rules.length - 1; i >= 0; i -= 1) {
        if (draft.trigger.rules[i].conditions.length < SMART_MAX_CONDITIONS_PER_RULE) {
          addCondition(rulesBox, draft.trigger.rules, { branch: false }, i);
          return;
        }
      }
      toast(`每条规则最多 ${SMART_MAX_CONDITIONS_PER_RULE} 条条件`, 'error');
    });

    function newBranch() {
      return {
        id: `b_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
        name: '',
        when: { rules: [{ conditions: [smartBranchCondition()] }] },
        actions: [],
      };
    }

    function renderBranches() {
      if (draft.kind !== 'manual') return;
      const hasBranches = draft.branches.length > 0;
      actionsLabel.textContent = hasBranches ? '默认动作（分支都不命中时执行；可留空）' : '动作（按顺序执行）';
      actionsHint.textContent = hasBranches
        ? '命中分支时只跑该分支的动作；都不命中才跑这里的默认动作。'
        : '默认「失败即停」——前面失败就不做后面（例如灯没开就不该切台）';
      branchesBox.innerHTML = '';
      if (!hasBranches) {
        branchesBox.innerHTML = '<p class="smart-note">还没有执行分支。添加后，点一次这条手动控制会按分支实时判断当前状态。</p>';
        return;
      }
      draft.branches.forEach((branch, index) => {
        const card = document.createElement('div');
        card.className = 'smart-branch';
        card.dataset.branchIndex = String(index);
        card.innerHTML = `
          <div class="smart-branch-head">
            <span class="smart-branch-no">分支 ${index + 1}</span>
            <input data-b="name" maxlength="40" placeholder="例如：投影仪未开机" value="${esc(branch.name || '')}">
            <button class="icon-btn danger" type="button" data-b="del" title="删除这条分支">×</button>
          </div>
          <p class="smart-note smart-branch-hint">满足下面条件 → 执行分支动作（按顺序）</p>
          <div class="smart-rules"></div>
          <div class="smart-actions"></div>
          <button class="btn small" type="button" data-b="add-action">+ 添加分支动作</button>`;
        const nameInput = card.querySelector('[data-b="name"]');
        nameInput.addEventListener('input', (event) => { branch.name = event.target.value; });
        card.querySelector('[data-b="del"]').addEventListener('click', () => {
          draft.branches.splice(index, 1);
          renderBranches();
        });
        renderRulesInto(card.querySelector('.smart-rules'), branch.when.rules, { branch: true });
        renderActionList(card.querySelector('.smart-actions'), branch.actions, { allowEmpty: true, limitLabel: '单个分支' });
        card.querySelector('[data-b="add-action"]').addEventListener('click', () => {
          if (branch.actions.length >= 20) { toast('单个分支最多 20 个动作', 'error'); return; }
          branch.actions.push({ type: 'ha', entityId: '', action: 'turn_on', param: '', onError: 'stop' });
          renderBranches();
          requestAnimationFrame(() => {
            const target = branchesBox.querySelector(`.smart-branch[data-branch-index="${index}"]`);
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
        });
        branchesBox.appendChild(card);
      });
    }

    form.querySelector('[data-op="add-branch"]').addEventListener('click', () => {
      if (draft.branches.length >= SMART_MAX_BRANCHES) {
        toast(`最多 ${SMART_MAX_BRANCHES} 条执行分支`, 'error');
        return;
      }
      draft.branches.push(newBranch());
      renderBranches();
      requestAnimationFrame(() => {
        const target = branchesBox.querySelector(`.smart-branch[data-branch-index="${draft.branches.length - 1}"]`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    });

    /** 主动作与分支动作共用同一套编辑行，避免两处行为漂移。 */
    function renderActionList(box, actions, opts = {}) {
      const allowEmpty = opts.allowEmpty === true;
      box.innerHTML = '';
      if (!actions.length) {
        box.innerHTML = `<p class="smart-note">${allowEmpty ? '这里留空 = 什么都不做（命中该分支时）' : '还没有动作，点下面的按钮添加一个。'}</p>`;
      }
      actions.forEach((action, index) => {
        const row = document.createElement('div');
        row.className = 'smart-action';
        row.innerHTML = `
          <div class="smart-action-head">
            <span class="smart-action-no">${index + 1}</span>
            <select data-a="type">
              <option value="ha">HA 实体</option>
              <option value="remote">中控 / 电视</option>
              <option value="scene">手动控制</option>
              <option value="delay">等待</option>
              <option value="wait_condition">等待条件</option>
            </select>
            <label class="smart-onerror" title="勾上后这条失败也继续执行后面的动作">
              <input type="checkbox" data-a="onError"> 失败也继续
            </label>
            <span class="smart-action-btns">
              <button class="icon-btn" type="button" data-op="up" title="上移">↑</button>
              <button class="icon-btn" type="button" data-op="down" title="下移">↓</button>
              <button class="icon-btn danger" type="button" data-op="del" title="删除">×</button>
            </span>
          </div>
          <div class="smart-action-body"></div>`;
        row.querySelector('[data-a="type"]').value = action.type;
        row.querySelector('[data-a="onError"]').checked = action.onError === 'continue';
        renderActionBody(row.querySelector('.smart-action-body'), action);
        box.appendChild(row);

        row.querySelector('[data-a="type"]').addEventListener('change', (event) => {
          action.type = event.target.value;
          // 换类型时清掉另一类字段，避免残留脏值被提交。
          if (action.type === 'delay') {
            action.seconds = action.seconds || 5;
            delete action.entityId; delete action.target; delete action.sceneId; delete action.cond;
          } else if (action.type === 'wait_condition') {
            action.cond = action.cond || { type: 'ha_state', entityId: '', attr: '', op: 'eq', value: '' };
            action.intervalSec = action.intervalSec || 3;
            action.maxTries = action.maxTries || 10;
            delete action.seconds; delete action.entityId; delete action.target; delete action.sceneId;
          } else if (action.type === 'ha') {
            action.entityId = action.entityId || '';
            action.action = 'turn_on';
            action.custom = false;
            delete action.seconds; delete action.target; delete action.sceneId; delete action.cond;
          } else if (action.type === 'scene') {
            delete action.seconds; delete action.entityId; delete action.target; delete action.cond;
            // 默认指向第一条可用的手动控制，省一次点击；没有就留空提示去建。
            if (!action.sceneId) {
              const first = (state.scenes || []).find((item) => item.kind === 'manual' && item.id !== draft.id);
              action.sceneId = first ? first.id : '';
            }
          } else {
            // 切到「中控/电视」：默认选第一台在线设备 + 第一条命令 + 默认参数，
            // 省掉「切了类型还要逐个选」的空状态（renderActionBody 会再按设备补参数）。
            action.target = action.target || '';
            action.action = action.action || '';
            action.param = action.param || '';
            delete action.seconds; delete action.entityId; delete action.sceneId; delete action.cond;
          }
          renderActionBody(row.querySelector('.smart-action-body'), action);
        });
        row.querySelector('[data-a="onError"]').addEventListener('change', (event) => {
          action.onError = event.target.checked ? 'continue' : 'stop';
        });
        row.querySelectorAll('[data-op]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const op = btn.dataset.op;
            if (op === 'del') {
              if (actions.length === 1 && !allowEmpty) { toast('至少要留一个动作', 'error'); return; }
              actions.splice(index, 1);
            } else if (op === 'up' && index > 0) {
              const [item] = actions.splice(index, 1);
              actions.splice(index - 1, 0, item);
            } else if (op === 'down' && index < actions.length - 1) {
              const [item] = actions.splice(index, 1);
              actions.splice(index + 1, 0, item);
            } else {
              return;
            }
            renderActionList(box, actions, opts);
          });
        });
      });
    }

    function renderActions() {
      renderActionList(actionsBox, draft.actions, {
        allowEmpty: draft.kind === 'manual' && draft.branches.length > 0,
      });
    }

    function renderActionBody(box, action) {
      box.innerHTML = '';
      if (action.type === 'scene') {
        renderSceneActionBody(box, action);
        return;
      }
      if (action.type === 'delay') {
        const label = document.createElement('label');
        label.className = 'smart-field inline';
        label.innerHTML = `<span>等待</span><input type="number" min="1" max="600" value="${Number(action.seconds) || 5}"><span>秒</span>`;
        label.querySelector('input').addEventListener('input', (event) => {
          action.seconds = Number(event.target.value) || 1;
        });
        box.appendChild(label);
        return;
      }
      if (action.type === 'wait_condition') {
        action.cond = action.cond || { type: 'ha_state', entityId: '', attr: '', op: 'eq', value: '' };
        const wrap = document.createElement('div');
        wrap.className = 'smart-wait-cond';
        wrap.innerHTML = `
          <p class="smart-note">实时轮询下面的条件：满足就立刻往下走；每次间隔一段时间再读，读不到或超时按「失败也继续」处理。不使用后台轮询缓存。</p>
          <div class="smart-condition-body" data-role="wait-cond"></div>
          <div class="smart-field-row">
            <label class="smart-field"><span>每隔（秒）</span>
              <input type="number" data-role="interval" min="1" max="60" value="${Number(action.intervalSec) || 3}"></label>
            <label class="smart-field"><span>最多检查（次）</span>
              <input type="number" data-role="tries" min="1" max="30" value="${Number(action.maxTries) || 10}"></label>
          </div>
          <p class="smart-note">间隔×次数最多 600 秒。例如每 3 秒查 10 次 = 最多等 30 秒。</p>`;
        renderConditionBody(wrap.querySelector('[data-role="wait-cond"]'), action.cond, { branch: true });
        wrap.querySelector('[data-role="interval"]').addEventListener('input', (event) => {
          action.intervalSec = Number(event.target.value) || 3;
        });
        wrap.querySelector('[data-role="tries"]').addEventListener('input', (event) => {
          action.maxTries = Number(event.target.value) || 10;
        });
        box.appendChild(wrap);
        return;
      }

      if (action.type === 'remote') {
        const devices = state.smartRemote || [];
        if (!devices.length) {
          box.innerHTML = '<p class="smart-note">没有可遥控的中控/电视。设备需要先连上并在「设备状态」里出现过。</p>';
          return;
        }
        const wrap = document.createElement('div');
        wrap.className = 'smart-field-row smart-remote-row';
        wrap.innerHTML = `
          <label class="smart-field"><span>目标设备</span>
            <select data-a="target">
              <option value="">请选择…</option>
              ${devices.map((device) => `<option value="${esc(device.deviceId)}">${esc(device.name)}（${device.kind === 'home' ? '中控' : '电视'}${device.online ? '' : ' · 离线'}）</option>`).join('')}
            </select></label>
          <label class="smart-field"><span>命令</span>
            <select data-a="action"></select></label>
          <label class="smart-field smart-remote-param" data-role="param-field" hidden><span data-role="param-label">参数</span>
            <span data-role="param-input"></span></label>`;
        const targetSel = wrap.querySelector('[data-a="target"]');
        const cmdSel = wrap.querySelector('[data-a="action"]');
        const paramField = wrap.querySelector('[data-role="param-field"]');
        const paramLabel = wrap.querySelector('[data-role="param-label"]');
        const paramInputHost = wrap.querySelector('[data-role="param-input"]');
        targetSel.value = action.target || '';

        // 参数控件与 ESP 按键同款：枚举出下拉、数字出 number、文本出 input。
        // 每次重画都读当前 action.param；没有参数能力时整行隐藏。
        const renderParam = () => {
          const device = devices.find((item) => item.deviceId === targetSel.value);
          const spec = device && (device.capabilities || []).find((item) => item.cmd === cmdSel.value);
          const arg = spec && spec.args && spec.args[0];
          if (!arg) {
            paramField.hidden = true;
            paramInputHost.innerHTML = '';
            return;
          }
          paramField.hidden = false;
          paramLabel.textContent = arg.label || '参数';
          if (arg.type === 'enum') {
            paramInputHost.innerHTML = `<select data-a="param">${(arg.options || []).map((opt) =>
              `<option value="${esc(opt.value)}" ${opt.value === action.param ? 'selected' : ''}>${esc(opt.label)}</option>`).join('')}</select>`;
          } else if (arg.type === 'text') {
            paramInputHost.innerHTML = `<input data-a="param" type="text" maxlength="40" value="${esc(action.param || '')}" placeholder="${esc(arg.label || '参数')}">`;
          } else {
            paramInputHost.innerHTML = `<input data-a="param" type="number" value="${esc(action.param || '')}" min="${esc(arg.min == null ? '' : arg.min)}" max="${esc(arg.max == null ? '' : arg.max)}" placeholder="${esc(arg.label || '参数')}">`;
          }
          paramInputHost.querySelector('[data-a="param"]').addEventListener('input', (event) => {
            action.param = event.target.value;
          });
        };

        const fillCmds = () => {
          const device = devices.find((item) => item.deviceId === targetSel.value);
          const caps = (device && device.capabilities) || [];
          cmdSel.innerHTML = caps.map((cap) => `<option value="${esc(cap.cmd)}">${esc(cap.label)}</option>`).join('')
            || '<option value="">（该设备没有可用命令）</option>';
          const spec = caps.find((cap) => cap.cmd === action.action);
          if (spec) cmdSel.value = action.action;
          else {
            cmdSel.value = caps.length ? caps[0].cmd : '';
            action.action = cmdSel.value;
            action.param = smartDefaultRemoteParam(spec || caps[0]);
          }
          renderParam();
        };
        fillCmds();
        targetSel.addEventListener('change', (event) => {
          action.target = event.target.value;
          action.action = '';
          fillCmds();
        });
        cmdSel.addEventListener('change', (event) => {
          action.action = event.target.value;
          const device = devices.find((item) => item.deviceId === targetSel.value);
          const spec = device && (device.capabilities || []).find((item) => item.cmd === action.action);
          action.param = smartDefaultRemoteParam(spec);
          renderParam();
        });
        box.appendChild(wrap);
        return;
      }

      // HA 实体：与 ESP「插入实体」同一套弹窗（家庭/房间/设备筛选 + 搜索 + 当前状态）。
      // 场景编辑本身就在弹层里，所以选择器以叠加层打开，不会把下面正在填的表单顶掉。
      const wrap = document.createElement('div');
      wrap.className = 'smart-ha-row';
      const picker = document.createElement('div');
      picker.className = 'entity-picker';
      const entInput = document.createElement('input');
      entInput.className = 'entity-picker-input';
      entInput.placeholder = 'light.living_room';
      entInput.maxLength = 128;
      entInput.autocomplete = 'off';
      entInput.value = action.entityId || '';
      const entBtn = document.createElement('button');
      entBtn.type = 'button';
      entBtn.className = 'btn small entity-picker-btn';
      entBtn.textContent = '选择';
      const entNote = document.createElement('p');
      entNote.className = 'entity-picker-desc';
      entNote.textContent = action.entityId
        ? `当前：${action.entityId}`
        : '点「选择」打开实体窗口，按家庭/房间/设备挑，也可直接输入 entity_id。';
      picker.append(entInput, entBtn);
      entInput.addEventListener('input', (event) => { action.entityId = event.target.value.trim(); });
      entBtn.addEventListener('click', async () => {
        // 动作类封装按设备类型取；选到封装时翻译成现有 SMART_HA_ACTIONS，
        // 手动控制执行链路不认 {@w:} 令牌。取不到封装时原实体选择照常可用。
        const wrappers = typeof buildWrapperPickerEntities === 'function'
          ? await buildWrapperPickerEntities(['action']) : [];
        openEntityPicker({
          title: '选择 HA 实体 · 动作',
          value: action.entityId || '',
          actionableOnly: true,   // 动作要真能执行，默认只看可控实体（弹窗里可取消）
          wrappers,
          onPick: (entity) => {
            if (entity.__wrapper && typeof wrapperActionOf === 'function') {
              const wrapped = wrapperActionOf(entity);
              if (!wrapped) {
                entNote.textContent = '该封装的动作暂不支持智能手动控制，请改用原始实体配置';
                return;
              }
              action.entityId = wrapped.entityId;
              action.action = wrapped.action;
              action.param = wrapped.param;
              action.custom = false;
              entInput.value = wrapped.entityId;
              const aSel = actions.querySelector('[data-a="action"]');
              const pInput = actions.querySelector('[data-a="param"]');
              if (aSel) {
                // 封装翻译出的动作若不在下拉里（后端以后新增、或自定义 op），
                // 动态补一个选项并选中，避免 aSel.value 落空显示空白。
                if (!Array.from(aSel.options).some((opt) => opt.value === wrapped.action)) {
                  const opt = document.createElement('option');
                  opt.value = wrapped.action;
                  opt.textContent = `${wrapped.action}（封装）`;
                  aSel.appendChild(opt);
                }
                aSel.value = wrapped.action;
              }
              if (pInput) pInput.value = wrapped.param;
              entNote.textContent = `已按封装「${wrapped.name}」填入：${wrapped.entityName} · ${wrapped.action}${wrapped.param ? '(' + wrapped.param + ')' : ''}`;
              return;
            }
            action.entityId = entity.id;
            entInput.value = entity.id;
            // 选中的实体可能只支持部分动作：把可用动作摆出来，避免配了 turn_on
            // 到执行时才失败。判断动作合不合法仍由服务端把关。
            const labels = (entity.actions || []).map((item) => item.label);
            entNote.textContent = labels.length
              ? `${entity.name || entity.id}｜${entity.home || '未归属家庭'} · ${haEntityRoom(entity)}｜可用动作：${labels.join(' / ')}`
              : `${entity.name || entity.id}｜该实体没有可用的开关动作，执行会失败`;
          },
        });
      });
      const actions = document.createElement('div');
      actions.className = 'smart-field-row';
      actions.innerHTML = `
        <label class="smart-field"><span>动作</span>
          <select data-a="action">
            ${SMART_HA_ACTIONS.map(([value, text]) => `<option value="${esc(value)}">${esc(text)}</option>`).join('')}
            <option value="__custom">自定义…</option>
          </select></label>
        <label class="smart-field"><span>参数</span>
          <input data-a="param" placeholder="+0.5 / 制冷（带参动作必填）" value="${esc(action.param || '')}"></label>`;
      const actionSel = actions.querySelector('[data-a="action"]');
      const paramInput = actions.querySelector('[data-a="param"]');
      const known = SMART_HA_ACTIONS.some(([value]) => value === action.action);
      // 刚切到「自定义…」时 action.action 是空串，必须靠 action.custom 记住这次选择；
      // 只看 action.action 会被下面的兜底重置成 turn_on，下拉又弹回「开」。
      const custom = !known && (action.custom === true || Boolean(action.action));
      actionSel.value = custom ? '__custom' : (action.action || 'turn_on');
      if (custom) {
        // 自定义动作：补一个输入框回显原值，不让它被静默改成 turn_on。
        const customInput = document.createElement('input');
        customInput.placeholder = '自定义 service，例如 set_hvac_mode / select_option';
        customInput.value = action.action || '';
        customInput.className = 'smart-custom-action';
        actions.prepend(customInput);
        customInput.addEventListener('input', (event) => {
          action.custom = true;
          action.action = event.target.value.trim();
        });
      }
      if (!custom && !action.action) action.action = 'turn_on';
      actionSel.addEventListener('change', (event) => {
        if (event.target.value === '__custom') {
          action.custom = true;
          action.action = '';
          renderActionBody(box, action);
          return;
        }
        action.custom = false;
        action.action = event.target.value;
      });
      paramInput.addEventListener('input', (event) => { action.param = event.target.value; });
      wrap.appendChild(picker);
      wrap.appendChild(actions);
      wrap.appendChild(entNote);
      box.appendChild(wrap);
    }

    /**
     * 「手动控制」动作：引用一条已建好的手动控制。
     * 为什么不是把动作再抄一遍：抄一遍就变成两份配置，改一处忘一处；
     * 引用之后，改手动控制等于同时改所有用到它的自动化。
     */
    function renderSceneActionBody(box, action) {
      const manuals = (state.scenes || []).filter((item) => item.kind === 'manual' && item.id !== draft.id);
      if (!manuals.length) {
        box.innerHTML = '<p class="smart-note">还没有可调用的手动控制。先关掉这个窗口，在「手动控制」里建一个（比如「回家模式」），再回来引用。</p>';
        return;
      }
      // 引用的场景被删了：必须留占位项，否则下拉会自动跳到第一条，
      // 看着像换了绑定，实际存的还是那个不存在的 id。
      const orphan = action.sceneId && !manuals.some((item) => item.id === action.sceneId);
      const head = orphan ? `<option value="${esc(action.sceneId)}" selected>（原手动控制已删除，请重选）</option>` : '';
      const list = manuals
        .map((item) => `<option value="${esc(item.id)}" ${!orphan && item.id === action.sceneId ? 'selected' : ''}>${esc(item.name)}</option>`)
        .join('');
      const wrap = document.createElement('div');
      wrap.className = 'smart-scene-row';
      wrap.innerHTML = `
        <label class="smart-field"><span>调用的手动控制</span>
          <select data-a="sceneId">${head}${list}</select></label>
        <p class="smart-scene-desc"></p>`;
      const sel = wrap.querySelector('[data-a="sceneId"]');
      const desc = wrap.querySelector('.smart-scene-desc');
      const paint = () => {
        const target = manuals.find((item) => item.id === sel.value);
        if (!target) {
          desc.textContent = '该手动控制已不存在，执行到这里会失败。';
          desc.classList.add('warn');
          return;
        }
        desc.classList.remove('warn');
        // 有分支的手动控制主动作常为空（都不命中=空操作），真正干活的在分支里。
        // 只列 actionTexts 会误显示「还没有动作」——把分支动作也并进来。
        let texts = (target.actionTexts || []).join(' · ');
        const branchTexts = Array.isArray(target.branchTexts) ? target.branchTexts : [];
        for (const branch of branchTexts) {
          const branchActions = (branch.actions || []).join(' · ');
          if (branchActions) {
            texts += `${texts ? '｜' : ''}分支「${branch.name || ''}」：${branchActions}`;
          }
        }
        if (!texts) texts = '（这个手动控制还没有动作）';
        const cool = Number(target.cooldownSec) || 0;
        desc.textContent = `${texts}${cool ? `｜冷却 ${cool} 秒（被动作调用时忽略冷却）` : ''}`;
      };
      if (!action.sceneId && sel.value) action.sceneId = sel.value;
      sel.value = action.sceneId || sel.value;
      if (sel.value !== action.sceneId) action.sceneId = sel.value;
      paint();
      sel.addEventListener('change', (event) => {
        action.sceneId = event.target.value;
        paint();
      });
      box.appendChild(wrap);
    }

    form.querySelector('[data-op="add-action"]').addEventListener('click', () => {
      if (draft.actions.length >= 20) { toast('单个场景最多 20 个动作', 'error'); return; }
      draft.actions.push({ type: 'ha', entityId: '', action: 'turn_on', param: '', onError: 'stop' });
      renderActions();
    });

    renderRules();
    renderBranches();
    renderActions();

    openDialog({
      title: isNew
        ? (draft.kind === 'manual' ? '新建手动控制' : '新建自动化')
        : (draft.kind === 'manual' ? '编辑手动控制' : '编辑自动化'),
      content: form,
      wide: true,
      saveLabel: '保存',
      onSave: async () => {
        const errorEl = form.querySelector('[data-role="error"]');
        errorEl.hidden = true;

        const serializeAction = (action) => {
          if (action.type === 'delay') return { type: 'delay', seconds: Number(action.seconds) || 1, onError: action.onError };
          if (action.type === 'wait_condition') {
            return {
              type: 'wait_condition',
              cond: serializeCondition(action.cond || { type: 'ha_state' }),
              intervalSec: Number(action.intervalSec) || 3,
              maxTries: Number(action.maxTries) || 10,
              onError: action.onError,
            };
          }
          if (action.type === 'remote') {
            return { type: 'remote', target: action.target || '', action: action.action || '', param: (action.param || '').trim(), onError: action.onError };
          }
          if (action.type === 'scene') {
            return { type: 'scene', sceneId: (action.sceneId || '').trim(), onError: action.onError };
          }
          return {
            type: 'ha',
            entityId: (action.entityId || '').trim(),
            action: (action.action || '').trim(),
            param: (action.param || '').trim(),
            onError: action.onError,
          };
        };
        const serializeCondition = (cond) => {
          if (cond.type === 'presence') {
            return { type: 'presence', deviceId: cond.deviceId || '', state: cond.state || 'present', holdSec: Number(cond.holdSec) || 0 };
          }
          if (cond.type === 'button') {
            return { type: 'button', deviceId: cond.deviceId || '', slot: Number(cond.slot) || 0 };
          }
          if (cond.type === 'time') return { type: 'time', at: cond.at || '' };
          if (cond.type === 'ha_state') {
            const out = { type: 'ha_state', entityId: (cond.entityId || '').trim(), attr: (cond.attr || '').trim(), op: cond.op || 'eq', value: (cond.value || '').trim() };
            if (cond.valueFrom) {
              out.valueFrom = { entityId: (cond.valueFrom.entityId || '').trim(), attr: (cond.valueFrom.attr || '').trim() };
            }
            return out;
          }
          return { type: 'window', days: (cond.days || []).map(Number), start: cond.start || '', end: cond.end || '' };
        };
        const serializeRules = (rules) => ({
          rules: (rules || []).map((rule) => ({
            conditions: (rule.conditions || []).map(serializeCondition),
          })),
        });
        // 新建手动控制自带一条空白 HA 动作；加分支后默认动作可留空，
        // 这条占位动作不该被当真实动作提交（否则服务端报「实体 ID 格式不对」）。
        const isBlankAction = (action) => {
          if (!action) return true;
          if (action.type === 'ha') {
            return !(action.entityId || '').trim() && !(action.param || '').trim()
              && !(action.label || '').trim() && (!action.action || action.action === 'turn_on');
          }
          if (action.type === 'remote') {
            return !(action.target || '') && !(action.action || '') && !(action.param || '').trim();
          }
          if (action.type === 'scene') return !(action.sceneId || '').trim();
          return false;
        };

        const payload = {
          name: (draft.name || '').trim(),
          kind: draft.kind,
          enabled: draft.enabled !== false,
          cooldownSec: Number(draft.cooldownSec) || 0,
          window: draft.window,
          // 有分支时丢掉编辑器自带的空白默认动作；无分支时保留原逻辑（至少要一个动作）。
          actions: (draft.kind === 'manual' && draft.branches.length
            ? draft.actions.filter((action) => !isBlankAction(action))
            : draft.actions).map(serializeAction),
        };
        if (draft.kind === 'manual') {
          // 执行分支与后台 trigger 完全分离；手动控制不会被后台自动触发。
          payload.branches = draft.branches.map((branch) => ({
            id: branch.id || '',
            name: (branch.name || '').trim(),
            when: serializeRules(branch.when && branch.when.rules),
            actions: branch.actions.filter((action) => !isBlankAction(action)).map(serializeAction),
          }));
        } else {
          // 规则内 AND、规则间 OR；服务端只认 rules 结构，旧结构在读入时已迁移。
          payload.trigger = serializeRules(draft.trigger && draft.trigger.rules);
        }
        if (!payload.name) {
          // 就地提示比 toast 更清楚：错误就在字段下面，不会跟着 3 秒后消失。
          errorEl.textContent = '请填写名称';
          errorEl.hidden = false;
          throw new Error('请填写名称');
        }
        try {
          if (isNew) {
            await api('/api/admin/scenes', { method: 'POST', body: JSON.stringify(payload) });
          } else {
            await api(`/api/admin/scenes/${encodeURIComponent(draft.id)}`, {
              method: 'PUT',
              body: JSON.stringify(payload),
            });
          }
        } catch (error) {
          errorEl.textContent = error.message;
          errorEl.hidden = false;
          throw error;
        }
        // 写入成功即可关窗。列表刷新放后台：这里会顺带核对 HA 实体目录等，
        // await 它会让「点保存」到「弹窗消失」之间空出几秒，看着像没点上。
        loadScenes(true).catch((error) => toast(`列表刷新失败：${error.message}`, 'error'));
      },
    });
  }

  state.smartReady = true;

