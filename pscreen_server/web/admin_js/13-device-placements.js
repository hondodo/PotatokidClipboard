'use strict';

  // 「软硬件设备归属」页：只显示自有设备 TV端 / ESP32-S3 / ESP32-C6。
  // HA 设备（含小米盒子 tv_box）已移到「HA 设备」专页，这里不再重复展示；
  // 家庭/房间来自设备级 placement，可编辑，与 homes 可见白名单无关。
  // 没有筛选栏，三类设备直接按类型顺序全部列出。

  const DP_TYPE_LABELS = {
    tv_terminal: 'TV端',
    esp32_s3: 'ESP32-S3',
    esp32_c6: 'ESP32-C6',
  };
  const DP_TYPE_ORDER = ['tv_terminal', 'esp32_s3', 'esp32_c6'];

  let dpLoading = false;

  async function loadDevicePlacements(force = false) {
    if (dpLoading) return;
    dpLoading = true;
    const meta = $('dp-meta');
    if (meta) meta.textContent = '加载中…';
    try {
      const data = await api(`/api/admin/device-placements${force ? '?refresh=1' : ''}`);
      // 只保留自有设备，HA 设备由「HA 设备」专页负责
      state.devicePlacements = (data.devices || []).filter(
        (d) => Object.prototype.hasOwnProperty.call(DP_TYPE_LABELS, d.category));
      // HA 已有的家庭/房间，用于输入框候选提示（不限制自定义输入）
      state.devicePlacementHomes = data.homes || [];
      state.devicePlacementsTime = data.updatedAt;
      renderDevicePlacements();
    } catch (error) {
      if (meta) meta.textContent = '加载失败';
      const body = $('dp-body');
      if (body) body.innerHTML = `<tr><td colspan="8" class="empty">${esc(error.message)}</td></tr>`;
      toast(error.message, 'error');
    } finally {
      dpLoading = false;
    }
  }

  function dpFiltered() {
    // 无筛选栏：全部自有设备按类型顺序、再按名称排序
    const order = (c) => {
      const i = DP_TYPE_ORDER.indexOf(c);
      return i < 0 ? 99 : i;
    };
    return (state.devicePlacements || []).slice().sort((a, b) => {
      const d = order(a.category) - order(b.category);
      if (d !== 0) return d;
      return String(a.name || a.id || '').localeCompare(String(b.name || b.id || ''), 'zh-CN');
    });
  }

  function dpBadge(d) {
    const label = DP_TYPE_LABELS[d.category] || d.category || '设备';
    return `<span class="pill" title="区域来自设备级 placement">${esc(label)}</span>`;
  }

  // rooms 在接口里是 [{name, areaId, count}]，这里只取房间名做候选值；
  // 顺带兼容纯字符串数组，避免把整个对象塞进 input 变成 [object Object]。
  function dpRoomName(room) {
    if (typeof room === 'string') return room;
    return room && room.name ? room.name : '';
  }

  function dpRoomsOf(home) {
    const homes = state.devicePlacementHomes || [];
    const found = homes.find((h) => h.name === home);
    return (found && found.rooms ? found.rooms : []).map(dpRoomName);
  }

  // 可点击的候选菜单：原生 datalist 的小箭头太难点，这里做一个显式的 ▾ 按钮。
  // 菜单挂到 body 上 fixed 定位，不被表格 overflow / sticky 表头裁剪；
  // 只做候选提示，输入框仍可自由输入 HA 里还没有的新家庭/新房间。
  let dpComboMenu = null;
  function dpCloseCombo() {
    if (dpComboMenu) dpComboMenu.hidden = true;
  }
  function dpOpenCombo(button, input, values, title) {
    if (!dpComboMenu) {
      dpComboMenu = document.createElement('div');
      dpComboMenu.className = 'dp-combo-menu';
      document.body.appendChild(dpComboMenu);
      document.addEventListener('mousedown', (e) => {
        if (dpComboMenu && !dpComboMenu.hidden && !dpComboMenu.contains(e.target)
            && !e.target.closest('.dp-arrow')) dpCloseCombo();
      });
    }
    // values 支持传函数：每次打开菜单时重新求值，房间候选跟随当前家庭值
    const list = typeof values === 'function' ? values() : values;
    const seen = [];
    for (const v of list || []) {
      const s = String(v || '').trim();
      if (s && seen.indexOf(s) < 0) seen.push(s);
    }
    dpComboMenu.innerHTML = `<div class="dp-combo-title">${esc(title || '候选')} · 也可直接输入新值</div>`
      + (seen.length
        ? seen.map((v) => `<div class="dp-combo-opt${v === input.value ? ' current' : ''}" data-val="${esc(v)}">${esc(v)}</div>`).join('')
        : '<div class="dp-combo-opt muted">暂无 HA 候选，可直接输入</div>');
    dpComboMenu.querySelectorAll('.dp-combo-opt[data-val]').forEach((el) => {
      el.addEventListener('mousedown', (e) => {
        e.preventDefault(); // 抢在 input 失焦前，避免菜单先关
        input.value = el.dataset.val;
        // 必须派发 change：保存函数绑在 change 上（下方 homeInput/roomInput 监听）。
        // 之前只派发 input，导致从下拉选中的家庭/房间从不落库，刷新即丢。
        input.dispatchEvent(new Event('input', { bubbles: true })); // 房间候选联动
        input.dispatchEvent(new Event('change', { bubbles: true })); // 触发保存到 machines.placement
        dpCloseCombo();
      });
    });
    const r = button.getBoundingClientRect();
    const menuW = Math.min(300, window.innerWidth * 0.92);
    const left = Math.min(r.left, window.innerWidth - menuW - 8);
    dpComboMenu.style.left = Math.max(8, left) + 'px';
    const menuH = Math.min(window.innerHeight * 0.5, 380);
    const below = r.bottom + 4;
    dpComboMenu.style.top = (below + menuH > window.innerHeight ? Math.max(8, r.top - menuH - 4) : below) + 'px';
    dpComboMenu.hidden = false;
  }

  // 包一个「输入框 + ▾」字段；返回 input 供外部绑定 change / input 事件。
  function dpMakeField(values, placeholder, title, inputTitle, width) {
    const field = document.createElement('span');
    field.className = 'dp-field';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.title = inputTitle;
    input.style.width = width + 'px';
    const arrow = document.createElement('button');
    arrow.type = 'button';
    arrow.className = 'dp-arrow';
    arrow.textContent = '▾';
    arrow.title = title;
    arrow.addEventListener('click', () => dpOpenCombo(arrow, input, values, title));
    field.appendChild(input);
    field.appendChild(arrow);
    return { field, input };
  }

  function renderDevicePlacements() {
    const body = $('dp-body');
    if (!body) return;
    const rows = dpFiltered();
    const meta = $('dp-meta');
    if (meta) {
      const shown = rows.filter((d) => d.visible !== false).length;
      meta.textContent = `${rows.length} 台设备 · ${shown} 台上屏`;
    }
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="8" class="empty">暂无自有设备</td></tr>';
      return;
    }

    const frag = document.createDocumentFragment();
    for (const d of rows) {
      const tr = document.createElement('tr');

      const nameTd = document.createElement('td');
      // nameSource=commAccount：未设备注，展示的是设备上报账号（如 board.home.xxx）。
      // 加一个「上报」小标，避免误以为这是用户设置的正式名称。
      const sourceTag = d.nameSource === 'commAccount'
        ? ' <span class="muted" style="font-size:11px" title="未设备注，显示设备上报账号 commAccount">上报</span>'
        : (d.nameSource === 'unnamed'
          ? ' <span class="muted" style="font-size:11px" title="设备未上报账号，也未设备注">未命名</span>' : '');
      nameTd.innerHTML = `${dpBadge(d)} <span class="strong">${esc(d.name || d.id)}</span>${sourceTag}`;
      tr.appendChild(nameTd);

      const areaTd = document.createElement('td');
      if (d.editable) {
        const wrap = document.createElement('div');
        wrap.className = 'dp-area-cell';
        wrap.style.display = 'flex';
        wrap.style.alignItems = 'center';
        wrap.style.gap = '6px';
        const allHomes = (state.devicePlacementHomes || []).map((h) => h.name);
        const homeField = dpMakeField(allHomes, '家庭', '选择 HA 已有家庭（也可直接输入新家庭）',
          '家庭：从下拉选 HA 已有家庭，或直接输入新家庭；留空表示未归属', 100);
        const homeInput = homeField.input;
        const roomField = dpMakeField(() => dpRoomsOf(homeInput.value.trim()), '房间', '选择家庭下的 HA 房间（也可直接输入新房间）',
          '房间：按当前家庭提示 HA 已有房间，或直接输入新房间；留空表示未分配', 84);
        const roomInput = roomField.input;
        homeInput.value = d.home || '';
        roomInput.value = d.room || '';
        wrap.appendChild(homeField.field);
        wrap.appendChild(roomField.field);

        const save = () => {
          const home = homeInput.value.trim();
          const room = roomInput.value.trim();
          if (home === (d.home || '') && room === (d.room || '')) return;
          homeInput.disabled = true;
          roomInput.disabled = true;
          api(`/api/admin/machines/${encodeURIComponent(d.machineId)}`, {
            method: 'PUT',
            body: JSON.stringify({ placement: { home, room } }),
          }).then(() => {
            d.home = home;
            d.room = room;
            toast('已保存设备归属');
          }).catch((error) => {
            homeInput.value = d.home || '';
            roomInput.value = d.room || '';
            toast('保存失败：' + error.message, 'error');
          }).finally(() => {
            homeInput.disabled = false;
            roomInput.disabled = false;
          });
        };
        homeInput.addEventListener('change', save);
        roomInput.addEventListener('change', save);
        areaTd.appendChild(wrap);
      } else {
        areaTd.innerHTML = `<span class="muted">${esc(d.areaName || (d.home && d.room ? d.home + ' ' + d.room : '') || '—')}</span>`
          + `<span class="muted" style="margin-left:6px">HA</span>`;
      }
      tr.appendChild(areaTd);

      // 判定字段直接展示，便于核对规则：TV端看 kind=tv，ESP 看 fwTarget=esp32s3/esp32c6。
      const kindTd = document.createElement('td');
      kindTd.innerHTML = `<span class="mono">${esc(d.kind || '—')}</span>`;
      tr.appendChild(kindTd);

      const fwTd = document.createElement('td');
      fwTd.innerHTML = `<span class="mono">${esc(d.fwTarget || '—')}</span>`;
      tr.appendChild(fwTd);

      const versionTd = document.createElement('td');
      versionTd.innerHTML = `<span class="mono">${esc(d.version || '—')}</span>`;
      tr.appendChild(versionTd);

      const batteryTd = document.createElement('td');
      batteryTd.innerHTML = `<span class="muted">${esc(d.battery || '—')}</span>`;
      tr.appendChild(batteryTd);

      const countTd = document.createElement('td');
      countTd.innerHTML = `<span class="muted">${d.entityCount || 0}</span>`;
      tr.appendChild(countTd);

      const visTd = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = d.visible !== false;
      cb.title = d.visible === null ? '未配置（保持现状，等同显示）' : (d.visible ? '显示' : '隐藏');
      cb.addEventListener('change', () => {
        cb.disabled = true;
        api('/api/admin/ha/devices/visibility', {
          method: 'POST',
          body: JSON.stringify({ deviceId: d.id, visible: cb.checked }),
        }).then(() => {
          d.visible = cb.checked;
          cb.title = cb.checked ? '显示' : '隐藏';
          const shown2 = (state.devicePlacements || []).filter((x) => x.visible !== false).length;
          if (meta) meta.textContent = `${rows.length} 台设备 · ${shown2} 台上屏`;
          toast(cb.checked ? '已设为显示到中控屏' : '已从中控屏隐藏');
        }).catch((error) => {
          cb.checked = !cb.checked;
          toast('保存失败：' + error.message, 'error');
        }).finally(() => { cb.disabled = false; });
      });
      visTd.appendChild(cb);
      tr.appendChild(visTd);

      frag.appendChild(tr);
    }
    body.appendChild(frag);
  }

  function bindDevicePlacementsOnce() {
    if (state.dpBound) return;
    state.dpBound = true;
    const bind = (id, event, fn) => {
      const el = $(id);
      if (el) el.addEventListener(event, fn);
    };
    bind('dp-reload', 'click', () => loadDevicePlacements(true));
  }
