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

  function renderKwsWords() {
    const el = $('kws-words-body');
    if (!el) return;
    const words = state.kwsWords || [];
    const meta = $('kws-words-meta');
    if (meta) meta.textContent = `${words.length} 个采集词 · 版本 ${state.kwsWordsVer || 0}`;
    if (!words.length) { el.innerHTML = '<div class="empty">还没有采集词，点「恢复默认」或手动添加</div>'; return; }
    el.innerHTML = words.map((w, i) => `<div style="display:flex;gap:8px;align-items:center;margin-bottom:6px">
      <span class="pill">${i + 1}</span>
      <input data-kws-word-idx="${i}" data-kws-field="id" value="${esc(w.id)}" title="标签 id（英文/数字/下划线，Edge Impulse 分类名）" style="width:140px">
      <input data-kws-word-idx="${i}" data-kws-field="name" value="${esc(w.name)}" title="屏幕显示名" style="width:220px">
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
