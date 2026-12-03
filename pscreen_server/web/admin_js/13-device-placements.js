'use strict';

  // 「软硬件设备归属」页：HA 设备（含小米盒子 tv_box）与自有 TV端 / ESP32-S3/C6
  // 放在同一张表里，但分类严格隔离：
  // - HA 设备的区域来自 HA area，只读；
  // - TV端 / ESP 的区域来自设备级 placement，可编辑，与 homes 可见白名单无关。

  const DP_TYPE_LABELS = {
    ha_device: 'HA设备',
    tv_terminal: 'TV端',
    esp32_s3: 'ESP32-S3',
    esp32_c6: 'ESP32-C6',
  };

  let dpLoading = false;

  async function loadDevicePlacements(force = false) {
    if (dpLoading) return;
    dpLoading = true;
    const meta = $('dp-meta');
    if (meta) meta.textContent = '加载中…';
    try {
      const data = await api(`/api/admin/device-placements${force ? '?refresh=1' : ''}`);
      state.devicePlacements = data.devices || [];
      state.devicePlacementsTime = data.updatedAt;
      dpFillFilters();
      renderDevicePlacements();
    } catch (error) {
      if (meta) meta.textContent = '加载失败';
      const body = $('dp-body');
      if (body) body.innerHTML = `<tr><td colspan="6" class="empty">${esc(error.message)}</td></tr>`;
      toast(error.message, 'error');
    } finally {
      dpLoading = false;
    }
  }

  function dpFillFilters() {
    const all = state.devicePlacements || [];
    const fill = (id, values, keep) => {
      const el = $(id);
      if (!el) return;
      const seen = [];
      for (const value of values) {
        if (value && seen.indexOf(value) < 0) seen.push(value);
      }
      seen.sort((a, b) => a.localeCompare(b, 'zh-CN'));
      el.innerHTML = '<option value="">全部</option>' + seen
        .map((v) => `<option value="${esc(v)}"${v === keep ? ' selected' : ''}>${esc(v)}</option>`).join('');
    };
    const typeSel = $('dp-type');
    const keepType = typeSel ? typeSel.value : '';
    if (typeSel) {
      typeSel.innerHTML = '<option value="">全部</option>' + Object.keys(DP_TYPE_LABELS)
        .map((k) => `<option value="${k}"${k === keepType ? ' selected' : ''}>${DP_TYPE_LABELS[k]}</option>`).join('');
    }
    const homeSel = $('dp-home');
    const roomSel = $('dp-room');
    fill('dp-home', all.map((d) => d.home), homeSel ? homeSel.value : '');
    // 房间按当前所选家庭联动，避免同名房间串家。
    const home = homeSel ? homeSel.value : '';
    fill('dp-room', all.filter((d) => !home || d.home === home).map((d) => d.room), roomSel ? roomSel.value : '');
  }

  function dpFiltered() {
    const list = state.devicePlacements || [];
    const type = ($('dp-type') || {}).value || '';
    const home = ($('dp-home') || {}).value || '';
    const room = ($('dp-room') || {}).value || '';
    const keyword = (($('dp-search') || {}).value || '').trim().toLowerCase();
    return list.filter((d) => {
      if (type && d.category !== type) return false;
      if (home && d.home !== home) return false;
      if (room && d.room !== room) return false;
      if (!keyword) return true;
      const hay = [d.name, d.home, d.room, d.areaName, d.version, d.subtype]
        .map((v) => String(v || '').toLowerCase()).join(' ');
      return hay.indexOf(keyword) >= 0;
    });
  }

  function dpBadge(d) {
    let label = DP_TYPE_LABELS[d.category] || d.category || '设备';
    if (d.subtype === 'tv_box') label = 'HA设备 · 小米盒子';
    return `<span class="pill" title="${esc(d.source === 'ha_area' ? '区域来自 HA area（只读）' : '区域来自设备级 placement')}">${esc(label)}</span>`;
  }

  function renderDevicePlacements() {
    const body = $('dp-body');
    if (!body) return;
    const all = state.devicePlacements || [];
    const rows = dpFiltered();
    const meta = $('dp-meta');
    if (meta) {
      const shown = rows.filter((d) => d.visible !== false).length;
      meta.textContent = `${all.length} 台设备 · ${shown} 台上屏 · ${rows.length} 条匹配`;
    }
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="6" class="empty">没有匹配的设备</td></tr>';
      return;
    }

    const frag = document.createDocumentFragment();
    for (const d of rows) {
      const tr = document.createElement('tr');

      const nameTd = document.createElement('td');
      nameTd.innerHTML = `${dpBadge(d)} <span class="strong">${esc(d.name || d.id)}</span>`;
      tr.appendChild(nameTd);

      const areaTd = document.createElement('td');
      if (d.editable) {
        const wrap = document.createElement('div');
        wrap.className = 'dp-area-cell';
        const homeInput = document.createElement('input');
        homeInput.type = 'text';
        homeInput.value = d.home || '';
        homeInput.placeholder = '家庭';
        homeInput.title = '家庭：留空表示未归属';
        homeInput.style.width = '110px';
        const roomInput = document.createElement('input');
        roomInput.type = 'text';
        roomInput.value = d.room || '';
        roomInput.placeholder = '房间';
        roomInput.title = '房间：留空表示未分配';
        roomInput.style.width = '90px';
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
            dpFillFilters();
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
        wrap.appendChild(homeInput);
        wrap.appendChild(document.createTextNode(' '));
        wrap.appendChild(roomInput);
        areaTd.appendChild(wrap);
      } else {
        areaTd.innerHTML = `<span class="muted">${esc(d.areaName || (d.home && d.room ? d.home + ' ' + d.room : '') || '—')}</span>`
          + `<span class="muted" style="margin-left:6px">HA</span>`;
      }
      tr.appendChild(areaTd);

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
          if (meta) meta.textContent = `${all.length} 台设备 · ${shown2} 台上屏 · ${rows.length} 条匹配`;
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
    bind('dp-type', 'change', renderDevicePlacements);
    bind('dp-home', 'change', () => { dpFillFilters(); renderDevicePlacements(); });
    bind('dp-room', 'change', renderDevicePlacements);
    bind('dp-search', 'input', renderDevicePlacements);
  }
