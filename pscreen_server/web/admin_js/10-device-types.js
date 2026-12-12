'use strict';

  async function loadDeviceTypes(force = false) {
    if (state.deviceTypes && !force) return state.deviceTypes;
    const data = await api('/api/admin/device-types');
    state.deviceTypes = data.types || [];
    return state.deviceTypes;
  }

  // ------------------------------------------------------------ 设备判定规则（规则引擎）

  function reCurType() {
    return (state.deviceTypes || []).find((t) => t.key === state.reEditKey) || (state.deviceTypes || [])[0];
  }
  function reRulesOf(t) { return Array.isArray(t && t.rules) ? t.rules : []; }

  // 判定规则里的「字段 / 操作符」下拉：原生 datalist 会按已输入内容过滤，
  // 输入 contains 就只剩 contains/not_contains、输入 entity_id 就只剩自己，
  // 看不全。这里改成点击弹出「全部」候选（不过滤），同时保留手填任意值。
  const RE_COMBO_OPTIONS = {
    field: [
      { v: 'domain', d: '实体域：switch 开关 / climate 空调 / water_heater 热水器' },
      { v: 'entity_id', d: '实体 ID，如 switch.bedroom；常用「包含」匹配' },
      { v: 'name', d: '设备名，如「米家热水器」' },
      { v: 'state', d: '当前状态值，如 on / off' },
      { v: 'attr.current_temperature', d: '当前温度属性，空调/热水器用它判类型' },
      { v: 'attr.temperature', d: '温度属性，部分设备上报' },
      { v: 'attr.percentage', d: '百分比属性，如风扇风速、灯亮度' },
      { v: 'attr.options', d: '可选值列表，如「自来水」「标准洗」' },
      { v: 'device.model', d: '设备型号，如 xiaomi.waterheater3，比实体 ID 稳定' },
      { v: 'device.name', d: '设备名称（来自 HA 设备注册表）' },
      { v: 'device.manufacturer', d: '厂商，如 xiaomi' },
      { v: 'device.kind', d: '自有终端类型：tv = 我们的 TV 端（小米盒子请继续用 device.model 判 tv_box）' },
      { v: 'device.fwTarget', d: 'ESP 芯片轨道：esp32s3 / esp32c6；两台的 kind 与 platform 都一样，只能用这个区分' },
    ],
    op: [
      { v: 'eq', d: '等于，值完全相同' },
      { v: 'neq', d: '不等于' },
      { v: 'contains', d: '包含：字符串/列表里含某值' },
      { v: 'not_contains', d: '不包含' },
      { v: 'startsWith', d: '开头是，自动忽略 button./switch. 域前缀' },
      { v: 'not_startsWith', d: '开头不是' },
      { v: 'exists', d: '存在且有值（无需填右侧的值）' },
      { v: 'gt', d: '大于，按数值比较' },
      { v: 'lt', d: '小于，按数值比较' },
    ],
  };
  let reComboMenu = null;
  function closeReCombo() {
    if (!reComboMenu) return;
    const active = document.activeElement;
    // 焦点仍在某个候选框上（如从 A 点到 B）时不关，避免误关刚打开的菜单
    if (active && active.matches && active.matches('[data-combo]')) return;
    reComboMenu.hidden = true;
  }
  function attachReCombo(input) {
    input.addEventListener('click', () => {
      const kind = input.dataset.combo;
      const opts = RE_COMBO_OPTIONS[kind] || [];
      if (!reComboMenu) {
        reComboMenu = document.createElement('div');
        reComboMenu.className = 're-combo-menu';
        document.body.appendChild(reComboMenu);
        // 点菜单外关闭
        document.addEventListener('mousedown', (e) => {
          if (reComboMenu && !reComboMenu.hidden && !reComboMenu.contains(e.target)
              && !e.target.closest('[data-combo]')) reComboMenu.hidden = true;
        });
      }
      reComboMenu.innerHTML = opts.map((o) =>
        `<div class="re-combo-opt${o.v === input.value ? ' active' : ''}" data-val="${esc(o.v)}">`
        + `<span class="v">${esc(o.v)}</span><span class="d">${esc(o.d)}</span></div>`).join('');
      reComboMenu.querySelectorAll('.re-combo-opt').forEach((el) => {
        el.addEventListener('mousedown', (e) => {
          e.preventDefault(); // 抢在 input 失焦前，避免菜单先关
          input.value = el.dataset.val;
          input.dispatchEvent(new Event('input', { bubbles: true })); // 走原有同步逻辑
          reComboMenu.hidden = true;
          input.focus();
        });
      });
      const r = input.getBoundingClientRect();
      const menuW = Math.min(400, window.innerWidth * 0.92);
      reComboMenu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menuW - 8)) + 'px';
      // 空间不足时翻到输入框上方，避免菜单超出视口底部
      const menuH = Math.min(window.innerHeight * 0.6, 460);
      const below = r.bottom + 4;
      reComboMenu.style.top = (below + menuH > window.innerHeight ? Math.max(8, r.top - menuH - 4) : below) + 'px';
      reComboMenu.hidden = false;
    });
    // 菜单打开时不随输入过滤：输入任意内容仍显示全部候选；手填值照常生效
    input.addEventListener('blur', () => { setTimeout(closeReCombo, 150); });
  }

  function renderReTypeList() {
    const host = $('re-type-list');
    if (!host || !state.deviceTypes) return;
    const types = state.deviceTypes;
    if (!state.reEditKey || !types.some((t) => t.key === state.reEditKey)) state.reEditKey = types[0] ? types[0].key : null;
    host.innerHTML = types.map((t) => {
      // icon 可能是 Material 名（water_drop）。列表只显示一个字形 / 中文标签，
      // 不能把长英文名塞进 20px 图标位，否则会和中文标签重叠。
      const rawIcon = String(t.icon || '✦');
      const glyph = PV_ICON_GLYPHS[rawIcon.toLowerCase()]
        || (Array.from(rawIcon).length <= 2 ? rawIcon : '✦');
      return `
      <div class="dt-item ${t.key === state.reEditKey ? 'active' : ''}" data-key="${esc(t.key)}">
        <span class="ic">${esc(glyph)}</span><span>${esc(t.label || t.key || '通用兜底')}</span>
        ${t.dynamic ? '<span class="use">自定义</span>' : ''}
        <span class="use">${reRulesOf(t).length} 规则</span>
      </div>`;
    }).join('');
    host.querySelectorAll('.dt-item').forEach((el) => {
      el.addEventListener('click', () => {
        const changed = state.reEditKey !== el.dataset.key;
        state.reEditKey = el.dataset.key;
        renderReTypeList(); renderReRules(); clearReTestResult();
        // 切换类型后预览设备列表按新类型重新匹配（没命中就退回全部设备）。
        if (changed && typeof loadPreviewDevices === 'function') loadPreviewDevices(true);
      });
    });
    if ($('re-meta')) $('re-meta').textContent = `${types.length} 种类型 · ${types.reduce((n, t) => n + reRulesOf(t).length, 0)} 条规则`;
    // 首次进入规则页时异步取一次设备列表；已有缓存就不再请求。
    if (!state.pvDeviceResults && typeof loadPreviewDevices === 'function') loadPreviewDevices();
  }

  /** 把当前类型的 card 配置（span / layout / 灰度开关）填进卡片布局编辑区。 */
  function renderReCard(t) {
    const card = (t && t.card) || {};
    const span = card.span || { col: 1, row: 1 };
    const spanSel = $('re-span');
    if (spanSel) spanSel.value = `${span.col || 1}x${span.row || 1}`;
    const ge = $('re-generic-enabled');
    if (ge) ge.checked = card.genericEnabled === true;
    const iconEl = $('re-card-icon');
    if (iconEl) iconEl.value = card.icon || t.icon || '';
    const colorEl = $('re-type-color');
    if (colorEl) colorEl.value = t.color || '';
    const bgEl = $('re-card-bg');
    if (bgEl) bgEl.value = card.bg || '';
    const dbgEl = $('re-card-disabled-bg');
    if (dbgEl) dbgEl.value = card.disabledBg || '';
    const graceEl = $('re-sleep-grace');
    if (graceEl) graceEl.value = String(card.sleepGraceSeconds || 0);
    const layoutEl = $('re-layout');
    if (layoutEl) {
      layoutEl.value = card.layout ? JSON.stringify(card.layout, null, 2) : '';
    }
    const status = $('re-layout-status');
    if (status) status.textContent = card.layout ? '已配置自定义布局' : '使用默认布局';
    if (typeof refreshCardPreview === 'function') refreshCardPreview();
  }

  /** 从编辑区读取 card 配置；layout 文本解析失败时抛出，交调用方提示。 */
  function readReCard() {
    const spanSel = $('re-span');
    const parts = String((spanSel && spanSel.value) || '1x1').split('x').map(Number);
    const span = { col: parts[0] || 1, row: parts[1] || 1 };
    const ge = $('re-generic-enabled');
    const iconEl = $('re-card-icon');
    const icon = iconEl ? String(iconEl.value || '').trim() : '';
    const bgEl = $('re-card-bg');
    const dbgEl = $('re-card-disabled-bg');
    const graceEl = $('re-sleep-grace');
    const layoutEl = $('re-layout');
    let layout = null;
    if (layoutEl && layoutEl.value.trim()) {
      layout = JSON.parse(layoutEl.value); // 解析失败由调用方 catch
    }
    return {
      span,
      layout,
      icon,
      bg: bgEl ? String(bgEl.value || '').trim() : '',
      disabledBg: dbgEl ? String(dbgEl.value || '').trim() : '',
      sleepGraceSeconds: graceEl ? Math.max(0, Math.min(2592000, Math.round(Number(graceEl.value) || 0))) : 0,
      genericEnabled: !!(ge && ge.checked),
    };
  }

  function setLayoutStatus(msg, ok = true) {
    const el = $('re-layout-status');
    if (el) {
      el.textContent = msg;
      el.style.color = ok ? 'var(--accent)' : '#ff8080';
    }
  }

  function renderReRules() {
    const host = $('re-rules');
    const t = reCurType();
    if (!host) return;
    if (!t) { host.innerHTML = '<div class="empty">无类型</div>'; return; }
    if ($('re-title')) $('re-title').textContent = `判定规则 · ${t.label || t.key || '通用兜底'}`;
    if ($('re-priority')) $('re-priority').value = Number(t.priority) || 5;
    renderReCard(t);
    const rules = reRulesOf(t);
    if (!rules.length) {
      host.innerHTML = '<div class="empty">该类型暂无规则，点下方「添加规则」。</div>';
      return;
    }
    host.innerHTML = rules.map((r, ri) => {
      const conds = Array.isArray(r.conds) ? r.conds : [];
      const condHtml = conds.map((c, ci) => `
        <div class="re-cond">
          <span class="lbl">${ci === 0 ? '当' : '且'}</span>
          <input type="text" value="${esc(c.field)}" data-r="${ri}" data-c="${ci}" data-k="field" data-combo="field" title="字段：点击看全部候选，也可手填 attr.xxx / device.model">
          <input type="text" value="${esc(c.op)}" data-r="${ri}" data-c="${ci}" data-k="op" data-combo="op" title="操作符：点击看全部候选">
          <input type="text" value="${esc(c.value)}" data-r="${ri}" data-c="${ci}" data-k="value" placeholder="值" ${c.op === 'exists' ? 'disabled' : ''}>
          <button class="re-btn-icon" type="button" data-del-cond="${ri}:${ci}" title="删除条件">×</button>
        </div>`).join('');
      return `
        <div class="re-rule ${r.enabled === false ? 'off' : ''}">
          <div class="re-rule-head">
            <input class="sw" type="checkbox" data-toggle-rule="${ri}" ${r.enabled !== false ? 'checked' : ''} title="启用">
            <input type="text" value="${esc(r.name || '')}" data-rule-name="${ri}" placeholder="规则名称">
            <button class="re-btn-icon" type="button" data-del-rule="${ri}" title="删除规则">×</button>
          </div>
          ${condHtml}
          <div class="re-btn-row"><button class="btn small" type="button" data-add-cond="${ri}">＋ 条件</button></div>
        </div>`;
    }).join('');

    host.querySelectorAll('[data-toggle-rule]').forEach((el) => el.addEventListener('change', () => {
      reCurType().rules[+el.dataset.toggleRule].enabled = el.checked;
      renderReRules(); renderReTypeList(); clearReTestResult();
    }));
    host.querySelectorAll('[data-rule-name]').forEach((el) => el.addEventListener('input', () => {
      reCurType().rules[+el.dataset.ruleName].name = el.value;
    }));
    host.querySelectorAll('[data-del-rule]').forEach((el) => el.addEventListener('click', () => {
      reCurType().rules.splice(+el.dataset.delRule, 1);
      renderReRules(); renderReTypeList(); clearReTestResult();
    }));
    host.querySelectorAll('[data-add-cond]').forEach((el) => el.addEventListener('click', () => {
      reCurType().rules[+el.dataset.addCond].conds.push({ field: 'domain', op: 'eq', value: '' });
      renderReRules(); clearReTestResult();
    }));
    host.querySelectorAll('[data-del-cond]').forEach((el) => el.addEventListener('click', () => {
      const [ri, ci] = el.dataset.delCond.split(':').map(Number);
      reCurType().rules[ri].conds.splice(ci, 1);
      renderReRules(); clearReTestResult();
    }));
    host.querySelectorAll('.re-cond input[data-k]').forEach((el) => el.addEventListener('input', () => {
      const ri = +el.dataset.r, ci = +el.dataset.c, k = el.dataset.k;
      const cond = reCurType().rules[ri].conds[ci];
      cond[k] = el.value;
      if (k === 'op') {
        const valInput = el.parentElement.querySelector('input[data-k="value"]');
        if (valInput) valInput.disabled = el.value === 'exists';
      }
      clearReTestResult();
    }));
    // 字段 / 操作符：点击展开全部候选（不过滤），仍可手填
    host.querySelectorAll('.re-cond input[data-combo]').forEach(attachReCombo);
    renderReWrappers(t);
  }

  // ------------------------------------------------------------ 动作封装（类型级，同类设备复用）
  const RW_CLASSES = [
    { v: 'action', d: '动作' },
    { v: 'state', d: '状态' },
    { v: 'attr', d: '属性' },
    { v: 'appname', d: '应用名' },
  ];
  // 与 server/deviceTypes.js 的 WRAPPER_ACTIONS 保持一致（顺序便于查找）。
  const RW_ACTIONS = [
    'turn_on', 'turn_off', 'toggle', 'press', 'run',
    'set_temperature', 'set_hvac_mode', 'set_operation_mode', 'set_percentage',
    'fan_mode', 'media_play',
    'fan_oscillate', 'fan_percentage', 'light_brightness', 'notify',
    'brightness', 'color_temp', 'set_position',
    'volume_up', 'volume_down', 'volume_set', 'volume_mute',
    'media_pause', 'media_play_pause', 'media_previous_track', 'media_next_track',
    'select_source', 'select_option', 'number_set', 'next_effect', 'next_option',
  ];

  function reWrappersOf(t) { return Array.isArray(t && t.wrappers) ? t.wrappers : []; }
  function newWrapperId() {
    return 'w_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }
  function setWrapperStatus(msg, ok = true) {
    const el = $('re-wrapper-status');
    if (el) { el.textContent = msg; el.style.color = ok ? 'var(--accent)' : '#ff8080'; }
  }

  /** 类别切换时只替换 op 控件，不影响同一行其它输入。 */
  function wrapperOpControl(row, w) {
    const clsEl = row.querySelector('[data-w="class"]');
    const host = row.querySelector('[data-role="op-slot"]');
    if (!clsEl || !host) return;
    const cls = clsEl.value;
    if (cls === 'state') {
      host.innerHTML = '<span class="hint" style="display:inline-flex;align-items:center;padding:0 6px">读取 state</span>';
      return;
    }
    if (cls === 'appname') {
      host.innerHTML = '<span class="hint" style="display:inline-flex;align-items:center;padding:0 6px">列表→包名→中文名</span>';
      return;
    }
    if (cls === 'action') {
      const cur = RW_ACTIONS.indexOf(w.op) >= 0 ? w.op : 'toggle';
      host.innerHTML = '<select data-w="op" title="语义动作，保存后各场景翻译自己的语法">'
        + RW_ACTIONS.map((a) => `<option value="${esc(a)}"${a === cur ? ' selected' : ''}>${esc(a)}</option>`).join('')
        + '</select>';
      return;
    }
    const attr = String(w.op || '').startsWith('attr:') ? String(w.op).slice(5) : (w.op || '');
    host.innerHTML = `<input type="text" data-w="op" value="${esc(attr)}" placeholder="属性名，如 current_temperature" style="width:180px" title="填属性名，保存为 attr:属性名">`;
  }

  function renderReWrappers(t) {
    const host = $('re-wrappers');
    if (!host) return;
    const list = reWrappersOf(t);
    if (!list.length) {
      host.innerHTML = '<div class="empty">该类型暂无封装。点「＋ 添加封装」，例如：开机 / 动作 / 特征 _on_p_2_1 / toggle。</div>';
      return;
    }
    host.innerHTML = list.map((w, i) => {
      const cls = RW_CLASSES.some((c) => c.v === w.class) ? w.class : 'state';
      const paramPh = cls === 'appname' ? '当前包名实体特征' : '参数（可选）';
      const paramTitle = cls === 'appname'
        ? '应用名封装：这里填「当前包名实体」的 ID 后缀，实体特征栏填「应用列表实体」的后缀'
        : '步长或预设值，如 +25 / 制冷';
      return `<div class="re-wrapper-row" data-id="${esc(w.id || newWrapperId())}" data-i="${i}" style="border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:10px;background:var(--panel-2)">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
          <span class="hint" style="font-size:11px;color:var(--accent)">封装 ${i + 1}</span>
          <label class="inline-check" title="关掉后不出现在弹窗，但不删除"><input type="checkbox" data-w="enabled"${w.enabled !== false ? ' checked' : ''}><span>启用</span></label>
          <input type="text" data-w="name" value="${esc(w.name || '')}" placeholder="语义名，如 开启或关闭" style="flex:1 1 160px" title="插入实体弹窗里显示的名字">
          <button class="re-btn-icon" type="button" data-del-wrapper="${i}" title="删除封装">×</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <select data-w="class" title="动作 / 状态 / 属性 / 应用名">${RW_CLASSES.map((c) => `<option value="${c.v}"${cls === c.v ? ' selected' : ''}>${c.d}</option>`).join('')}</select>
          <input type="text" data-w="feature" value="${esc(w.feature || '')}" placeholder="实体特征（后缀/子串）" style="flex:2 1 180px" title="在该设备的实体组内匹配；不要写完整 entity_id">
          <span data-role="op-slot"></span>
          <input type="text" data-w="param" value="${esc(w.param || '')}" placeholder="${esc(paramPh)}" style="flex:1 1 120px" title="${esc(paramTitle)}">
          <input type="text" data-w="domain" value="${esc(w.domain || '')}" placeholder="域（可选）" style="flex:1 1 80px" title="限定只在某个 HA 域匹配，如 fan / button">
        </div>
        <div class="hint" style="font-size:11px;margin-top:6px">ID ${esc(w.id || '')}</div>
      </div>`;
    }).join('');
    host.querySelectorAll('.re-wrapper-row').forEach((row, i) => {
      wrapperOpControl(row, list[i] || { op: '' });
      const clsEl = row.querySelector('[data-w="class"]');
      if (clsEl) clsEl.addEventListener('change', () => {
        const old = row.querySelector('[data-w="op"]');
        wrapperOpControl(row, { op: old ? old.value : '' });
      });
      const del = row.querySelector('[data-del-wrapper]');
      if (del) del.addEventListener('click', () => {
        syncReWrappers();
        const arr = reWrappersOf(reCurType());
        arr.splice(i, 1);
        reCurType().wrappers = arr;
        renderReWrappers(reCurType());
        setWrapperStatus('已删除，点「保存并生效」后写入');
      });
    });
  }

  /** 从编辑区读取封装（不写 state），保存 / 试运行共用。 */
  function readReWrappers() {
    const rows = document.querySelectorAll('#re-wrappers .re-wrapper-row');
    return Array.from(rows).map((row) => {
      const get = (k) => {
        const el = row.querySelector(`[data-w="${k}"]`);
        return el ? String(el.value || '').trim() : '';
      };
      const cls = get('class') || 'state';
      let op = 'state';
      if (cls === 'action') op = get('op') || 'toggle';
      else if (cls === 'appname') op = 'appname';
      else if (cls === 'attr') op = 'attr:' + get('op').replace(/[^a-zA-Z0-9_.]/g, '');
      const en = row.querySelector('[data-w="enabled"]');
      return {
        id: row.dataset.id || newWrapperId(),
        name: get('name'),
        class: cls,
        feature: get('feature'),
        op,
        param: get('param'),
        domain: get('domain').toLowerCase().replace(/[^a-z0-9_]/g, ''),
        enabled: en ? en.checked : true,
      };
    });
  }
  function syncReWrappers() {
    const t = reCurType();
    if (t) t.wrappers = readReWrappers();
  }

  /**
   * 封装试运行的设备源：与「卡片预览」同源，取 classify-all 里命中当前类型的设备。
   * 旧实现遍历全部 HA 实体，导致下拉里出现无关设备要手动翻找；现在默认只列命中项，
   * 0 命中才退回全部（仍加「未命中当前类型」标记，方便照着真实设备调规则）。
   */
  function reWrapperTestDevices() {
    const all = state.pvDeviceResults || [];
    const cur = reCurType();
    const curKey = cur ? cur.key : '';
    const matched = all.filter((r) => r.key === curKey);
    // classify-all 还没回来时才退回判定测试的设备源，避免下拉空着没法试。
    if (!all.length && (state.reTestEntities || []).length) {
      return { matched: [], list: state.reTestEntities, curKey, fallback: true };
    }
    return { matched, list: matched.length ? matched : all, curKey, fallback: false };
  }

  function renderWrapperDeviceSel() {
    const sel = $('re-wrapper-device');
    if (!sel) return;
    const { matched, list, fallback } = reWrapperTestDevices();
    state.wrapperTestDevices = list;
    const previous = sel.value;
    sel.innerHTML = list.length
      ? `<option value="__all__">${matched.length ? `全部命中设备（${matched.length} 台）` : `全部设备（当前类型 0 台命中，共 ${list.length} 台）`}</option>`
        + list.map((r, i) => `<option value="${i}">${esc([r.name, r.areaName].filter(Boolean).join(' · '))}${matched.length ? '' : '（未命中当前类型）'}</option>`).join('')
      : '<option value="">无设备</option>';
    const keep = previous === '__all__' || (previous !== '' && Number(previous) < list.length);
    sel.value = list.length ? (keep ? previous : '__all__') : '';
    const meta = $('re-wrapper-device-meta');
    if (meta) meta.textContent = fallback
      ? `判定结果加载中，暂列 ${list.length} 台候选设备`
      : (matched.length
        ? `只列命中当前类型的 ${matched.length} 台设备`
        : (list.length ? `当前类型 0 台命中，退回全部 ${list.length} 台` : '设备列表加载中…'));
  }

  /** classify-all 的实体用 attrs，旧判定测试用 attributes，这里统一。 */
  function reWrapEntities(dev) {
    return ((dev && dev.entities) || []).map((e) => ({
      id: String(e.id || ''),
      domain: String(e.domain || ''),
      name: String(e.name || ''),
      state: e.state == null ? '' : String(e.state),
      attributes: e.attributes || e.attrs || {},
    }));
  }

  /** 与服务端 matchWrapperEntity 同构：后缀精确优先，其次子串，全量返回（不再截前 5 个）。 */
  function reWrapHits(entities, w) {
    const scoped = entities.filter((e) => e.id && (!w.domain || e.domain === w.domain));
    const f = String(w.feature || '').toLowerCase();
    if (!f) return { hits: [], exact: false };
    const exact = scoped.filter((e) => String(e.id).toLowerCase().endsWith(f));
    return exact.length
      ? { hits: exact, exact: true }
      : { hits: scoped.filter((e) => String(e.id).toLowerCase().includes(f)), exact: false };
  }

  function reWrapValue(entity, w) {
    if (w.class === 'state') return entity.state;
    if (w.class === 'attr') {
      const attr = String(w.op || '').slice(5);
      const v = entity.attributes[attr];
      return v != null && v !== '' ? v : entity.state;
    }
    return '—';
  }

  /** 与服务端 voice_wrappers.parseAppList 同构：只取闭合完整的 name/pkg 对，跳过被 255 字符截断的尾巴。 */
  function reParseAppList(raw) {
    const out = [];
    const re = /"name"\s*:\s*"([^"]*)"\s*,\s*"pkg"\s*:\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(String(raw == null ? '' : raw)))) {
      const name = m[1].trim(), pkg = m[2].trim();
      if (name && pkg) out.push({ name, pkg });
    }
    return out;
  }

  /** appname 试运行：实体特征=应用列表，参数=当前包名实体，合成中文名（查不到回落包名）。 */
  function reWrapAppNameTest(ents, w, mark) {
    const list = reWrapHits(ents, w);
    const f2 = String(w.param || '').toLowerCase();
    const exact2 = f2 ? ents.filter((e) => e.id && e.id.toLowerCase().endsWith(f2)) : [];
    const hits2 = f2 ? (exact2.length ? exact2 : ents.filter((e) => e.id && e.id.toLowerCase().includes(f2))) : [];
    for (const e of hits2) mark(e.id, w.name || w.id);
    let value = '—';
    if (list.hits.length === 1 && hits2.length === 1) {
      const apps = reParseAppList(list.hits[0].state);
      const pkg = String(hits2[0].state || '').trim();
      const hit = apps.find((a) => a.pkg === pkg);
      value = hit ? hit.name : (pkg || '—');
    }
    return { list, hits2, value };
  }

  /** 属性值格式化：对象/数组转 JSON，便于照着看当前值。 */
  function reWrapAttrVal(v) {
    if (v == null) return '—';
    if (typeof v === 'object') {
      try { return JSON.stringify(v); } catch (_) { return String(v); }
    }
    return String(v);
  }

  /** 实体全部属性（点开实体后展示），属性名可直接填进「属性」封装的属性名框。 */
  function reWrapAttrRows(e) {
    const attrs = e.attributes || {};
    const keys = Object.keys(attrs).sort();
    if (!keys.length) return '<span class="hint">该实体没有额外属性，只有一个 state 值</span>';
    return keys.map((k) => `<div style="margin:2px 0"><code style="color:var(--accent)">${esc(k)}</code> <span class="hint">=</span> ${esc(reWrapAttrVal(attrs[k]))}</div>`).join('');
  }

  function reWrapDeviceHtml(dev, wrappers, open, keepEnt) {
    const ents = reWrapEntities(dev);
    const marks = new Map();
    const checks = [];
    for (const w of wrappers) {
      const { hits, exact } = reWrapHits(ents, w);
      const name = w.name || w.id;
      for (const e of hits) {
        if (!marks.has(e.id)) marks.set(e.id, []);
        marks.get(e.id).push(name);
      }
      const legal = w.class !== 'action' || RW_ACTIONS.indexOf(w.op) >= 0;
      if (w.class === 'appname') {
        const t = reWrapAppNameTest(ents, w, (id, label) => {
          if (!marks.has(id)) marks.set(id, []);
          if (marks.get(id).indexOf(label) < 0) marks.get(id).push(label);
        });
        const detail = (!w.feature || !w.param)
          ? '<span class="hint">两个特征都要填：实体特征栏=应用列表实体，参数栏=当前包名实体</span>'
          : (t.list.hits.length !== 1 || t.hits2.length !== 1
            ? `<span style="color:#ff8080">应用列表命中 ${t.list.hits.length} 个、当前包名实体命中 ${t.hits2.length} 个，必须各 1 个</span>`
            : `<span style="color:#4dd4ac">解析结果 = ${esc(t.value)}</span>
               <div class="hint" style="margin-top:2px">列表 <code>${esc(t.list.hits[0].id)}</code> · 包名 <code>${esc(t.hits2[0].id)}</code> = ${esc(t.hits2[0].state)}</div>`);
        checks.push(`<div style="margin:6px 0"><b>${esc(name)}</b> <span class="hint">(${esc(w.class)} · 列表 ${esc(w.feature)} · 包名 ${esc(w.param)}${w.domain ? ' · 域 ' + esc(w.domain) : ''})</span><br>${detail}</div>`);
        continue;
      }
      // 特征还没填时不要报「未命中」，直接引导去看上面列出的实体，避免第一次无从下手。
      const detail = !w.feature
        ? '<span class="hint">还没填实体特征：照上面列出的实体，填 ID 的后缀或子串即可</span>'
        : (!hits.length
          ? '<span style="color:#ff8080">未命中实体（检查特征 / 适用域）</span>'
          : `<span style="color:${hits.length > 1 ? '#FFAB40' : '#4dd4ac'}">命中 ${hits.length} 个${hits.length > 1 ? '（运行时取第 1 个）' : ''} · ${exact ? '后缀精确' : '子串兜底'}</span>
           <div class="hint" style="margin-top:2px">${hits.map((e) => `<code>${esc(e.id)}</code>${w.class === 'action' ? '' : ' = ' + esc(reWrapValue(e, w))}`).join('<br>')}</div>`);
      checks.push(`<div style="margin:6px 0"><b>${esc(name)}</b> <span class="hint">(${esc(w.class)} · ${esc(w.op)}${w.param ? '(' + esc(w.param) + ')' : ''} · 特征 ${esc(w.feature)}${w.domain ? ' · 域 ' + esc(w.domain) : ''})</span>${legal ? '' : ' · <b style="color:#ff8080">动作非法</b>'}<br>${detail}</div>`);
    }
    const entRows = ents.map((e) => {
      const hitNames = marks.get(e.id);
      // entity_id 自身已带域前缀（button.xxx），前面别再拼一次域，否则显示成 buttonbutton.xxx。
      const prefix = e.domain ? `${e.domain.toLowerCase()}.` : '';
      const shortId = prefix && e.id.toLowerCase().startsWith(prefix)
        ? e.id.slice(e.domain.length + 1) : e.id;
      const entKey = dev.id + '|' + e.id;
      const entOpen = keepEnt && keepEnt(entKey);
      return `<details class="re-ent" data-ent-id="${esc(entKey)}" ${entOpen ? 'open' : ''} style="margin:2px 0">
        <summary style="cursor:pointer">${e.domain ? `<span class="d">${esc(e.domain)} · </span>` : ''}<span class="eid">${esc(shortId)} <span class="hint">= ${esc(e.state)}</span>${hitNames ? ` <span style="color:#4dd4ac">← ${esc(hitNames.join('、'))}</span>` : ''}</span></summary>
        <div style="margin:4px 0 4px 14px;padding:4px 8px;border-left:2px solid var(--line)">
          <div class="hint" style="margin-bottom:2px">state = <code>${esc(e.state)}</code></div>
          <div class="hint" style="margin-bottom:2px">属性（属性名填进「属性」封装的第 2 格）</div>
          ${reWrapAttrRows(e)}
        </div>
      </details>`;
    }).join('') || '<span class="hint">该设备没有实体</span>';
    return `<details ${open ? 'open' : ''} data-dev-id="${esc(dev.id)}" style="margin:8px 0;border:1px solid var(--line);border-radius:8px;padding:6px 8px">
      <summary style="cursor:pointer"><b>${esc(dev.name || dev.id)}</b> <span class="hint">${esc(dev.id)}${dev.areaName ? ' · ' + esc(dev.areaName) : ''} · ${ents.length} 个实体</span></summary>
      <div style="margin-top:6px"><span class="hint">该设备全部实体（点实体可展开看属性和当前值；← 标注命中了哪条封装）</span>${entRows}</div>
      ${checks.length ? `<div style="margin-top:8px;border-top:1px dashed var(--line);padding-top:4px"><span class="hint">逐条封装命中详情</span>${checks.join('')}</div>` : ''}
    </details>`;
  }

  function verifyReWrappers() {
    const host = $('re-wrapper-result');
    const sel = $('re-wrapper-device');
    if (!host) return;
    // 重新验证会重建结果区 DOM：先记下用户手动展开的设备，渲染后恢复，
    // 否则每点一次「验证封装」所有设备又收回去了。
    const opened = new Set();
    const openedEnt = new Set();
    host.querySelectorAll('details[data-dev-id][open]').forEach((el) => opened.add(el.dataset.devId));
    host.querySelectorAll('details[data-ent-id][open]').forEach((el) => openedEnt.add(el.dataset.entId));
    const keepOpen = (d) => opened.has(String(d.id));
    const keepEnt = (key) => openedEnt.has(key);
    const wrappers = readReWrappers(); // 不过滤空特征：首次配置时要靠这里的实体列表照着填
    const devices = state.wrapperTestDevices || [];
    if (!devices.length) { host.innerHTML = '<span class="hint">没有可验证的设备，先加载 HA 实体。</span>'; return; }
    const withFeature = wrappers.filter((w) => w.feature).length;
    const tip = withFeature
      ? `正在验证 ${devices.length} 台命中设备的 ${withFeature} 条封装（点设备名可展开/收起）`
      : '还没填实体特征 —— 展开下面的设备，照着列出的实体 ID 填「实体特征」（后缀或子串即可）';
    const val = sel && sel.value;
    if (val === '__all__') {
      host.innerHTML = `<div class="hint" style="margin-bottom:6px">${tip}</div>`
        + devices.map((d) => reWrapDeviceHtml(d, wrappers, keepOpen(d), keepEnt)).join('');
      return;
    }
    const d = devices[Number(val)];
    if (!d) { host.innerHTML = '<span class="hint">没有可验证的设备，先加载 HA 实体。</span>'; return; }
    host.innerHTML = `<div class="hint" style="margin-bottom:6px">${tip}</div>` + reWrapDeviceHtml(d, wrappers, keepOpen(d), keepEnt);
  }

  /** 从 state.haDevices 构建 deviceId -> visible(true/false/null) 映射。 */
  function reVisibilityMap() {
    const map = {};
    for (const d of (state.haDevices || [])) map[d.id] = d.visible;
    return map;
  }

  function renderReTestSel() {
    const sel = $('re-test-device');
    if (!sel) return;
    const onlyVisible = !!($('re-test-only-visible') && $('re-test-only-visible').checked);
    const visMap = reVisibilityMap();
    const ents = (state.haEntities && state.haEntities.entities) || [];
    const byDevice = new Map();
    for (const e of ents) {
      const key = e.deviceId || e.id;
      if (onlyVisible && visMap[key] === false) continue;
      if (!byDevice.has(key)) byDevice.set(key, { name: e.device || e.name || key, id: key, entities: [] });
      byDevice.get(key).entities.push(e);
    }
    state.reTestEntities = Array.from(byDevice.values());
    if (state.reTestIdx >= state.reTestEntities.length) state.reTestIdx = 0;
    sel.innerHTML = state.reTestEntities.map((d, i) => `<option value="${i}" ${i === state.reTestIdx ? 'selected' : ''}>${esc(d.name)}</option>`).join('')
      || '<option>无 HA 实体</option>';
    renderReTestEnts();
    renderWrapperDeviceSel();
  }

  function renderReTestEnts() {
    const host = $('re-test-ents');
    const d = state.reTestEntities[state.reTestIdx];
    if (host) host.innerHTML = d ? d.entities.map((e) => `<div class="en"><span class="d">${esc(e.domain)}</span><span class="eid">${esc(e.id)}${e.deviceModel ? ' · ' + esc(e.deviceModel) : ''}</span></div>`).join('') : '—';
  }

  function clearReTestResult() {
    const host = $('re-test-result');
    if (host) host.innerHTML = '<span class="hint">规则已改动，点「运行判定」重新验证。</span>';
  }

  async function runReTest() {
    const d = state.reTestEntities[state.reTestIdx];
    const host = $('re-test-result');
    if (!d || !host) return;
    host.textContent = '判定中…';
    const entities = d.entities.map((e) => ({
      id: e.id, domain: e.domain, name: e.name, state: e.state, attrs: e.attributes || {},
      device: { name: e.device || '', model: e.deviceModel || '', manufacturer: e.manufacturer || '' },
    }));
    try {
      // 传编辑器当前态（含未保存改动）：改完规则不保存也能立即试，错了直接再改即可回滚。
      // 优先级输入框的值要先同步进当前类型，否则测试仍用旧优先级。
      const cur = reCurType();
      const priorityEl = $('re-priority');
      if (cur && priorityEl) cur.priority = Number(priorityEl.value) || 0;
      const data = await api('/api/admin/device-types/classify', {
        method: 'POST', body: JSON.stringify({ entities, types: state.deviceTypes }),
      });
      const r = data.result;
      if (!r) {
        host.innerHTML = '<span class="hint">没有规则命中，将落到通用兜底类型。</span><br><span class="hint" style="font-size:11px">（用的是编辑器当前规则，尚未保存也能试）</span>';
        return;
      }
      const others = (r.allHits || []).filter((h) => h.key !== r.key);
      // 当前编辑的类型没匹配上这台设备时，给醒目的排查引导（同事常卡在
      // 「条件数优先、优先级其次」这条裁决规则上，光看落选列表看不懂原因）。
      const curLabel = esc((cur && cur.label) || (cur && cur.key) || '当前类型');
      const curKey = cur && cur.key;
      const curLosingHit = curKey ? (r.allHits || []).find((h) => h.key === curKey) : null;
      const mismatchHtml = (curKey && r.key !== curKey)
        ? `<div class="re-mismatch">
            <div class="t">⚠️ 这台设备没有被识别为「${curLabel}」，实际判为「${esc(r.label || r.key)}」</div>
            <div class="b">请到下方「全局判定」表找到这台设备，对照两列：<b>识别类型</b>（最终胜出）与<b>其他命中（落选）</b>（命中但被淘汰，附具体度 / 优先级）。</div>
            ${curLosingHit
              ? `<div class="b">· 「其他命中（落选）」里<b>有</b>「${curLabel}」→ 规则命中了，但<b>条件数（具体度 ${curLosingHit.specificity}）比胜出方（${r.specificity}）少</b>而落败。判定是<b>先比条件数、相同才比优先级</b>，给当前规则<b>再加一个条件</b>就能胜出。</div>`
              : `<div class="b">· 「其他命中（落选）」里<b>没有</b>「${curLabel}」→ 规则<b>根本没命中</b>，请检查字段值（如 device.model 的真实值）和操作符是否选对。</div>`}
          </div>`
        : '';
      host.innerHTML = `${mismatchHtml}<div class="re-hit win"><span class="nm">判定结果：${esc(r.label)}</span><br>
        <span class="sc">具体度 ${r.specificity} · 优先级 ${r.priority}</span></div>
        ${(r.matchedRules || []).map((n) => `<div class="re-hit">命中规则：${esc(n)}</div>`).join('')}
        ${others.length ? `<div class="re-hit others"><span class="sc">其他也命中的类型（裁决落选）：</span><br>${
          others.map((h) => `<span class="sc">· ${esc(h.label || h.key || '通用兜底')} — 具体度 ${h.specificity} · 优先级 ${h.priority}</span>`).join('<br>')
        }</div>` : ''}
        <div class="hint" style="font-size:11px;margin-top:6px">以上按编辑器当前规则计算（含未保存改动），未保存也能试；要生效请点「保存并生效」。</div>`;
    } catch (error) {
      host.innerHTML = `<span style="color:#ff8080">判定失败：${esc(error.message)}</span>`;
    }
  }

  async function saveReType() {
    const t = reCurType();
    if (!t) return;
    try {
      const priorityEl = $('re-priority');
      const priority = priorityEl ? (Number(priorityEl.value) || 0) : (Number(t.priority) || 5);
      t.priority = priority;
      const colorEl = $('re-type-color');
      const editedColor = colorEl ? String(colorEl.value || '').trim() : '';
      if (editedColor) t.color = editedColor;
      const card = readReCard(); // layout JSON 非法时抛错，避免保存脏数据
      const wrappers = readReWrappers();
      const noFeature = wrappers.filter((w) => !w.feature).length;
      if (noFeature) toast(`有 ${noFeature} 条封装没填实体特征，已跳过`);
      // meta 对内置类型也可写：服务端 update() 会把 color 并进已有 meta，
      // 故只在用户确实输入了颜色时才带 meta，label/icon 用当前值避免被清空。
      const meta = (t.dynamic || editedColor)
        ? { label: t.label, icon: t.icon, color: t.color }
        : undefined;
      await api('/api/admin/device-types', {
        method: 'POST',
        body: JSON.stringify({
          key: t.key, rules: reRulesOf(t), priority, card, wrappers, meta,
        }),
      });
      state.deviceTypes = null;
      await loadDeviceTypes();
      renderReTypeList(); renderReRules();
      toast('判定规则、卡片布局与动作封装已保存，即时生效');
    } catch (error) { toast('保存失败：' + error.message, 'error'); }
  }

  async function resetReType() {
    const t = reCurType();
    if (!t) return;
    if (!confirm(`恢复「${t.label || t.key}」的默认规则？`)) return;
    try {
      await api('/api/admin/device-types/reset', { method: 'POST', body: JSON.stringify({ key: t.key }) });
      state.deviceTypes = null;
      await loadDeviceTypes();
      renderReTypeList(); renderReRules(); clearReTestResult();
      toast('已恢复默认');
    } catch (error) { toast('恢复失败：' + error.message, 'error'); }
  }

  async function createReType() {
    const label = ($('re-nt-label').value || '').trim();
    const key = ($('re-nt-key').value || '').trim();
    if (!label || !key) { toast('请填名称和 key', 'error'); return; }
    try {
      await api('/api/admin/device-types/create', {
        method: 'POST',
        body: JSON.stringify({
          key, label, icon: ($('re-nt-icon').value || '✦').trim(), color: ($('re-nt-color').value || '#4dd4ac').trim(),
        }),
      });
      $('re-nt-box').hidden = true;
      $('re-nt-label').value = ''; $('re-nt-key').value = '';
      state.deviceTypes = null;
      await loadDeviceTypes();
      state.reEditKey = key;
      renderReTypeList(); renderReRules();
      toast('类型已创建');
    } catch (error) { toast('创建失败：' + error.message, 'error'); }
  }

  $('re-add-type').addEventListener('click', () => { $('re-newtype-box').hidden = !$('re-newtype-box').hidden; });
  $('re-nt-save').addEventListener('click', createReType);
  $('re-add-rule').addEventListener('click', () => {
    const t = reCurType(); if (!t) return;
    t.rules.push({ id: 'r' + Date.now(), name: '新规则 ' + (t.rules.length + 1), enabled: true, conds: [{ field: 'domain', op: 'eq', value: '' }] });
    renderReRules(); renderReTypeList(); clearReTestResult();
  });
  $('re-save').addEventListener('click', saveReType);
  $('re-reset').addEventListener('click', resetReType);
  $('re-wrapper-add').addEventListener('click', () => {
    const t = reCurType(); if (!t) return;
    syncReWrappers();
    const arr = reWrappersOf(t);
    arr.push({ id: newWrapperId(), name: `封装 ${arr.length + 1}`, class: 'action', feature: '', op: 'toggle', param: '', domain: '', enabled: true });
    t.wrappers = arr;
    renderReWrappers(t);
    setWrapperStatus('新增一条，填好语义名与实体特征后点「保存并生效」');
  });
  $('re-wrapper-verify').addEventListener('click', verifyReWrappers);
  const wrapperDevSel = $('re-wrapper-device');
  if (wrapperDevSel) wrapperDevSel.addEventListener('change', verifyReWrappers);
  $('re-reload').addEventListener('click', async () => {
    state.deviceTypes = null;
    await loadDeviceTypes();
    renderReTypeList(); renderReRules();
  });
  $('re-test-device').addEventListener('change', (e) => {
    state.reTestIdx = parseInt(e.target.value, 10) || 0;
    renderReTestEnts(); clearReTestResult();
  });
  $('re-run-test').addEventListener('click', runReTest);

  // ------------------------------------------------------------ 全局判定测试
  async function runGlobalClassify() {
    const body = $('re-global-body');
    const meta = $('re-global-meta');
    const alertBox = $('re-global-alert');
    if (!body) return;
    // 同步优先级到当前编辑类型（未保存也能用当前值测试）
    const cur = reCurType();
    const priorityEl = $('re-priority');
    if (cur && priorityEl) cur.priority = Number(priorityEl.value) || 0;
    const onlyVisible = !!($('re-global-only-visible') && $('re-global-only-visible').checked);
    body.innerHTML = '<tr><td colspan="6" class="empty">判定中…</td></tr>';
    if (meta) meta.textContent = '';
    try {
      const data = await api('/api/admin/device-types/classify-all', {
        method: 'POST',
        body: JSON.stringify({ types: state.deviceTypes, onlyVisible }),
      });
      const rows = data.results || [];
      const currentKey = cur ? cur.key : '';
      const matched = rows.filter((r) => r.key === currentKey).length;
      if (meta) meta.textContent = `共 ${data.total} 台设备 · 当前类型「${esc(cur ? (cur.label || cur.key) : '')}」命中 ${matched} 台（已置顶）`;
      // 命中 0 台时给醒目排查提示：区分「命中但落选」和「根本没命中」。
      // 判定是先比命中条件数（specificity）再比 priority，光看 0 台无法判断原因。
      if (alertBox) {
        if (matched === 0) {
          const losing = rows.filter((r) => (r.allHits || []).some((h) => h.key === currentKey));
          const label = esc(cur ? (cur.label || cur.key) : '');
          alertBox.innerHTML = `<div class="re-mismatch" style="margin-top:8px">
            <div class="t">当前类型「${label}」命中 0 台，没有设备判成它</div>
            ${losing.length
              ? `<div class="b">有 <b>${losing.length}</b> 台设备<b>命中了本类型但落选</b>（见下方表格「其他命中（落选）」列）。判定是<b>先比命中条件数、相同才比优先级</b>，给本类型规则<b>再加一个条件</b>即可胜出。</div>`
              : `<div class="b">没有任何设备命中本类型规则。请检查：① 规则字段值是否和真实值一致（如 <b>device.model</b>、名称关键字）；② 操作符是否选对；③ 若勾选了「仅看显示到中控屏的设备」，可取消勾选后再跑一次。</div>`}
          </div>`;
        } else {
          alertBox.innerHTML = '';
        }
      }
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="6" class="empty">没有匹配的设备。</td></tr>';
        return;
      }
      // 命中当前编辑类型的行排到最前面，省去逐屏滚动找匹配项；
      // 现代浏览器 sort 是稳定排序，命中组内部保持原顺序。
      const ordered = rows.slice().sort((a, b) =>
        (a.key === currentKey ? 0 : 1) - (b.key === currentKey ? 0 : 1));
      const frag = document.createDocumentFragment();
      ordered.forEach((r, i) => {
        const tr = document.createElement('tr');
        const hit = r.key === currentKey;
        if (hit) tr.className = 're-global-hit';
        const visText = r.visible === null ? '默认' : (r.visible ? '显示' : '隐藏');
        const visCls = r.visible === false ? 'off' : '';
        const others = (r.allHits || []).filter((h) => h.key !== r.key)
          .map((h) => esc(h.label || h.key)).join('、');
        tr.innerHTML = `<td>${i + 1}</td>
          <td class="strong">${esc(r.name || r.id)}</td>
          <td class="muted">${esc(r.areaName || '—')}</td>
          <td>${r.label ? `<span class="badge">${esc(r.label)}</span>` : '<span class="muted">未命中/兜底</span>'}</td>
          <td><span class="re-global-vis ${visCls}">${visText}</span></td>
          <td class="muted">${others || '—'}</td>`;
        frag.appendChild(tr);
      });
      body.innerHTML = '';
      body.appendChild(frag);
    } catch (error) {
      body.innerHTML = `<tr><td colspan="6" class="empty" style="color:#ff8080">判定失败：${esc(error.message)}</td></tr>`;
    }
  }

  $('re-global-run').addEventListener('click', runGlobalClassify);
  const reTestOnly = $('re-test-only-visible');
  if (reTestOnly) reTestOnly.addEventListener('change', () => { state.reTestIdx = 0; renderReTestSel(); });

  // 卡片布局编辑：格式化 / 校验 / 载入默认（清空=用默认布局）
  const VALID_NODES = new Set(['row', 'column', 'wrap', 'stack', 'text', 'icon', 'button', 'chip', 'progress', 'sparkline', 'repeat', 'divider', 'spacer', 'sizedBox']);
  function validateLayoutTree(node, path = 'root', errors = []) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) { errors.push(`${path}: 节点必须是对象`); return errors; }
    if (!VALID_NODES.has(node.type)) errors.push(`${path}: 未知节点类型 ${node.type}`);
    if (node.template) validateLayoutTree(node.template, path + '.template', errors);
    if (Array.isArray(node.children)) {
      node.children.forEach((c, i) => validateLayoutTree(c, `${path}.children[${i}]`, errors));
    }
    return errors;
  }
  const fmtBtn = $('re-layout-format');
  if (fmtBtn) fmtBtn.addEventListener('click', () => {
    const el = $('re-layout');
    if (!el) return;
    try {
      if (!el.value.trim()) { setLayoutStatus('当前为空（使用默认布局）'); return; }
      el.value = JSON.stringify(JSON.parse(el.value), null, 2);
      setLayoutStatus('已格式化');
    } catch (e) { setLayoutStatus('JSON 格式错误：' + e.message, false); }
  });
  const valBtn = $('re-layout-validate');
  if (valBtn) valBtn.addEventListener('click', () => {
    const el = $('re-layout');
    if (!el) return;
    try {
      if (!el.value.trim()) { setLayoutStatus('空布局合法（使用默认布局）'); return; }
      const tree = JSON.parse(el.value);
      const errs = validateLayoutTree(tree);
      if (errs.length) setLayoutStatus('校验未通过：' + errs.slice(0, 3).join('; '), false);
      else setLayoutStatus(`校验通过（根类型 ${tree.type}）`);
    } catch (e) { setLayoutStatus('JSON 格式错误：' + e.message, false); }
  });
  const defBtn = $('re-layout-default');
  if (defBtn) defBtn.addEventListener('click', () => {
    const el = $('re-layout');
    if (el) { el.value = ''; setLayoutStatus('已清空，保存后将恢复默认布局'); }
    const spanSel = $('re-span');
    if (spanSel) spanSel.value = '1x1';
  });

  // ------------------------------------------------------------ 卡片布局实时预览（mock 数据渲染）
  // 用示例数据把 textarea 里的布局树渲染成一张卡片，改 JSON / 切换在线开关即时刷新。
  // 渲染规则对齐 Flutter 端 JsonCardRenderer：占位符 {xxx}、节点 map 值替换、row/column/progress 等。
  // Flutter _materialIcons 里的图标名在预览里用相近字形表示，避免显示一长串英文。
  const PV_ICON_GLYPHS = {
    brightness: '☀', lightbulb: '💡', power: '⏻', power_settings_new: '⏻',
    thermostat: '🌡', device_thermostat: '🌡', ac_unit: '❄', water_drop: '💧',
    wind: '✦', tv: '▣', local_fire_department: '🔥', microwave: '▣',
    washing_machine: '◉', electric_bolt: '⚡', lock: '🔒', lock_open: '🔓',
    grid_view: '▦', show_chart: '📈', volume_up: '🔊', cloud: '☁',
    // 电量档位：Material Icons 名在预览里用近似电量字形表示。
    battery_full: '🔋', battery_6_bar: '🔋', battery_5_bar: '🔋',
    battery_4_bar: '🔋', battery_3_bar: '🔋', battery_2_bar: '🪫',
    battery_1_bar: '🪫', battery_0_bar: '🪫', battery_alert: '🪫',
    battery_charging_full: '🔋',
  };

  // ---- 卡片预览：按当前类型命中情况列出真实设备，用真实实体状态/属性渲染 ----
  async function loadPreviewDevices(force = false) {
    const sel = $('re-pv-device');
    if (!sel) return;
    if (state.pvDeviceResults && !force) { renderPreviewDeviceOptions(); return; }
    const meta = $('re-pv-device-meta');
    if (meta) meta.textContent = '设备加载中…';
    try {
      // 与「全局判定测试」走同一个接口，传当前编辑器里的规则（含未保存改动）。
      const data = await api('/api/admin/device-types/classify-all', {
        method: 'POST',
        body: JSON.stringify({ types: state.deviceTypes, onlyVisible: false }),
      });
      state.pvDeviceResults = data.results || [];
      renderPreviewDeviceOptions(force);
    } catch (e) {
      if (meta) meta.textContent = '设备列表加载失败：' + e.message;
    }
  }

  function renderPreviewDeviceOptions(reset = false) {
    const sel = $('re-pv-device');
    if (!sel) return;
    const all = state.pvDeviceResults || [];
    const cur = reCurType();
    const curKey = cur ? cur.key : '';
    // 命中当前类型的排前面；0 台命中就退回全部 HA 设备（方便照着真实实体调布局）。
    const matched = all.filter((r) => r.key === curKey);
    const list = matched.length ? matched : all;
    const previous = reset ? '' : sel.value;
    sel.innerHTML = '<option value="">示例数据</option>' + list.map((r) => {
      const label = [r.name || r.id, r.areaName, matched.length ? '' : (r.label || '未命中')]
        .filter(Boolean).join(' · ');
      return `<option value="${esc(String(r.id)).replace(/"/g, '&quot;')}">${esc(label)}</option>`;
    }).join('');
    let chosen = '';
    if (previous && list.some((r) => r.id === previous)) chosen = previous;
    else if (list.length) chosen = list[0].id;
    sel.value = chosen;
    state.pvDeviceId = chosen;
    const mock = $('re-pv-mock');
    if (mock) mock.style.display = chosen ? 'none' : '';
    const meta = $('re-pv-device-meta');
    if (meta) {
      meta.textContent = !all.length ? '未读取到设备'
        : (matched.length
          ? `命中当前类型 ${matched.length} 台`
          : `当前类型 0 台命中，列出全部 ${all.length} 台`);
    }
    refreshCardPreview();
    // 封装试运行与卡片预览共用命中设备列表：规则/类型一变就同步刷新下拉并立刻出验证结果，
    // 不用再手动逐台点开找（用户实测反馈）。
    renderWrapperDeviceSel();
    verifyReWrappers();
  }

  function pvRealContext(dev) {
    const t = reCurType() || {};
    const card = t.card || {};
    const iconEl = $('re-card-icon');
    const icon = iconEl ? String(iconEl.value || '').trim() : (card.icon || t.icon || '✦');
    const ents = (dev.entities || []).map((e) => ({
      id: String(e.id || ''),
      domain: String(e.domain || ''),
      name: String(e.name || ''),
      state: String(e.state == null ? '' : e.state),
      attrs: e.attrs || {},
    }));
    // 主实体与 Flutter HaDeviceGroup.primary 对齐：先按 card.mainEntity 找，
    // 再按域权重挑；{state}/{brightnessPercent}/{attr.xxx} 都从主实体取。
    const weight = { light: 0, switch: 1, climate: 2, fan: 3, sensor: 4, binary_sensor: 5 };
    const want = String(card.mainEntity || '');
    let primary = null;
    if (want && want !== '主实体') {
      primary = ents.find((e) =>
        e.id.toLowerCase().includes(want.toLowerCase()) || e.name.includes(want)) || null;
    }
    if (!primary) {
      primary = ents.slice().sort((a, b) =>
        (weight[a.domain] == null ? 9 : weight[a.domain]) - (weight[b.domain] == null ? 9 : weight[b.domain]))[0] || null;
    }
    // 注意：不要叫 state，否则会遮蔽全局 admin state，函数开头访问会触发 TDZ。
    const devState = primary ? primary.state : '';
    const isOn = devState === 'on';
    const attrs = primary ? primary.attrs : {};
    const rawBright = Number(attrs.brightness);
    const pctRaw = Number(attrs.percentage);
    const bright = Number.isFinite(rawBright) && rawBright > 0
      ? Math.round(rawBright * 100 / 255)
      : (Number.isFinite(pctRaw) ? pctRaw : 0);
    let main = isOn ? '已开启' : '已关闭';
    const mainAttr = String(card.mainAttr || '');
    if (primary && mainAttr && attrs[mainAttr] != null && String(attrs[mainAttr]).length) {
      main = String(attrs[mainAttr]);
    }
    const name = dev.name || dev.id || '设备';
    const room = dev.areaName || '';
    const colorEl = $('re-type-color');
    const color = colorEl && String(colorEl.value || '').trim()
      ? String(colorEl.value).trim()
      : (card.color || t.color || '#facc15');
    const ctx = {
      title: room ? room + ' ' + name : name,
      room,
      icon,
      color,
      label: card.label || t.label || '设备',
      state: devState,
      main,
      sub: isOn ? '亮度 ' + bright + '%' : 'off',
      s1: devState,
      s2: '',
      status: devState && devState !== 'unavailable' ? '已连接' : '离线',
      brightnessPercent: String(bright),
      brightness: String(rawBright || 0),
      gangCount: String(ents.filter((e) => e.domain === 'switch').length),
      gangOnCount: String(ents.filter((e) => e.domain === 'switch' && e.state === 'on').length),
      'primary.entityId': primary ? primary.id : '',
      'primary.switchable': primary && ['light', 'switch', 'fan', 'climate'].includes(primary.domain) ? 'true' : 'false',
      _online: true,
      _real: true,
      _entities: ents,
    };
    for (const [k, v] of Object.entries(attrs)) {
      ctx['attr.' + k] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    ents.forEach((e, i) => {
      if (i >= 16) return;
      ctx['entity.' + i + '.state'] = e.state;
      ctx['entity.' + i + '.id'] = e.id;
      ctx['entity.' + i + '.name'] = e.name;
    });
    return ctx;
  }

  function previewContext() {
    if (state.pvDeviceId) {
      const dev = (state.pvDeviceResults || []).find((r) => r.id === state.pvDeviceId);
      if (dev) return pvRealContext(dev);
    }
    const t = reCurType() || {};
    const card = t.card || {};
    const onEl = $('re-pv-on');
    const brightEl = $('re-pv-bright');
    const onlineEl = $('re-pv-online');
    const isOn = !onEl || onEl.checked;
    const isOnline = !onlineEl || onlineEl.checked;
    const bright = brightEl ? Number(brightEl.value) : 10;
    // 注意：不要叫 state，否则会遮蔽全局 admin state（本函数开头要用）。
    const devState = isOn ? 'on' : 'off';
    const iconEl = $('re-card-icon');
    // 输入框存在时以它为准（清空就显示空，和 App 的 {icon} 求值一致）。
    const icon = iconEl
      ? String(iconEl.value || '').trim()
      : (card.icon || t.icon || '☀');
    const colorEl = $('re-type-color');
    // 主题色输入框优先；清空则回退到已保存值。
    const color = colorEl && String(colorEl.value || '').trim()
      ? String(colorEl.value).trim()
      : (card.color || t.color || '#facc15');
    const isKettle = t.key === 'kettle';
    return {
      title: isKettle ? '客厅 米家智能电热水瓶 5L' : '客厅 大灯',
      room: '客厅',
      icon,
      color,
      label: card.label || t.label || (isKettle ? '当前温度' : '灯光'),
      state: devState,
      main: isKettle ? '55°C' : (isOn ? '已开启' : '已关闭'),
      sub: isKettle
        ? ((isOn ? '烧水中…' : '待机中…') + ' · 自来水')
        : (isOn ? '亮度 ' + bright + '%' : 'off'),
      s1: devState, s2: '', status: isOnline ? '已连接' : '离线',
      brightnessPercent: String(bright),
      brightness: String(Math.round(bright * 255 / 100)),
      gangCount: '5', gangOnCount: isOn ? '1' : '0',
      'primary.entityId': 'light.living',
      'primary.switchable': 'true',
      'attr.percentage': String(bright),
      // 按 entity_id 后缀取值的示例数据（热水瓶卡片预览用）
      's:_status_p_2_1': isKettle ? (isOn ? '烧水中…' : '待机中…') : '保温中…',
      's:_mode_p_2_3': '自来水',
      's:_target_temperature_p_2_5': '100',
      'id:_auto_keep_warm_p_2_7': 'switch.kettle_auto_keep_warm_p_2_7',
      'id:_cancel_cooking_a_2_2': 'button.kettle_cancel_cooking_a_2_2',
      _online: isOnline,
    };
  }
  // 规则键的操作符前缀（>= <= != == > < =）。键带操作符时按阈值有序匹配。
  function pvRuleOp(key) {
    for (const op of ['>=', '<=', '!=', '==', '>', '<', '=']) {
      if (key.startsWith(op)) return op;
    }
    return null;
  }
  // 对齐 Flutter CardEvalContext.parseValueMap / applyRules：
  // 逗号/中文逗号/分号/换行分隔，键可带阈值操作符，default 兜底。
  function pvParseRules(raw) {
    if (!raw || !String(raw).trim()) return null;
    const out = {};
    for (const part of String(raw).split(/[,，;；\n]+/)) {
      const seg = part.trim();
      if (!seg) continue;
      const op = pvRuleOp(seg);
      const eq = seg.indexOf('=', op ? op.length : 0);
      if (eq <= (op ? op.length : 0)) continue;
      const key = seg.slice(0, eq).trim();
      let val = seg.slice(eq + 1).trim();
      if (val.length >= 2 && ((val[0] === "'" && val[val.length - 1] === "'")
        || (val[0] === '"' && val[val.length - 1] === '"'))) {
        val = val.slice(1, -1);
      }
      if (key) out[key] = val;
    }
    return Object.keys(out).length ? out : null;
  }
  // 对齐 Flutter applyRulesOrNull：精确匹配优先，再按出现顺序取首个成立阈值，default 兜底。
  function pvApplyRules(raw, rules) {
    if (!rules) return raw;
    const v = String(raw);
    if (Object.prototype.hasOwnProperty.call(rules, v)) return rules[v];
    if (Object.prototype.hasOwnProperty.call(rules, v.toLowerCase())) return rules[v.toLowerCase()];
    const n = Number(v);
    const numeric = v.trim() !== '' && Number.isFinite(n);
    let fallback;
    for (const key of Object.keys(rules)) {
      const low = key.toLowerCase();
      if (low === 'default' || low === 'else') { if (fallback === undefined) fallback = rules[key]; continue; }
      const op = pvRuleOp(key);
      if (!op) continue;
      const t = Number(key.slice(op.length).trim());
      if (!Number.isFinite(t) || !numeric) continue;
      let hit = false;
      switch (op) {
        case '>=': hit = n >= t; break;
        case '<=': hit = n <= t; break;
        case '>': hit = n > t; break;
        case '<': hit = n < t; break;
        case '!=': hit = n !== t; break;
        default: hit = n === t;
      }
      if (hit) return rules[key];
    }
    return fallback !== undefined ? fallback : null;
  }
  function pvValueMap(node) {
    return node && node.map ? pvParseRules(node.map) : null;
  }
  // 对齐 Flutter CardEvalContext.parseReplaceMap：子串替换表，
  // 引号包裹的一段内分隔符不切；等号 = / ＝；新串留空即删除子串。
  function pvReplaceMap(node) {
    if (!node || !node.replace) return null;
    const out = {};
    const segs = [];
    let cur = '', quote = null;
    for (const ch of String(node.replace)) {
      if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
      if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
      if (/[,，;；\n]/.test(ch)) { segs.push(cur); cur = ''; continue; }
      cur += ch;
    }
    segs.push(cur);
    const unquote = (s) => s.length >= 2 && ((s[0] === "'" && s[s.length - 1] === "'")
      || (s[0] === '"' && s[s.length - 1] === '"')) ? s.slice(1, -1) : s;
    for (const part of segs) {
      const seg = part.trim();
      if (!seg) continue;
      const eq = seg.search(/[=＝]/);
      if (eq <= 0) continue;
      const key = unquote(seg.slice(0, eq).trim());
      if (key) out[key] = unquote(seg.slice(eq + 1).trim());
    }
    return Object.keys(out).length ? out : null;
  }
  // 对齐 Flutter _resolveEntityToken：{s:后缀}/{a:后缀.属性}/{id:后缀}
  // 按 entity_id 子串匹配组内第一个实体（真实设备预览时才有 _entities）。
  function pvEntityToken(key, ctx) {
    const list = ctx._entities;
    if (!Array.isArray(list)) return null;
    const colon = key.indexOf(':');
    if (colon <= 0) return null;
    const kind = key.slice(0, colon).toLowerCase();
    const rest = key.slice(colon + 1).trim();
    if (!rest || !['s', 'a', 'id'].includes(kind)) return null;
    let pattern = rest;
    let attr = '';
    // 与 Flutter 对齐：s: 也支持点号读属性（{s:后缀.brightness} 等价 a:）。
    if (kind === 'a' || kind === 's') {
      const dot = rest.lastIndexOf('.');
      if (dot > 0) { pattern = rest.slice(0, dot); attr = rest.slice(dot + 1); }
      else if (kind === 'a') return null;
    }
    const low = pattern.toLowerCase();
    // 与 Flutter 对齐：优先 entity_id 结尾精确匹配，再做子串匹配，
    // 避免短后缀互为前缀时误命中（如 _status_p_2_2 命中 _status_p_2_29 的 off）。
    const exact = list.filter((e) => String(e.id || '').toLowerCase().endsWith(low));
    const candidates = exact.length ? exact
      : list.filter((e) => String(e.id || '').toLowerCase().includes(low));
    for (const e of candidates) {
      const id = String(e.id || '');
      if (kind === 'id') return id;
      if (kind === 's' && !attr) return String(e.state == null ? '' : e.state);
      const v = e.attrs && e.attrs[attr];
      return v == null ? '' : (Array.isArray(v) ? v.join(', ') : String(v));
    }
    return null;
  }
  // 与 Flutter _applyInlineRules 对齐：占位符内 |pct（0-255→百分比）、|on=文案,off=文案。
  // DateFormat 简写名 → pattern（与 Flutter DateFormat.yMd/Hms 等构造函数一致）。
  const PV_DATE_NAMED = {
    y: 'yyyy', M: 'M', d: 'd', E: 'EEE', EEEE: 'EEEE',
    yM: 'y/M', yMd: 'y/M/d', yMEd: 'y/M/d EEE',
    yMMM: 'y MMM', yMMMd: 'y MMM d', yMMMEd: 'y MMM d EEE', yMMMM: 'y MMMM',
    Hm: 'HH:mm', Hms: 'HH:mm:ss', jm: 'hh:mm a', jms: 'hh:mm:ss a',
  };
  // 把 ISO 时间串按 DateFormat pattern 格式化（后台预览近似实现）。
  function pvDateFormat(raw, spec) {
    const dt = new Date(String(raw).trim());
    if (Number.isNaN(dt.getTime())) return raw;
    let locale = 'zh';
    let pattern = 'yMd';
    const trimmed = String(spec || '').trim();
    if (trimmed) {
      const lm = /^([a-z]{2,3}(?:_[A-Za-z]{2,4})?):(.+)$/.exec(trimmed);
      if (lm) { locale = lm[1]; pattern = lm[2].trim(); }
      else pattern = trimmed;
    }
    const zh = /^zh/i.test(locale);
    if (/^en/i.test(locale)) {
      // en_US 下 Flutter 的 named 构造函数用美式顺序（M/d/y），zh 用 y/M/d。
      const enNamed = {
        yM: 'M/y', yMd: 'M/d/y', yMEd: 'E, M/d/y',
        yMMM: 'MMM y', yMMMd: 'MMM d, y', yMMMEd: 'E, MMM d, y', yMMMM: 'MMMM y',
      };
      if (Object.prototype.hasOwnProperty.call(enNamed, pattern)) pattern = enNamed[pattern];
    } else if (Object.prototype.hasOwnProperty.call(PV_DATE_NAMED, pattern)) {
      pattern = PV_DATE_NAMED[pattern];
    }
    const Y = dt.getFullYear(), M = dt.getMonth() + 1, D = dt.getDate();
    const H = dt.getHours(), h = H % 12 || 12, Mi = dt.getMinutes(), S = dt.getSeconds();
    const pad = (n) => String(n).padStart(2, '0');
    const months = zh
      ? ['1月','2月','3月','4月','5月','6月','7月','8月','9月','10月','11月','12月']
      : ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const monthsFull = zh
      ? ['一月','二月','三月','四月','五月','六月','七月','八月','九月','十月','十一月','十二月']
      : ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const weeks = zh ? ['周日','周一','周二','周三','周四','周五','周六']
      : ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    const weeksFull = zh ? ['星期日','星期一','星期二','星期三','星期四','星期五','星期六']
      : ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    // 长 token 优先，避免 yyyy 被 y 先替换。
    const tokens = [
      ['yyyy', String(Y).padStart(4, '0')], ['yy', String(Y % 100).padStart(2, '0')],
      ['MMMM', monthsFull[M - 1]], ['MMM', months[M - 1]],
      ['MM', pad(M)], ['dd', pad(D)], ['EEEE', weeksFull[dt.getDay()]], ['EEE', weeks[dt.getDay()]],
      ['HH', pad(H)], ['hh', pad(h)], ['mm', pad(Mi)], ['ss', pad(S)],
      ['a', zh ? (H < 12 ? '上午' : '下午') : (H < 12 ? 'AM' : 'PM')],
      ['y', String(Y)], ['M', String(M)], ['d', String(D)],
      ['H', String(H)], ['h', String(h)], ['m', String(Mi)], ['s', String(S)],
    ];
    let out = pattern;
    // 用占位符保护已替换的长 token，防止后续单字母 token 二次替换。
    const holders = [];
    for (const [tk, val] of tokens) {
      const mark = '\u0001' + holders.length + '\u0001';
      out = out.split(tk).join(mark);
      holders.push(val);
    }
    out = out.replace(/\u0001(\d+)\u0001/g, (m, i) => holders[Number(i)]);
    return out;
  }
  // ISO 时间 → 相对时间，对齐 Flutter 的 |ago 规则。
  function pvAgo(raw) {
    const t = Date.parse(String(raw).trim());
    if (Number.isNaN(t)) return raw;
    const diff = Date.now() - t;
    if (diff <= 0 || diff < 60000) return '刚刚';
    const min = Math.floor(diff / 60000);
    if (min < 60) return min + '分钟前';
    const h = Math.floor(min / 60);
    if (h < 24) return h + '小时前';
    const d = Math.floor(h / 24);
    if (d < 30) return d + '天前';
    const dt = new Date(t);
    const pad = (n) => String(n).padStart(2, '0');
    return dt.getFullYear() + '-' + pad(dt.getMonth() + 1) + '-' + pad(dt.getDate());
  }
  function pvInlineRules(v, rules, ctx) {
    let out = String(v);
    const original = out;
    let matched = false;
    let deferredDefault;
    for (const seg of String(rules).split(/[,，]/)) {
      const s = seg.trim();
      if (!s) continue;
      if (s.toLowerCase() === 'pct') {
        const n = Number(out);
        if (!Number.isNaN(n)) out = String(n > 255 ? Math.round(n) : Math.round(n / 255 * 100));
        continue;
      }
      const low = s.toLowerCase();
      if (low === 'date' || low.startsWith('date:') || low.startsWith('date=')) {
        out = pvDateFormat(out, s.length > 5 ? s.slice(5).trim() : '');
        continue;
      }
      if (low === 'maxwith' || low.startsWith('maxwith=')) {
        const eqAt = s.indexOf('=');
        const key = eqAt > 0 ? s.slice(eqAt + 1).trim() : '';
        if (key && ctx) {
          const other = pvResolve('{' + key + '}', ctx, {}, null);
          const a = Date.parse(out.trim());
          const b = Date.parse(String(other).trim());
          if (!Number.isNaN(a) && !Number.isNaN(b)) out = a >= b ? out : String(other);
          else if (Number.isNaN(a) && !Number.isNaN(b)) out = String(other);
        }
        continue;
      }
      if (low === 'ago') {
        out = pvAgo(out);
        continue;
      }
      // when=<key>:<比较值>=<文案>：另一个占位符满足比较时覆盖本占位符输出。
      // 期望值可带 >= <= > < !=（如 when=s:battery:<=20=#xxx），数值按数值比较。
      if (low.startsWith('when=')) {
        const spec = s.slice(5).trim();
        const eqAt = spec.lastIndexOf('=');
        const colonAt = spec.lastIndexOf(':', eqAt > 0 ? eqAt : spec.length);
        if (eqAt > 0 && colonAt > 0 && colonAt < eqAt) {
          const otherKey = spec.slice(0, colonAt).trim();
          let expected = spec.slice(colonAt + 1, eqAt).trim();
          let op = '=';
          for (const c of ['>=', '<=', '!=', '>', '<']) {
            if (expected.startsWith(c)) { op = c; expected = expected.slice(c.length).trim(); break; }
          }
          let replacement = spec.slice(eqAt + 1).trim();
          if (replacement.length >= 2 && ((replacement[0] === "'" && replacement.endsWith("'"))
            || (replacement[0] === '"' && replacement.endsWith('"')))) replacement = replacement.slice(1, -1);
          if (ctx) {
            const other = pvResolve('{' + otherKey + '}', ctx, null, null);
            let hit;
            if (op === '=') {
              hit = other === expected || String(other).toLowerCase() === expected.toLowerCase();
            } else {
              const a = Number(other), b = Number(expected);
              hit = (other !== '' && expected !== '' && Number.isFinite(a) && Number.isFinite(b))
                ? ({ '>=': a >= b, '<=': a <= b, '>': a > b, '<': a < b, '!=': a !== b })[op]
                : false;
            }
            if (hit) out = replacement;
          }
        }
        continue;
      }
      const one = pvParseRules(s);
      if (!one) continue;
      const key = Object.keys(one)[0];
      const lowKey = key.toLowerCase();
      if (lowKey === 'default' || lowKey === 'else') {
        if (deferredDefault === undefined) deferredDefault = one[key];
        continue;
      }
      const mapped = pvApplyRules(out, one);
      if (mapped !== null) { out = mapped; matched = true; }
    }
    if (!matched && deferredDefault !== undefined && out === original) out = deferredDefault;
    return out;
  }
  function pvResolve(raw, ctx, node, overrideMap) {
    // overrideMap（colorMap/labelMap/iconMap）优先于通用 map，与 Flutter 一致。
    const map = overrideMap || pvValueMap(node);
    const replace = pvReplaceMap(node);
    // 与 Flutter 一致：先子串替换 replace、再整值 map，作用在
    // 「每个占位符求值出来的值」上，条件判断不走这里。
    return String(raw == null ? '' : raw).replace(/\{([^}]+)\}/g, (m, k) => {
      const full = String(k).trim();
      // 拆占位符内联规则：{s:后缀|on=已开机,off=待机中}、{a:后缀.brightness|pct}
      const bar = full.indexOf('|');
      const key = (bar > 0 ? full.slice(0, bar) : full).trim();
      const rules = bar > 0 ? full.slice(bar + 1).trim() : '';
      let v;
      if (Object.prototype.hasOwnProperty.call(ctx, key)) v = String(ctx[key]);
      else if (Object.prototype.hasOwnProperty.call(ctx, key.toLowerCase())) v = String(ctx[key.toLowerCase()]);
      else {
        const entityVal = pvEntityToken(key, ctx);
        v = entityVal == null ? '' : entityVal;
      }
      if (rules) v = pvInlineRules(v, rules, ctx);
      if (replace) for (const [old, nu] of Object.entries(replace)) {
        if (old) v = v.split(old).join(nu);
      }
      if (map) {
        const mapped = pvApplyRules(v, map);
        v = mapped === null ? v : mapped;
      }
      return v;
    });
  }
  // 比较求值：支持 = != == > >= < <=，数值可解析时按数值比较（与 Flutter _evalCondition 对齐）。
  function pvCompare(expr, ctx) {
    for (const op of ['>=', '<=', '!=', '==', '>', '<', '=']) {
      const i = expr.indexOf(op);
      if (i <= 0) continue;
      const left = pvResolve(expr.slice(0, i).trim(), ctx, {}).trim();
      let right = expr.slice(i + op.length).trim();
      if (right.length >= 2 && ((right[0] === "'" && right[right.length - 1] === "'")
        || (right[0] === '"' && right[right.length - 1] === '"'))) right = right.slice(1, -1);
      const ln = Number(left), rn = Number(right);
      const numeric = left !== '' && right !== '' && Number.isFinite(ln) && Number.isFinite(rn);
      if (numeric) {
        switch (op) {
          case '>=': return ln >= rn;
          case '<=': return ln <= rn;
          case '>': return ln > rn;
          case '<': return ln < rn;
          case '!=': return ln !== rn;
          default: return ln === rn;
        }
      }
      switch (op) {
        case '!=': return left !== right;
        case '>=': return left >= right;
        case '<=': return left <= right;
        case '>': return left > right;
        case '<': return left < right;
        default: return left === right;
      }
    }
    const raw = pvResolve(expr, ctx, {}).trim();
    return raw !== '' && raw !== '0' && raw !== 'false';
  }
  // 真实设备预览时按 visibleWhen 显隐节点；示例数据模式保持原行为（不隐藏任何节点）。
  function pvVisible(node, ctx) {
    if (!ctx._real || !node.visibleWhen) return true;
    return pvCompare(String(node.visibleWhen).trim(), ctx);
  }
  // 与 Flutter enabledWhen 对齐：不满足时按钮仍显示但禁用（预览里降透明度示意）。
  function pvEnabled(node, ctx) {
    if (!ctx._real || !node.enabledWhen) return true;
    return pvCompare(String(node.enabledWhen).trim(), ctx);
  }
  // 条件属性映射：colorMap/labelMap/iconMap 写法同 map，作用于各自属性的占位符求值。
  function pvAttrMap(node, field) {
    return node && node[field] ? pvParseRules(node[field]) : null;
  }
  function pvColor(raw, ctx, node, fallback) {
    const v = pvResolve(raw, ctx, node, pvAttrMap(node, 'colorMap')).trim();
    if (!v) return fallback || '';
    // 支持 #RRGGBB / 8 位 #RRGGBBAA（如 {color}26 → 透明度）
    if (/^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return v;
    return fallback || v;
  }
  // 与 Flutter _nodeColor 对齐：color 留空但配了 colorMap 时取 value 作为映射源。
  function pvNodeColor(node, ctx, fallback) {
    const raw = (node.color != null && String(node.color) !== '') ? node.color
      : (node.colorMap ? node.value : null);
    return pvColor(raw, ctx, node, fallback);
  }
  // 与 Flutter 对齐：unavailableColor 只管不可用态，未配就回退主题禁用灰，
  // 绝不拿节点 color 当禁用色（color 只管可用态，职责严格分离）。
  // 支持占位符/colorMap/8 位透明色。
  function pvUnavailableColor(node, ctx, fallback) {
    if (node.unavailableColor != null && String(node.unavailableColor) !== '') {
      return pvColor(node.unavailableColor, ctx, node, fallback || '#6b7d8e');
    }
    return fallback || '#6b7d8e';
  }
  // 与 Flutter 对齐：设备在线但 enabledWhen 不满足时用 disableColor；
  // 未配回退节点 color 本身（可用态色），绝不拿系统灰顶替。
  function pvDisableColor(node, ctx, fallback) {
    if (node.disableColor != null && String(node.disableColor) !== '') {
      return pvColor(node.disableColor, ctx, node, fallback || ctx.color);
    }
    return fallback || pvNodeColor(node, ctx, ctx.color);
  }
  function pvFlexDir(node) {
    const t = node.type;
    if (t === 'row') return 'row';
    if (t === 'wrap') return 'row;flex-wrap:wrap';
    return 'column';
  }
  function pvMainAlign(node) {
    return ({
      center: 'center', end: 'flex-end', start: 'flex-start',
      spaceBetween: 'space-between', spaceAround: 'space-around', spaceEvenly: 'space-evenly',
    })[node.mainAlign] || 'flex-start';
  }
  function pvCrossAlign(node) {
    return ({ center: 'center', end: 'flex-end', start: 'flex-start', stretch: 'stretch' })[node.crossAlign]
      || (node.type === 'column' ? 'stretch' : 'center');
  }
  // stack 九宫格对齐 → CSS translate 定位（容器左上角为原点）。
  function pvStackAlignCss(a) {
    const m = {
      topLeft: '0;transform:none', topCenter: '0;left:50%;transform:translateX(-50%)',
      topRight: '0;left:auto;right:0;transform:none',
      centerLeft: 'top:50%;transform:translateY(-50%)', center: 'top:50%;left:50%;transform:translate(-50%,-50%)',
      centerRight: 'top:50%;left:auto;right:0;transform:translateY(-50%)',
      bottomLeft: 'top:auto;bottom:0;transform:none',
      bottomCenter: 'top:auto;bottom:0;left:50%;transform:translateX(-50%)',
      bottomRight: 'top:auto;bottom:0;left:auto;right:0;transform:none',
    };
    const v = m[a] || m.center;
    return v.startsWith('0;') ? `top:${v}` : v;
  }
  function renderPreviewNode(node, ctx) {
    const inner = renderPreviewNodeInner(node, ctx);
    if (!inner || !node || typeof node !== 'object' || Array.isArray(node)) return inner;
    if (!['row', 'column', 'wrap', 'stack', 'text'].includes(node.type)) return inner;
    let spec = node.bg;
    if (node.bgMap) {
      const src = (node.bg && String(node.bg).trim()) ? node.bg : (node.value || '');
      const mapped = pvApplyRules(pvResolve(src, ctx, node), pvParseRules(node.bgMap));
      spec = mapped === null ? null : mapped;
    }
    const bg = pvCardBg(spec);
    if (!bg) return inner;
    const radius = node.bgRadius != null ? Number(node.bgRadius) : 12;
    return `<div style="background:${bg};border-radius:${radius}px">${inner}</div>`;
  }
  function renderPreviewNodeInner(node, ctx) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return '';
    if (!pvVisible(node, ctx)) return '';
    const type = node.type;
    const online = ctx._online;
    try {
      if (type === 'row' || type === 'column' || type === 'wrap') {
        const kids = (node.children || []).map((c) => renderPreviewNode(c, ctx)).join('');
        const gap = node.gap != null ? Number(node.gap) : 0;
        const pad = Array.isArray(node.padding)
          ? `padding:${Number(node.padding[0]) || 0}px ${Number(node.padding[1] != null ? node.padding[1] : node.padding[0]) || 0}px;`
          : '';
        const flexCss = node.expand ? 'flex:1;min-width:0;' : '';
        // fill 的 column 占满卡片高度，space-between 才能留出中间空白（对齐 App）。
        const fillCss = (node.type === 'column' && node.fill) ? 'min-height:118px;' : '';
        return `<div style="display:flex;flex-direction:${pvFlexDir(node)};gap:${gap}px;`
          + `justify-content:${pvMainAlign(node)};align-items:${pvCrossAlign(node)};${pad}${flexCss}${fillCss}">${kids}</div>`;
      }
      if (type === 'spacer') {
        const flex = node.flex != null ? Math.max(1, Math.min(20, Number(node.flex) || 1)) : 1;
        return `<div style="flex:${flex} 1 0;min-width:1px;min-height:1px"></div>`;
      }
      if (type === 'sizedBox') {
        const w = node.width != null ? Number(node.width) : 0;
        const h = node.height != null ? Number(node.height) : 0;
        const css = (w ? `width:${w}px;` : '') + (h ? `height:${h}px;` : '');
        return `<div style="${css}flex:none"></div>`;
      }
      if (type === 'stack') {
        // 叠放容器：子节点绝对定位/对齐覆盖，预览用 relative + absolute 近似。
        const kids = (node.children || []).map((c) => {
          const p = c.position || {};
          const edges = ['left', 'top', 'right', 'bottom']
            .filter((e) => p[e] != null)
            .map((e) => `${e}:${Number(p[e])}px`).join(';');
          const posCss = edges
            ? `position:absolute;${edges};`
            : `position:absolute;${pvStackAlignCss(c.stackAlign || node.stackAlign)};`;
          const sizeCss = (p.width != null ? `width:${Number(p.width)}px;` : '')
            + (p.height != null ? `height:${Number(p.height)}px;` : '');
          return `<div style="${posCss}${sizeCss}">${renderPreviewNode(c, ctx)}</div>`;
        }).join('');
        const fillCss = node.fill ? 'min-height:118px;width:100%;' : 'min-height:60px;width:100%;';
        return `<div style="position:relative;${fillCss}">${kids}</div>`;
      }
      if (type === 'text') {
        const txt = pvResolve(node.value, ctx, node);
        const size = node.size != null ? Number(node.size) : 14;
        const weight = node.weight != null ? Number(node.weight) : 400;
        const color = online ? pvNodeColor(node, ctx, '#e7eef6')
          : pvUnavailableColor(node, ctx, '#6b7d8e');
        const align = node.align || 'left';
        const autoLines = 1 + (String(txt).match(/\n/g) || []).length;
        const lines = node.maxLines != null ? Number(node.maxLines) : Math.min(6, autoLines);
        const multiline = String(txt).indexOf('\n') >= 0;
        if (node.marquee === true && lines === 1 && txt) {
          // 预览用 CSS 动画近似 App 行为：loop 两份文字无缝循环，pingpong 两端停顿往返。
          const ping = node.marqueeMode === 'pingpong';
          const reverse = node.marqueeDirection === 'right' ? 'reverse' : 'normal';
          const speed = Number(node.marqueeSpeed) > 0 ? Number(node.marqueeSpeed) : 40;
          const dur = Math.max(3, Math.round((txt.length * size) / speed));
          const anim = ping
            ? `pvMarqueePing ${dur * 2}s ease-in-out ${reverse} infinite`
            : `pvMarqueeLoop ${dur}s linear ${reverse} infinite`;
          const item = `<span style="padding-right:32px">${esc(txt)}</span>`;
          return `<div style="font-size:${size}px;font-weight:${weight};color:${color};`
            + `text-align:${align};overflow:hidden;max-width:100%;line-height:1.4">`
            + `<div class="pv-marquee-track" style="animation:${anim}">${item}${item}</div></div>`;
        }
        return `<div style="font-size:${size}px;font-weight:${weight};color:${color};`
          + `text-align:${align};white-space:${multiline ? 'pre-line' : 'nowrap'};overflow:hidden;`
          + `${multiline ? '' : 'text-overflow:ellipsis;'}max-width:100%;line-height:1.4">${esc(txt)}</div>`;
      }
      if (type === 'icon') {
        const rawIcon = pvResolve(node.value, ctx, node, pvAttrMap(node, 'iconMap'));
        const size = node.size != null ? Number(node.size) : 26;
        // 上传后的图片是相对路径（同源代理）或绝对 URL，预览直接显示图片。
        if (/^(https?:\/\/|\/api\/files\/)/i.test(rawIcon)) {
          return `<img src="${esc(rawIcon)}" width="${size}" height="${size}" `
            + `style="object-fit:contain;display:block" alt="icon">`;
        }
        const val = PV_ICON_GLYPHS[String(rawIcon).toLowerCase()] || rawIcon;
        const box = node.box || {};
        const boxSize = box.size != null ? Number(box.size) : 0;
        const radius = box.radius != null ? Number(box.radius) : 12;
        const bg = box.bg ? pvColor(box.bg, ctx, node, '') : '';
        // 职责严格分离：在线用 box.color/node.color（colorMap 留空取 value）；
        // 不可用时只用 unavailableColor，未配就回退禁用灰，绝不拿 color 当禁用色。
        const onlineFg = box.color ? pvColor(box.color, ctx, node, ctx.color)
          : ((node.color != null && String(node.color) !== '') || !node.colorMap
            ? ctx.color : pvNodeColor(node, ctx, ctx.color));
        const fg = !online ? pvUnavailableColor(node, ctx, '#6b7d8e') : onlineFg;
        const inner = `<span style="font-size:${size}px;line-height:1;color:${fg}">${esc(val)}</span>`;
        if (boxSize) {
          return `<div style="width:${boxSize}px;height:${boxSize}px;flex:none;display:flex;`
            + `align-items:center;justify-content:center;border-radius:${radius}px;`
            + `background:${bg || 'transparent'}">${inner}</div>`;
        }
        return inner;
      }
      if (type === 'button' || type === 'chip') {
        const round = node.round === true;
        const label = pvResolve(node.label || node.subLabel || node.value || '', ctx, node, pvAttrMap(node, 'labelMap'));
        const sz = node.size != null ? Number(node.size) : 0;
        const enabled = pvEnabled(node, ctx);
        // 禁用态颜色：在线但 enabledWhen 不满足时用 disableColor（未配回退 color）；离线用 unavailableColor。
        const color = enabled
          ? pvNodeColor(node, ctx, ctx.color)
          : (online ? pvDisableColor(node, ctx, ctx.color) : pvUnavailableColor(node, ctx, '#6b7d8e'));
        const dis = enabled ? '' : 'opacity:.55;cursor:not-allowed;';
        if (round) {
          const d = sz || 52;
          return `<div style="width:${d}px;height:${d}px;flex:none;border-radius:50%;${dis}`
            + `border:2px solid ${color};color:${color};display:flex;align-items:center;`
            + `justify-content:center;font-size:${Math.round(d * 0.46)}px;background:rgba(0,0,0,.15)">⏻</div>`;
        }
        const fsz = sz || 13;
        const h = node.height != null ? Number(node.height) : 0;
        const fl = node.expand ? 'flex:1;min-width:0;' : '';
        return `<span style="display:inline-flex;align-items:center;justify-content:center;gap:4px;${dis}${fl}`
          + `min-height:${h || 30}px;padding:4px 10px;box-sizing:border-box;`
          + `border:1px solid ${color};border-radius:10px;color:${color};font-size:${fsz}px;`
          + `font-weight:700">${esc(label)}</span>`;
      }
      if (type === 'progress') {
        const val = Number(pvResolve(node.value, ctx, node)) || 0;
        const max = Number(pvResolve(node.max, ctx, node)) || 100;
        const pct = max > 0 ? Math.max(0, Math.min(100, val / max * 100)) : 0;
        const h = node.height != null ? Number(node.height) : 6;
        const interactive = node.interactive === true;
        const color = online ? pvNodeColor(node, ctx, ctx.color) : '#6b7d8e';
        const thumbH = h + 14;
        // 槽色/拇指色可被后台覆盖：trackColor 管底轨、thumbColor 管拖动白条；
        // 未配时保持原有在线/离线默认配色。
        const configuredTrack = pvColor(node.trackColor, ctx, node, null);
        const configuredThumb = pvColor(node.thumbColor, ctx, node, null);
        const trackBg = configuredTrack || (online ? 'rgba(148,163,184,.28)' : 'rgba(148,163,184,.14)');
        const thumbBg = configuredThumb || (online ? '#fff' : '#93a4b5');
        const fill = `<div style="position:absolute;left:0;top:0;height:100%;width:${pct}%;`
          + `border-radius:${h / 2}px;background:${color}"></div>`;
        const thumb = `<div style="position:absolute;left:calc(${pct}% - 6px);top:${-(thumbH - h) / 2}px;`
          + `width:12px;height:${thumbH}px;border-radius:6px;background:${thumbBg};`
          + `border:1.5px solid ${online ? '#cfcfcf' : '#6b7d8e'};box-shadow:0 2px 6px rgba(0,0,0,.35)"></div>`;
        return `<div style="position:relative;width:100%;height:${h}px;`
          + `background:${trackBg};`
          + `border-radius:${h / 2}px;margin:7px 0">${fill}${thumb}</div>`;
      }
      if (type === 'divider') {
        return `<hr style="border:0;border-top:1px solid var(--line);width:100%;margin:4px 0">`;
      }
      if (type === 'sparkline') {
        return `<div style="height:${node.height || 40}px;display:flex;align-items:center;`
          + `justify-content:center;color:var(--muted);border:1px dashed var(--line);border-radius:8px;`
          + `font-size:12px">📈 ${esc(node.metric || 'power')}</div>`;
      }
      if (type === 'repeat') {
        const tpl = node.template || {};
        const n = Math.max(1, Math.min(4, node.columns || 2));
        const isApps = node.source === 'apps';
        // 预览只能用样例数据；App 端实际值来自 HA 实时状态（应用列表 sensor）。
        let sample = isApps
          ? [{ name: '薯仔看电视', pkg: 'screen.potatokid.tools' },
             { name: '云视听小电视', pkg: 'com.xiaodianshi.tv.yst' },
             { name: 'K歌助手', pkg: 'com.bajintech.assistant' },
             { name: '游戏中心', pkg: 'com.jmgo.os.gamecenter' },
             { name: '文件管理', pkg: 'com.jmgo.browser' }]
          : ['客厅 大灯', '卧室 灯', '餐厅 灯', '阳台 灯'].slice(0, n).map((nm) => ({ name: nm }));
        // 过滤规则与 App 端 filterApps 对齐：逗号分隔，精确匹配 name/pkg。
        const parseList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
        if (isApps) {
          const inc = parseList(node.include), exc = parseList(node.exclude);
          if (inc.length || exc.length) {
            sample = sample.filter((e) => !exc.includes(e.name) && !exc.includes(e.pkg)
              && (!inc.length || inc.includes(e.name) || inc.includes(e.pkg)));
          }
        }
        const wrapStyle = node.autoWidth
          ? 'display:flex;flex-wrap:wrap;gap:8px'
          : `display:grid;grid-template-columns:repeat(${n},1fr);gap:8px`;
        return `<div style="${wrapStyle}">`
          + sample.map((entry, idx) => {
              const item = Object.assign({}, ctx, {
                'item.name': entry.name, 'item.index': String(idx),
              });
              if (isApps) {
                item['item.pkg'] = entry.pkg;
                item['app.name'] = entry.name;
                item['app.pkg'] = entry.pkg;
                item['app.index'] = String(idx);
              } else {
                item['item.state'] = ctx.state;
                item['gang.name'] = entry.name;
                item['gang.isOn'] = ctx.state;
              }
              return renderPreviewNode(tpl, item);
            }).join('') + `</div>`;
      }
    } catch (e) {
      return `<span style="color:var(--danger);font-size:12px">节点渲染失败: ${esc(e.message)}</span>`;
    }
    return '';
  }
  /** 预览卡片背景：支持 #RRGGBB / #RRGGBBAA / {color}；空串沿用画布默认色。 */
  function pvCardBg(spec) {
    if (!spec || !String(spec).trim()) return '';
    const v = String(spec).trim().replace(/\{color\}/g, '#4dd4ac');
    const m = v.match(/^#?([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/);
    if (m) {
      const r = parseInt(m[1].slice(0, 2), 16);
      const g = parseInt(m[1].slice(2, 4), 16);
      const b = parseInt(m[1].slice(4, 6), 16);
      const a = m[2] ? parseInt(m[2], 16) / 255 : 1;
      return `rgba(${r}, ${g}, ${b}, ${a})`;
    }
    return v; // 其它 CSS 颜色名直接交给浏览器解析
  }
  function refreshCardPreview() {
    const stage = $('re-layout-preview');
    if (!stage) return;
    const el = $('re-layout');
    const brightEl = $('re-pv-bright');
    const brightV = $('re-pv-bright-v');
    if (brightEl && brightV) brightV.textContent = brightEl.value + '%';
    if (!el || !el.value.trim()) { stage.innerHTML = '<div class="empty">当前使用默认布局（留空）。可点「载入默认布局」查看默认值，或直接编辑 JSON。</div>'; return; }
    let tree;
    try { tree = JSON.parse(el.value); }
    catch (e) { stage.innerHTML = `<div style="color:var(--danger);font-size:12px">JSON 格式错误：${esc(e.message)}</div>`; return; }
    const errs = validateLayoutTree(tree);
    if (errs.length) { stage.innerHTML = `<div style="color:var(--danger);font-size:12px">布局校验未通过：${esc(errs.slice(0, 3).join('; '))}</div>`; return; }
    const ctx = previewContext();
    const t = reCurType() || {};
    const span = (t.card && t.card.span) || { col: 1, row: 1 };
    const wide = (span.col || 1) > 1;
    const onlineEl = $('re-pv-online');
    const online = !onlineEl || onlineEl.checked;
    const bgEl = $('re-card-bg'), dbgEl = $('re-card-disabled-bg');
    const spec = online
      ? ((bgEl && bgEl.value.trim()) || (t.card && t.card.bg) || '')
      : ((dbgEl && dbgEl.value.trim()) || (t.card && t.card.disabledBg) || '');
    const bg = pvCardBg(spec);
    stage.innerHTML = `<div class="card-preview-canvas${wide ? ' wide' : ''}"${bg ? ` style="background:${bg}"` : ''}>${renderPreviewNode(tree, ctx)}</div>`;
  }
  const layoutEl = $('re-layout');
  if (layoutEl) layoutEl.addEventListener('input', refreshCardPreview);
  ['re-pv-online', 're-pv-on', 're-pv-bright', 're-card-icon', 're-type-color', 're-card-bg', 're-card-disabled-bg'].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener('input', refreshCardPreview);
  });
  // 真实设备下拉：选中后隐藏 mock 控件，用真实实体 state/attributes 渲染预览。
  const pvDeviceSel = $('re-pv-device');
  if (pvDeviceSel) pvDeviceSel.addEventListener('change', () => {
    state.pvDeviceId = pvDeviceSel.value;
    const mock = $('re-pv-mock');
    if (mock) mock.style.display = state.pvDeviceId ? 'none' : '';
    refreshCardPreview();
  });
  const pvDeviceReload = $('re-pv-device-reload');
  if (pvDeviceReload) pvDeviceReload.addEventListener('click', () => loadPreviewDevices(true));
  // 切换类型时 renderReCard 末尾会调用 refreshCardPreview；载入默认/按钮操作也刷新
  if (fmtBtn) fmtBtn.addEventListener('click', () => setTimeout(refreshCardPreview, 0));
  if (defBtn) defBtn.addEventListener('click', () => setTimeout(refreshCardPreview, 0));

  // 卡片图标上传：local server 校验后转发 yuntu，返回相对路径写入 card.icon。
  const iconUploadBtn = $('re-card-icon-upload');
  const iconFileInput = $('re-card-icon-file');
  if (iconUploadBtn && iconFileInput) {
    iconUploadBtn.addEventListener('click', () => iconFileInput.click());
    iconFileInput.addEventListener('change', async () => {
      const file = iconFileInput.files && iconFileInput.files[0];
      if (!file) return;
      if (file.size > 2 * 1024 * 1024) {
        setLayoutStatus('图片不能超过 2MB', false);
        return;
      }
      const originalText = iconUploadBtn.textContent;
      iconUploadBtn.disabled = true;
      iconUploadBtn.textContent = '上传中…';
      try {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('读取图片失败'));
          reader.readAsDataURL(file);
        });
        const result = await api('/api/admin/device-type/icon', {
          method: 'POST',
          body: JSON.stringify({ data: dataUrl }),
        });
        const iconEl = $('re-card-icon');
        if (iconEl) {
          iconEl.value = result.url;
          iconEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        setLayoutStatus(`图标已上传：${result.url}`, true);
      } catch (e) {
        setLayoutStatus(`图标上传失败：${e.message}`, false);
      } finally {
        iconFileInput.value = '';
        iconUploadBtn.disabled = false;
        iconUploadBtn.textContent = originalText;
      }
    });
  }

  // ------------------------------------------------------------ ESP 设备分类（一页 = 一台被控设备）

  // 单色屏只有亮/灭两级，这里只切换「亮色」，与实物蓝/白/黄三种屏一致。
