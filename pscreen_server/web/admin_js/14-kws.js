'use strict';

  // 语音训练集（KWS）：管理 wav_capture / capture.py 采集的粤语样本。
  // 数据流：设备串口采集 → 本地 WAV → 本页批量导入 → 试听/改标签 → 导出 EI zip → 手动上传 Edge Impulse。
  // 与留言录音通道完全隔离；后端在 server/kws_dataset.js。

  const KWS_LABEL_LABELS = {
    wake: '唤醒词', c1: '录留言', c2: '播留言', c3: '开灯', c4: '关灯',
    c5: '播音乐', c6: '停住', noise: '噪声', unknown: '其它粤语',
  };

  let kwsLoading = false;
  let kwsBound = false;
  let kwsWordsLoading = false;

  function kwsWordName(label) {
    const w = (state.kwsWords || []).find((x) => x.id === label);
    return (w && w.name) || KWS_LABEL_LABELS[label] || label || '未知';
  }

  function kwsLabelChip(label) {
    const text = kwsWordName(label);
    const cls = label === 'noise' || label === 'unknown' ? '' : ' primary';
    return `<span class="pill${cls}">${esc(text)}</span>`;
  }

  async function loadKwsWords() {
    if (kwsWordsLoading) return;
    kwsWordsLoading = true;
    try {
      const data = await api('/api/admin/kws/words');
      state.kwsWords = (data.words || []).slice();
      state.kwsWordsVer = data.ver || 0;
      renderKwsWords();
    } catch (error) {
      const el = $('kws-words-body');
      if (el) el.innerHTML = `<div class="empty">${esc(error.message)}</div>`;
    } finally {
      kwsWordsLoading = false;
    }
  }

  // 词 → 动作：与 ESP 按键动作共用同一套模型（kind/action/param/entityId/sceneId/recMode），
  // 设备拉配置后本地执行系统/录音动作，HA/场景/遥控回服务端执行（oled-7.84）。
  function kwsDefaultAction(kind) {
    if (kind === 'ha') return { kind: 'ha', action: 'toggle', param: '', entityId: '' };
    if (kind === 'sys') return { kind: 'sys', action: 'next_page', param: '', entityId: '' };
    if (kind === 'scene') {
      const first = (state.scenes || []).find((item) => item.kind === 'manual');
      return { kind: 'scene', action: 'run', sceneId: first ? first.id : '', param: '', entityId: '' };
    }
    if (kind === 'rec') return { kind: 'rec', action: 'record', recMode: 'record', param: '', entityId: '' };
    return null;
  }

  function kwsActionEditor(word, idx) {
    const a = (word.action && typeof word.action === 'object') ? word.action : null;
    const kind = a && ['ha', 'sys', 'scene', 'rec'].includes(a.kind) ? a.kind : '';
    let detail = '';
    if (kind === 'ha') {
      const value = `${a.action || 'toggle'}${a.param ? `(${a.param})` : ''}`;
      const opts = ESP_HA_ACTIONS.map(([v, label]) =>
        `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(label)}</option>`).join('');
      const extra = ESP_HA_ACTIONS.some(([v]) => v === value)
        ? '' : `<option value="${esc(value)}" selected>${esc(value)}</option>`;
      detail = `<select data-kws-act-idx="${idx}" data-kws-act-field="action" title="HA 动作">${extra}${opts}</select>
        <input data-kws-act-idx="${idx}" data-kws-act-field="entityId" value="${esc(a.entityId || '')}" placeholder="entity_id" style="width:200px">
        <input data-kws-act-idx="${idx}" data-kws-act-field="param" value="${esc(a.param || '')}" placeholder="参数（可空）" style="width:110px">`;
    } else if (kind === 'sys') {
      const opts = ESP_SYS_ACTION_LABELS.map(([v, label]) =>
        `<option value="${esc(v)}" ${v === a.action ? 'selected' : ''}>${esc(label)}</option>`).join('');
      detail = `<select data-kws-act-idx="${idx}" data-kws-act-field="action" title="系统动作">${opts}</select>`;
    } else if (kind === 'scene') {
      const manuals = (state.scenes || []).filter((item) => item.kind === 'manual');
      const opts = manuals.map((item) =>
        `<option value="${esc(item.id)}" ${item.id === a.sceneId ? 'selected' : ''}>${esc(item.name)}</option>`).join('')
        || '<option value="">（先到「智能」页建一个手动控制）</option>';
      detail = `<select data-kws-act-idx="${idx}" data-kws-act-field="sceneId" title="手动控制">${opts}</select>`;
    } else if (kind === 'rec') {
      // 训练采集组不开放：识别命中就切换采集词/开始采集会与常驻识别互相打架。
      const groups = ESP_REC_MODE_GROUPS.filter(([group]) => group !== '训练采集');
      const opts = groups.map(([group, values]) =>
        `<optgroup label="${esc(group)}">${values.map((value) => {
          const pair = ESP_REC_MODE_LABELS.find(([v]) => v === value) || [value, value];
          return `<option value="${esc(value)}" ${(a.recMode || 'record') === value ? 'selected' : ''}>${esc(pair[1])}</option>`;
        }).join('')}</optgroup>`).join('');
      detail = `<select data-kws-act-idx="${idx}" data-kws-act-field="recMode" title="语音动作">${opts}</select>`;
    }
    return `<select data-kws-act-kind="${idx}" title="识别命中后做什么">
        <option value="" ${kind ? '' : 'selected'}>不执行</option>
        <option value="ha" ${kind === 'ha' ? 'selected' : ''}>HA 动作</option>
        <option value="sys" ${kind === 'sys' ? 'selected' : ''}>系统动作</option>
        <option value="scene" ${kind === 'scene' ? 'selected' : ''}>手动控制</option>
        <option value="rec" ${kind === 'rec' ? 'selected' : ''}>语音动作</option>
      </select>${detail}`;
  }

  function renderKwsWords() {
    const el = $('kws-words-body');
    if (!el) return;
    const words = state.kwsWords || [];
    const meta = $('kws-words-meta');
    if (meta) meta.textContent = `${words.length} 个采集词 · 版本 ${state.kwsWordsVer || 0}`;
    if (!words.length) { el.innerHTML = '<div class="empty">还没有采集词，点「恢复默认」或手动添加</div>'; return; }
    el.innerHTML = words.map((w, i) => `<div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;flex-wrap:wrap">
      <span class="pill">${i + 1}</span>
      <input data-kws-word-idx="${i}" data-kws-field="id" value="${esc(w.id)}" title="标签 id（英文/数字/下划线，Edge Impulse 分类名）" style="width:140px">
      <input data-kws-word-idx="${i}" data-kws-field="name" value="${esc(w.name)}" title="屏幕显示名" style="width:220px">
      <span class="hint">识别后</span>
      ${kwsActionEditor(w, i)}
      <button class="btn small" type="button" data-kws-word-up="${i}" title="上移">↑</button>
      <button class="btn small" type="button" data-kws-word-down="${i}" title="下移">↓</button>
      <button class="btn small" type="button" data-kws-word-del="${i}">删除</button>
    </div>`).join('');
  }

  async function loadKws(force = false) {
    if (kwsLoading) return;
    kwsLoading = true;
    const meta = $('kws-meta');
    if (meta) meta.textContent = '加载中…';
    try {
      // 词表先加载：统计卡片/下拉的显示名都依赖它。
      if (!state.kwsWords) await loadKwsWords();
      const data = await api('/api/admin/kws/list');
      state.kws = data;
      renderKws();
    } catch (error) {
      if (meta) meta.textContent = '加载失败';
      const body = $('kws-body');
      if (body) body.innerHTML = `<tr><td colspan="8" class="empty">${esc(error.message)}</td></tr>`;
      toast(error.message, 'error');
    } finally {
      kwsLoading = false;
    }
  }

  function renderKws() {
    const data = state.kws;
    if (!data) return;
    const stats = data.stats || {};
    const items = Array.isArray(data.items) ? data.items : [];
    const counts = stats.counts || {};
    const order = stats.labelOrder || Object.keys(KWS_LABEL_LABELS);

    // 统计卡片
    const statEl = $('kws-stats');
    if (statEl) {
      const cards = order.map((label) => {
        const n = Number(counts[label]) || 0;
        return `<div class="card" style="padding:10px 12px;min-width:96px">
          <div style="font-size:13px;color:var(--muted-foreground)">${esc(kwsWordName(label))}</div>
          <div style="font-size:20px;font-weight:600">${n}</div>
        </div>`;
      }).join('');
      statEl.innerHTML = `<div class="card" style="padding:10px 12px;min-width:110px">
          <div style="font-size:13px;color:var(--muted-foreground)">总样本</div>
          <div style="font-size:20px;font-weight:600">${Number(stats.total) || 0}</div>
        </div>${cards}`;
    }
    const meta = $('kws-meta');
    if (meta) {
      const bad = Number(stats.nonstandard) || 0;
      meta.textContent = `共 ${Number(stats.total) || 0} 条 · ${(Number(stats.totalSize) || 0) / 1024 / 1024 < 0.1 ? Math.round((Number(stats.totalSize) || 0) / 1024) + ' KB' : ((Number(stats.totalSize) || 0) / 1024 / 1024).toFixed(1) + ' MB'}${bad ? ` · ${bad} 条格式非 16k/单声道/16bit` : ''}`;
    }

    // 筛选下拉保留用户当前选择
    const filter = $('kws-filter-label');
    if (filter && !filter.dataset.filled) {
      filter.innerHTML = '<option value="">全部类别</option>' + order.map((l) =>
        `<option value="${esc(l)}">${esc(kwsWordName(l))}</option>`).join('');
      filter.dataset.filled = '1';
    }
    const exportSel = $('kws-export-label');
    if (exportSel && !exportSel.dataset.filled) {
      exportSel.innerHTML = '<option value="">全部类别</option>' + order.map((l) =>
        `<option value="${esc(l)}">${esc(kwsWordName(l))}</option>`).join('');
      exportSel.dataset.filled = '1';
    }

    const keyword = String($('kws-filter-keyword')?.value || '').trim().toLowerCase();
    const only = String(filter?.value || '').trim();
    const shown = items.filter((it) => (!only || it.label === only) && (!keyword || it.name.toLowerCase().includes(keyword)));

    const body = $('kws-body');
    if (!body) return;
    if (!shown.length) {
      body.innerHTML = `<tr><td colspan="8" class="empty">${items.length ? '没有匹配的样本' : '还没有样本，先用 capture.py 采集，再在上方批量导入 WAV'}</td></tr>`;
      return;
    }
    body.innerHTML = shown.map((it) => {
      const opts = order.map((l) => `<option value="${esc(l)}"${l === it.label ? ' selected' : ''}>${esc(kwsWordName(l))}</option>`).join('');
      return `<tr>
        <td style="word-break:break-all">${esc(it.name)}</td>
        <td>${kwsLabelChip(it.label)}</td>
        <td>${esc(it.speaker || '—')}</td>
        <td>${esc(it.dist || '—')}</td>
        <td>${esc(it.env || '—')}</td>
        <td>${Math.max(0, Number(it.ms) || 0)} ms</td>
        <td><audio controls preload="none" src="${esc(it.url)}" style="height:30px;width:180px;vertical-align:middle"></audio></td>
        <td>
          <select data-kws-relabel="${esc(it.name)}" style="max-width:100px" title="改标签">${opts}</select>
          <button class="btn small" type="button" data-kws-del="${esc(it.name)}">删除</button>
        </td>
      </tr>`;
    }).join('');
  }

  // FormData 上传不能带 application/json，单独走 fetch。
  async function kwsUploadFiles(files) {
    const fd = new FormData();
    for (const file of files) fd.append('files', file, file.name);
    const fallback = String($('kws-fallback-label')?.value || '').trim();
    if (fallback) fd.append('label', fallback);
    const res = await fetch('/api/admin/kws/upload', {
      method: 'POST',
      credentials: 'same-origin',
      body: fd,
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* 非 JSON */ }
    if (res.status === 401) { showLogin(); throw new Error('登录已过期'); }
    if (!res.ok || (data && typeof data.code === 'number' && data.code !== 0)) {
      throw new Error((data && data.msg) || `上传失败 (HTTP ${res.status})`);
    }
    return data ? data.data : null;
  }

  function bindKwsOnce() {
    if (kwsBound) return;
    kwsBound = true;

    $('kws-filter-label')?.addEventListener('change', renderKws);
    $('kws-filter-keyword')?.addEventListener('input', renderKws);

    $('kws-upload-btn')?.addEventListener('click', async () => {
      const input = $('kws-file-input');
      const files = Array.from(input?.files || []);
      if (!files.length) { toast('先选择 WAV 文件', 'error'); return; }
      const btn = $('kws-upload-btn');
      btn.disabled = true;
      btn.textContent = '导入中…';
      try {
        const result = await kwsUploadFiles(files);
        const added = (result.added || []).length;
        const skipped = (result.skipped || []).length;
        const failed = (result.errors || []).length;
        toast(`导入 ${added} 条，跳过 ${skipped} 条，失败 ${failed} 条`, failed ? 'error' : '');
        if (result.errors && result.errors.length) console.warn('[kws] 导入错误:', result.errors);
        input.value = '';
        await loadKws(true);
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '批量导入 WAV';
      }
    });

    $('kws-export-btn')?.addEventListener('click', () => {
      const only = String($('kws-export-label')?.value || '').trim();
      const url = `/api/admin/kws/export${only ? '?label=' + encodeURIComponent(only) : ''}`;
      const a = document.createElement('a');
      a.href = url;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast('已开始下载 zip；到 Edge Impulse 的 Data acquisition 上传即可，文件夹名会自动做标签');
    });

    $('kws-reload-btn')?.addEventListener('click', () => loadKws(true));

    // 事件委托：改标签 / 删除
    $('kws-table-wrap')?.addEventListener('change', async (event) => {
      const sel = event.target.closest('[data-kws-relabel]');
      if (!sel) return;
      try {
        await api('/api/admin/kws/relabel', {
          method: 'POST',
          body: JSON.stringify({ name: sel.dataset.kwsRelabel, label: sel.value }),
        });
        toast('标签已更新');
        await loadKws(true);
      } catch (error) {
        toast(error.message, 'error');
        await loadKws(true);
      }
    });
    $('kws-table-wrap')?.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-kws-del]');
      if (!btn) return;
      const name = btn.dataset.kwsDel;
      if (!window.confirm(`确定删除这条样本？\n${name}`)) return;
      try {
        await api('/api/admin/kws/file/' + encodeURIComponent(name), { method: 'DELETE' });
        toast('已删除');
        await loadKws(true);
      } catch (error) {
        toast(error.message, 'error');
      }
    });

    // ---- 采集词表编辑 ----
    const saveWords = async (words, msg) => {
      try {
        const data = await api('/api/admin/kws/words', {
          method: 'POST',
          body: JSON.stringify({ words }),
        });
        state.kwsWords = (data.words || []).slice();
        state.kwsWordsVer = data.ver || 0;
        // 词表变了，下拉/筛选要重画
        $('kws-filter-label').dataset.filled = '';
        $('kws-export-label').dataset.filled = '';
        renderKwsWords();
        renderKws();
        toast(msg || '词表已保存，设备下次心跳同步');
      } catch (error) {
        toast(error.message, 'error');
      }
    };
    $('kws-words-body')?.addEventListener('change', (event) => {
      // 识别词动作：切类型时重建默认动作，改字段时原地更新后整表保存。
      const kindEl = event.target.closest('[data-kws-act-kind]');
      if (kindEl) {
        const idx = Number(kindEl.dataset.kwsActKind);
        if (!state.kwsWords || !state.kwsWords[idx]) return;
        state.kwsWords[idx].action = kwsDefaultAction(kindEl.value);
        saveWords(state.kwsWords);
        return;
      }
      const fieldEl = event.target.closest('[data-kws-act-idx]');
      if (fieldEl) {
        const idx = Number(fieldEl.dataset.kwsActIdx);
        const field = fieldEl.dataset.kwsActField;
        if (!state.kwsWords || !state.kwsWords[idx] || !field) return;
        if (!state.kwsWords[idx].action) state.kwsWords[idx].action = {};
        state.kwsWords[idx].action[field] = fieldEl.value.trim();
        saveWords(state.kwsWords);
        return;
      }
      const input = event.target.closest('[data-kws-word-idx]');
      if (!input) return;
      const idx = Number(input.dataset.kwsWordIdx);
      const field = input.dataset.kwsField;
      if (!state.kwsWords || !state.kwsWords[idx]) return;
      state.kwsWords[idx][field] = input.value.trim();
      saveWords(state.kwsWords);
    });
    $('kws-words-body')?.addEventListener('click', (event) => {
      const words = (state.kwsWords || []).slice();
      const up = event.target.closest('[data-kws-word-up]');
      const down = event.target.closest('[data-kws-word-down]');
      const del = event.target.closest('[data-kws-word-del]');
      if (up) {
        const i = Number(up.dataset.kwsWordUp);
        if (i > 0) { [words[i - 1], words[i]] = [words[i], words[i - 1]]; saveWords(words); }
      } else if (down) {
        const i = Number(down.dataset.kwsWordDown);
        if (i < words.length - 1) { [words[i + 1], words[i]] = [words[i], words[i + 1]]; saveWords(words); }
      } else if (del) {
        const i = Number(del.dataset.kwsWordDel);
        if (!window.confirm(`删除采集词「${words[i] && words[i].name}」？已采的样本不受影响。`)) return;
        words.splice(i, 1);
        saveWords(words, '词表已删除一项');
      }
    });
    $('kws-word-add')?.addEventListener('click', () => {
      const words = (state.kwsWords || []).slice();
      let n = words.length + 1;
      while (words.some((w) => w.id === `c${n}`)) n += 1;
      words.push({ id: `c${n}`, name: `采集词${n}` });
      saveWords(words, '已添加采集词，记得改成实际词');
    });
    $('kws-word-reset')?.addEventListener('click', () => {
      if (!window.confirm('恢复默认 9 个采集词？当前自定义词表会被覆盖。')) return;
      saveWords(Object.entries(KWS_LABEL_LABELS).map(([id, name]) => ({ id, name })), '已恢复默认词表');
    });
  }
