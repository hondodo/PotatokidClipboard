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
  let kwsDiagPage = 1;   // 诊断音频当前页（每页 100 条，由后端分页）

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
      renderKwsHitLabels();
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
    el.innerHTML = words.map((w, i) => `<div class="kws-word-card">
      <div class="kws-word-head">
        <span class="pill">${i + 1}</span>
        <div class="kws-word-fields">
          <label>标签 ID<input data-kws-word-idx="${i}" data-kws-field="id" value="${esc(w.id)}" title="英文/数字/下划线，Edge Impulse 分类名"></label>
          <label>屏幕显示名<input data-kws-word-idx="${i}" data-kws-field="name" value="${esc(w.name)}"></label>
        </div>
        <div class="kws-word-ops">
          <button class="btn small" type="button" data-kws-word-up="${i}" title="上移此词条" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button class="btn small" type="button" data-kws-word-down="${i}" title="下移此词条" ${i === words.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="btn small danger" type="button" data-kws-word-del="${i}" title="删除 ${esc(w.name)}（${esc(w.id)}）">删除此词</button>
        </div>
      </div>
      <div class="kws-word-action">
        <span class="hint">识别后执行</span>
        <div class="kws-word-action-fields">${kwsActionEditor(w, i)}</div>
      </div>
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
      loadKwsHittest();   // 命中分析打点状态（失败不影响样本库加载）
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

  // ---------------- 命中日志分析：打点 + 三张图 ----------------
  let kwsHitAnalysis = null;   // 最近一次分析结果，供重绘
  const HIT_C_WRONG = '#ff7043';   // 误触：红橙
  const HIT_C_REAL  = '#2dd4bf';   // 主动唤醒：青绿

  function kwsHitLabelText(id) {
    return kwsWordName(id) || id;
  }

  // 测试词下拉按「采集词表」动态生成：词表里删掉的词（如 c1/c2）不再出现。
  // 不在 JS 里硬编码 wake/c1/c2，与采集词表保持唯一真源。
  function renderKwsHitLabels() {
    const sel = $('kws-hit-label');
    if (!sel) return;
    const words = state.kwsWords || [];
    const prev = sel.value;
    sel.innerHTML = words.map((w) =>
      `<option value="${esc(w.id)}">${esc(w.name || w.id)} ${esc(w.id)}</option>`).join('');
    if (words.some((w) => w.id === prev)) sel.value = prev;
    else if (words.some((w) => w.id === 'wake')) sel.value = 'wake';
  }

  async function loadKwsHittest() {
    const meta = $('kws-hit-meta');
    try {
      const st = await api('/api/admin/kws/hittest');
      state.kwsHittest = st;
      if (meta) {
        if (st.active) {
          const sec = Math.max(0, Math.round((Date.now() - Number(st.active.start)) / 1000));
          meta.textContent = `打点状态：● 测试中（${kwsHitLabelText(st.active.label)} · 已 ${sec} 秒）— 去喊唤醒词，喊完点「结束测试」`;
        } else {
          meta.textContent = st.windows.length
            ? `打点状态：共 ${st.windows.length} 段测试窗口 · ${st.windows.map((w) => kwsHitLabelText(w.label)).join('、')}`
            : '打点状态：未打点（当前所有命中都会算作误触）';
        }
      }
    } catch (error) {
      if (meta) meta.textContent = `打点状态读取失败：${error.message}`;
    }
  }

  // 横向分组条形图：conf 分箱，红=误触 / 青=主动唤醒。SVG 手绘，不依赖图表库。
  function kwsHitBinsSvg(bins) {
    const w = 640, h = 240, padL = 46, padB = 46, padT = 16, padR = 12;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const max = Math.max(1, ...bins.map((b) => Math.max(b.wrong, b.real)));
    const n = bins.length;
    const slot = plotW / n;
    const bw = Math.max(4, slot - 8);
    const yOf = (v) => padT + plotH - (v / max) * plotH;
    let s = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px;display:block" role="img" aria-label="conf 分布直方图">`;
    // y 轴刻度
    for (let i = 0; i <= 4; i++) {
      const v = Math.round(max * i / 4);
      const y = yOf(v);
      s += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--line)" stroke-width="1"/>`;
      s += `<text x="${padL - 6}" y="${y + 3}" text-anchor="end" font-size="11" fill="var(--muted)">${v}</text>`;
    }
    bins.forEach((b, i) => {
      const cx = padL + slot * i + slot / 2;
      const x1 = cx - bw - 1, x2 = cx + 1;
      if (b.wrong > 0) {
        const y = yOf(b.wrong);
        s += `<rect x="${x1}" y="${y}" width="${bw}" height="${padT + plotH - y}" fill="${HIT_C_WRONG}" opacity="0.9"><title>${b.lo.toFixed(2)}-${b.hi.toFixed(2)} 误触 ${b.wrong}</title></rect>`;
      }
      if (b.real > 0) {
        const y = yOf(b.real);
        s += `<rect x="${x2}" y="${y}" width="${bw}" height="${padT + plotH - y}" fill="${HIT_C_REAL}" opacity="0.9"><title>${b.lo.toFixed(2)}-${b.hi.toFixed(2)} 主动唤醒 ${b.real}</title></rect>`;
      }
      s += `<text x="${cx}" y="${h - padB + 14}" text-anchor="middle" font-size="10" fill="var(--muted)">${b.lo.toFixed(2)}</text>`;
    });
    s += `<text x="${padL}" y="${h - 4}" font-size="11" fill="var(--muted)">置信度区间（横轴）· 左红=误触 右青=唤醒 · 纵轴=次数</text>`;
    s += '</svg>';
    return s;
  }

  // 每日趋势：按天画误触（红）柱 + 主动唤醒（青）柱。
  function kwsHitDailySvg(daily) {
    const w = 640, h = 200, padL = 46, padB = 40, padT = 14, padR = 12;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const max = Math.max(1, ...daily.map((d) => Math.max(d.wrong, d.real)));
    const n = Math.max(1, daily.length);
    const slot = plotW / n, bw = Math.min(18, Math.max(4, slot / 2 - 3));
    const yOf = (v) => padT + plotH - (v / max) * plotH;
    let s = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px;display:block" role="img" aria-label="每日误触趋势">`;
    for (let i = 0; i <= 4; i++) {
      const v = Math.round(max * i / 4), y = yOf(v);
      s += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--line)" stroke-width="1"/>`;
      s += `<text x="${padL - 6}" y="${y + 3}" text-anchor="end" font-size="11" fill="var(--muted)">${v}</text>`;
    }
    daily.forEach((d, i) => {
      const cx = padL + slot * i + slot / 2;
      const x1 = cx - bw - 1, x2 = cx + 1;
      const yw = yOf(d.wrong), yr = yOf(d.real);
      s += `<rect x="${x1}" y="${yw}" width="${bw}" height="${padT + plotH - yw}" fill="${HIT_C_WRONG}" opacity="0.9"><title>${d.date} 误触 ${d.wrong}</title></rect>`;
      if (d.real > 0) s += `<rect x="${x2}" y="${yr}" width="${bw}" height="${padT + plotH - yr}" fill="${HIT_C_REAL}" opacity="0.9"><title>${d.date} 主动唤醒 ${d.real}</title></rect>`;
      s += `<text x="${cx}" y="${h - padB + 14}" text-anchor="middle" font-size="9" fill="var(--muted)">${d.date.slice(5)}</text>`;
    });
    s += `<text x="${padL}" y="${h - 4}" font-size="11" fill="var(--muted)">日期 · 左红=误触 右青=主动唤醒 · 纵轴=次数</text>`;
    s += '</svg>';
    return s;
  }

  // 占比：一条堆叠条 + 数字。
  function kwsHitRatioSvg(r) {
    const w = 640, h = 70;
    const barW = w - 40, x0 = 20, y0 = 20, bh = 22;
    const total = Math.max(1, r.real + r.wrong);
    const rw = (r.real / total) * barW, ww = (r.wrong / total) * barW;
    let s = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px;display:block" role="img" aria-label="误触与主动唤醒占比">`;
    s += `<rect x="${x0}" y="${y0}" width="${ww}" height="${bh}" fill="${HIT_C_WRONG}" opacity="0.9"/>`;
    s += `<rect x="${x0 + ww}" y="${y0}" width="${rw}" height="${bh}" fill="${HIT_C_REAL}" opacity="0.9"/>`;
    s += `<text x="${x0}" y="${y0 + bh + 16}" font-size="12" fill="var(--text)">误触 ${r.wrong}（${r.wrongPct}%）</text>`;
    s += `<text x="${w - 20}" y="${y0 + bh + 16}" text-anchor="end" font-size="12" fill="var(--text)">主动唤醒 ${r.real}（${r.realPct}%）</text>`;
    s += '</svg>';
    return s;
  }

  function kwsHitConclusionText(r) {
    const hasReal = r.real >= 3;
    const lines = [];
    lines.push(`统计 ${r.meta.files.join('、') || '无日志'}，共 ${r.total} 次命中：误触 <b style="color:${HIT_C_WRONG}">${r.wrong}</b> 次（其中 wake ${r.wakeWrong} 次），主动唤醒 <b style="color:${HIT_C_REAL}">${r.real}</b> 次。`);
    if (!hasReal) {
      lines.push('主动唤醒样本不足 3 次（可能没打点或打点窗口太短），本次只有误触分布可信。要对比阈值，请先点「开始测试」→喊几次唤醒词→「结束测试」→再「开始分析」。');
    } else {
      const cf = r.conf;
      lines.push(`误触 conf 中位数 ${cf.wrongMedian}、95 分位 ${cf.wrongP95}（范围 ${cf.wrongMin}–${cf.wrongMax}）；主动唤醒 conf 中位数 ${cf.realMedian}（范围 ${cf.realMin}–${cf.realMax}）。`);
      if (r.separable) {
        lines.push('<b>两组可分</b>：误触 95 分位低于唤醒 5 分位，抬高单窗阈值能把误触压下去而不明显漏唤醒，可据此下调阈值试调。');
      } else {
        lines.push('<b>两组重叠</b>：误触高分段与唤醒低分段交叠，单靠抬阈值无法分开（会连真唤醒一起砍），要回到训练数据/模型侧解决。');
      }
    }
    return lines.map((t) => `<p class="hint" style="margin:6px 0 0">${t}</p>`).join('');
  }

  function renderKwsHitAnalysis() {
    const el = $('kws-hit-result');
    const r = kwsHitAnalysis;
    if (!el) return;
    if (!r) { el.innerHTML = ''; return; }
    if (!r.total) {
      el.innerHTML = '<div class="empty">所选范围没有命中日志。确认设备有上报，或把统计范围调大。</div>';
      return;
    }
    el.innerHTML = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:12px">
        <div class="card" style="margin:0"><h4 style="margin:0 0 8px">误触 / 唤醒占比</h4>${kwsHitRatioSvg(r.ratio)}</div>
        <div class="card" style="margin:0"><h4 style="margin:0 0 8px">每日趋势（升级前后对比误触有没有掉）</h4>${kwsHitDailySvg(r.daily)}</div>
      </div>
      <div class="card" style="margin:0 0 12px"><h4 style="margin:0 0 8px">conf 分布直方图（能否用阈值分开，看这张）</h4>${kwsHitBinsSvg(r.bins)}</div>
      <div class="card" style="margin:0">${kwsHitConclusionText(r)}</div>
    `;
  }

  async function runKwsHitAnalyze() {
    const btn = $('kws-hit-analyze');
    const box = $('kws-hit-result');
    if (btn) { btn.disabled = true; btn.textContent = '分析中…'; }
    if (box) box.innerHTML = '<div class="empty">正在读取日志并统计…</div>';
    try {
      const days = Number($('kws-hit-days')?.value || 7);
      const label = String($('kws-hit-label')?.value || 'wake');
      const r = await api(`/api/admin/kws/hitanalyze?days=${days}&label=${encodeURIComponent(label)}`);
      kwsHitAnalysis = r;
      renderKwsHitAnalysis();
      await loadKwsHittest();
    } catch (error) {
      if (box) box.innerHTML = `<div class="empty">分析失败：${esc(error.message)}</div>`;
      toast(error.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '开始分析'; }
    }
  }

  function reviewCellHtml(name, review) {
    const buttons = ['noise', 'unknown', 'wake'].map((v) =>
      `<button class="btn small${review === v ? ' primary' : ''}" type="button" data-diag-review="${esc(name)}" data-review="${v}" title="${review === v ? '再次点击可撤销' : '标记为 ' + v}">${v}</button>`).join(' ');
    return `${buttons}${review ? ' <span class="hint review-mark">已标</span>' : ''}`;
  }

  // 只切换当前行的按钮状态，不重建整表：避免闪屏、滚动跳动和试听播放器被重置。
  function applyReviewState(td, review) {
    if (!td) return;
    Array.from(td.querySelectorAll('[data-diag-review]')).forEach((b) => {
      const active = b.dataset.review === review;
      b.classList.toggle('primary', active);
      b.title = active ? '再次点击可撤销' : '标记为 ' + b.dataset.review;
      b.disabled = false;
    });
    let mark = td.querySelector('.review-mark');
    if (review) {
      if (!mark) {
        mark = document.createElement('span');
        mark.className = 'hint review-mark';
        td.appendChild(mark);
      }
      mark.textContent = ' 已标';
    } else if (mark) {
      mark.remove();
    }
  }

  function diagPagerHtml(result) {
    const pages = Number(result.totalPages) || 1;
    const cur = Number(result.page) || 1;
    return `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px">
      <button class="btn small" type="button" data-diag-page="1"${cur <= 1 ? ' disabled' : ''}>首页</button>
      <button class="btn small" type="button" data-diag-page="${cur - 1}"${cur <= 1 ? ' disabled' : ''}>上一页</button>
      <span class="hint">第 ${cur} / ${pages} 页 · 本页 ${result.items.length} 条 · 共 ${result.total} 条${result.total > (result.displayed || 0) ? `（最多展示最近 ${result.displayed} 条）` : ''}</span>
      <button class="btn small" type="button" data-diag-page="${cur + 1}"${cur >= pages ? ' disabled' : ''}>下一页</button>
      <button class="btn small" type="button" data-diag-page="${pages}"${cur >= pages ? ' disabled' : ''}>末页</button>
    </div>`;
  }

  async function loadKwsDiagnostics(page) {
    const box = $('kws-diag-result');
    if (!box) return;
    if (typeof page === 'number') kwsDiagPage = page;
    box.textContent = '正在读取诊断音频…';
    try {
      const result = await api(`/api/admin/kws/diagnostics?page=${kwsDiagPage}`);
      kwsDiagPage = Number(result.page) || 1;
      const rows = result.items || [];
      box.innerHTML = rows.length ? `<p class="hint">共 ${result.total} 条，已人工复核 <span class="review-count">${Number(result.reviewed) || 0}</span> 条。音频为设备固定增益下的原始模型输入（与训练采集同源，不再做峰值归一化）；复核只在 7 天内有效，导出的 wav 以 noise./unknown./wake. 开头，可直接上传 Edge Impulse。</p><label class="hint" style="display:inline-flex;align-items:center;gap:6px;margin-bottom:8px"><input type="checkbox" id="kws-diag-sel-all"> 全选本页</label><div class="table-wrap"><table><thead><tr><th>选择</th><th>接收时间 / 设备</th><th>命中 / 事件ID</th><th>声音信息</th><th>试听</th><th>人工复核</th><th>操作</th></tr></thead><tbody>${rows.map((r) => `<tr><td><input type="checkbox" class="kws-diag-sel" data-diag-sel="${esc(r.name)}"></td><td>${esc(new Date(r.ts).toLocaleString())}<br>${esc(r.deviceId)}</td><td>${esc(r.label)} / ${esc(String(r.conf))}<br>${esc(r.eventId)}<br>${esc(r.firmware)}</td><td>峰值 ${esc(String(r.peak))} / 增益 ${esc(String(r.gain))}<br>${r.playing ? '播放中命中' : '非播放中命中'}</td><td><audio controls preload="none" src="/api/admin/kws/diagnostics/${encodeURIComponent(r.name)}"></audio></td><td>${reviewCellHtml(r.name, r.review)}</td><td><button class="btn small" type="button" data-diag-del="${esc(r.name)}">删除</button></td></tr>`).join('')}</tbody></table></div>${diagPagerHtml(result)}` : '<div class="empty">暂无诊断音频。请按设备开启开关，更新支持诊断的固件，等待关键词命中。</div>';
    } catch (error) { box.textContent = `读取诊断失败：${error.message}`; }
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

    $('kws-hit-start')?.addEventListener('click', async () => {
      const btn = $('kws-hit-start');
      if (btn) { btn.disabled = true; }
      try {
        const label = String($('kws-hit-label')?.value || 'wake');
        await api('/api/admin/kws/hittest/start', { method: 'POST', body: JSON.stringify({ label }) });
        toast('打点已开始，去喊几次唤醒词，喊完点「结束测试」', 'ok');
        await loadKwsHittest();
      } catch (error) { toast(error.message, 'error'); }
      finally { if (btn) btn.disabled = false; }
    });
    $('kws-hit-stop')?.addEventListener('click', async () => {
      try {
        await api('/api/admin/kws/hittest/stop', { method: 'POST', body: JSON.stringify({}) });
        toast('打点已结束，这段窗口内的命中会算作主动唤醒', 'ok');
        await loadKwsHittest();
      } catch (error) { toast(error.message, 'error'); }
    });
    $('kws-hit-clear')?.addEventListener('click', async () => {
      if (!window.confirm('清空所有打点窗口？清空后历史命中将全部算作误触。')) return;
      try {
        await api('/api/admin/kws/hittest/clear', { method: 'POST', body: JSON.stringify({}) });
        kwsHitAnalysis = null;
        const box = $('kws-hit-result'); if (box) box.innerHTML = '';
        toast('打点记录已清空', 'ok');
        await loadKwsHittest();
      } catch (error) { toast(error.message, 'error'); }
    });
    $('kws-hit-analyze')?.addEventListener('click', runKwsHitAnalyze);
    // 清空命中日志：只删 [kws] hit 行，其它日志不动；用于换固件后从零统计误触。
    $('kws-hit-clear-log')?.addEventListener('click', async () => {
      if (!window.confirm('清空全部命中日志记录？\n只删除 [kws] hit 命中行，其它设备日志保留；清空后统计数据归零。此操作不可恢复。')) return;
      const btn = $('kws-hit-clear-log');
      if (btn) btn.disabled = true;
      try {
        const r = await api('/api/admin/kws/hits/clear', { method: 'POST', body: JSON.stringify({}) });
        kwsHitAnalysis = null;
        const box = $('kws-hit-result'); if (box) box.innerHTML = '';
        toast(`已清除 ${Number(r.removed) || 0} 条命中记录`, 'ok');
      } catch (error) { toast(error.message, 'error'); }
      finally { if (btn) btn.disabled = false; }
    });
    $('kws-diag-refresh')?.addEventListener('click', () => loadKwsDiagnostics(kwsDiagPage));
    $('kws-diag-export')?.addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = '/api/admin/kws/diagnostics/export';
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast('已开始下载：文件名以 noise./unknown./wake. 开头，Edge Impulse 多文件上传会按前缀自动归类');
    });
    // 诊断区分页 / 单条删除：与复核 handler 分开，避免打标逻辑混入重载整表的分支。
    $('kws-diag-result')?.addEventListener('click', async (event) => {
      const pg = event.target.closest('[data-diag-page]');
      if (pg) { if (!pg.disabled) await loadKwsDiagnostics(Number(pg.dataset.diagPage)); return; }
      const delBtn = event.target.closest('[data-diag-del]');
      if (!delBtn) return;
      const name = delBtn.dataset.diagDel;
      if (!window.confirm(`确定删除这条诊断音频？\n${name}`)) return;
      delBtn.disabled = true;
      try {
        await api('/api/admin/kws/diagnostics/delete', { method: 'POST', body: JSON.stringify({ names: [name] }) });
        toast('已删除', 'ok');
        await loadKwsDiagnostics(kwsDiagPage);
      } catch (error) { toast(error.message, 'error'); delBtn.disabled = false; }
    });

    // 诊断行内复核：三选一，点已选中的按钮可撤销。
    $('kws-diag-result')?.addEventListener('click', async (event) => {
      if (event.target.closest('#kws-diag-sel-all')) return;
      const btn = event.target.closest('[data-diag-review]');
      if (!btn) return;
      const name = btn.dataset.diagReview;
      const wanted = btn.dataset.review;
      const review = btn.classList.contains('primary') ? '' : wanted; // 点已选中的按钮 = 撤销
      btn.disabled = true;
      try {
        await api('/api/admin/kws/diagnostics/review', {
          method: 'POST', body: JSON.stringify({ name, review }),
        });
        // 局部提交即可，不重新拉整表：页面不闪、不跳滚动，试听播放器也不重置。
        applyReviewState(btn.closest('td'), review);
        const countEl = $('kws-diag-result')?.querySelector('.review-count');
        if (countEl) countEl.textContent = String(Math.max(0, (Number(countEl.textContent) || 0) + (review ? 1 : -1)));
      } catch (error) { toast(error.message, 'error'); btn.disabled = false; }
    });
    // 全选/取消本页
    $('kws-diag-result')?.addEventListener('change', (event) => {
      if (!event.target.closest('#kws-diag-sel-all')) return;
      const checked = !!event.target.checked;
      Array.from(document.querySelectorAll('.kws-diag-sel')).forEach((c) => { c.checked = checked; });
    });
    // 批量删除所选
    $('kws-diag-delete-sel')?.addEventListener('click', async () => {
      const names = Array.from(document.querySelectorAll('.kws-diag-sel:checked')).map((c) => c.dataset.diagSel).filter(Boolean);
      if (!names.length) { toast('先勾选要删除的诊断音频', 'error'); return; }
      if (!window.confirm(`确定删除所选的 ${names.length} 条诊断音频？此操作不可恢复。`)) return;
      const btn = $('kws-diag-delete-sel'); btn.disabled = true;
      try {
        const r = await api('/api/admin/kws/diagnostics/delete', { method: 'POST', body: JSON.stringify({ names }) });
        toast(`已删除 ${Number(r.removed) || 0} 条`, 'ok');
        await loadKwsDiagnostics(kwsDiagPage);
      } catch (error) { toast(error.message, 'error'); }
      finally { btn.disabled = false; }
    });
    // 清空全部诊断音频
    $('kws-diag-clear')?.addEventListener('click', async () => {
      if (!window.confirm('清空全部诊断音频？\n索引和 wav 都会删除，不可恢复。建议先导出已复核样本。')) return;
      const btn = $('kws-diag-clear'); btn.disabled = true;
      try {
        const r = await api('/api/admin/kws/diagnostics/clear', { method: 'POST', body: JSON.stringify({}) });
        kwsDiagPage = 1;
        toast(`已清空 ${Number(r.removed) || 0} 条诊断音频`, 'ok');
        await loadKwsDiagnostics(1);
      } catch (error) { toast(error.message, 'error'); }
      finally { btn.disabled = false; }
    });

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
        if (!words[i]) return;
        if (!window.confirm(`确定删除第 ${i + 1} 项采集词？\n名称：${words[i].name}\n标签 ID：${words[i].id}\n\n仅从采集词表移除，已采的样本不受影响。`)) return;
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
