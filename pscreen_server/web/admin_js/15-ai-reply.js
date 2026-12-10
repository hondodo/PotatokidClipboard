'use strict';

  // 智能应答（AI Reply）：管理 Azure 语音 + DeepSeek 的全局密钥与参数，
  // 查看每台设备最近应答状态。后端在 server/ai_reply.js。

  let aiReplyBound = false;

  const AI_FIELD_IDS = [
    'ai-azure-key', 'ai-azure-region', 'ai-stt-lang', 'ai-tts-voice', 'ai-tts-voice-yue',
    'ai-ds-key', 'ai-ds-url', 'ai-ds-model', 'ai-max-chars', 'ai-max-sent',
    'ai-ctx', 'ai-idle', 'ai-fallback-text', 'ai-system',
  ];

  function aiSet(id, value) {
    const el = $(id);
    if (!el) return;
    if (el.tagName === 'SELECT' && value) {
      const v = String(value);
      // 配置里的音色可能是手填的自定义值：先补进选项，再选中，避免显示成空白
      if (!Array.from(el.options).some((o) => o.value === v)) {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = v + '（自定义）';
        el.insertBefore(opt, el.firstChild);
      }
    }
    el.value = value == null ? '' : String(value);
  }
  function aiVal(id) {
    const el = $(id);
    return el ? el.value.trim() : '';
  }

  async function loadAiReply() {
    try {
      const [cfg, overview] = await Promise.all([
        api('/api/admin/ai-reply/config'),
        api('/api/admin/overview').catch(() => null),
      ]);
      if (!cfg) return;
      const enabled = $('ai-enabled');
      if (enabled) enabled.checked = !!cfg.enabled;
      // 密钥框 value 恒为空（避免误把打码串当成真值存回去），状态只通过 placeholder 表达：
      // 有值 → 显示打码；无值 → 明确写「未配置」，绝不表现为「看起来像没填/空白」。
      const keyHints = { 'ai-azure-key': cfg.azureKey, 'ai-ds-key': cfg.deepseekKey };
      AI_FIELD_IDS.forEach((id) => {
        const el = $(id);
        if (!el) return;
        if (Object.prototype.hasOwnProperty.call(keyHints, id)) {
          el.value = '';
          el.placeholder = keyHints[id]
            ? '已保存：' + keyHints[id] + '（留空不修改）'
            : '未配置，请填写密钥';
        } else {
          aiSet(id, cfg[aiCfgKey(id)]);
        }
      });
      const fbName = $('ai-fallback-name');
      if (fbName) fbName.textContent = cfg.hasFallbackAudio ? '已上传兜底语音' : '未上传兜底语音';
      const status = $('ai-status');
      if (status) status.textContent = cfg.enabled
        ? '已启用 · 普通话 ' + (cfg.ttsVoice || '-') + ' · 粤语 ' + (cfg.ttsVoiceYue || '-')
          + ' · 上限 ' + cfg.maxChars + ' 字 · 上下文 ' + cfg.ctxRounds + ' 轮 · 空闲 ' + cfg.idleTimeoutMin + ' 分钟'
        : '未启用（设备提问会播放兜底语音）';
      await loadAiDeviceStatus(overview);
      await loadAiHistory(overview);
    } catch (error) {
      const status = $('ai-status');
      if (status) status.textContent = '加载失败：' + error.message;
    }
  }

  function aiCfgKey(id) {
    const map = {
      'ai-azure-key': 'azureKey', 'ai-ds-key': 'deepseekKey',
      'ai-azure-region': 'azureRegion', 'ai-stt-lang': 'sttLanguage', 'ai-tts-voice': 'ttsVoice',
      'ai-tts-voice-yue': 'ttsVoiceYue',
      'ai-ds-url': 'deepseekUrl', 'ai-ds-model': 'deepseekModel', 'ai-max-chars': 'maxChars',
      'ai-max-sent': 'maxSentences', 'ai-ctx': 'ctxRounds', 'ai-idle': 'idleTimeoutMin',
      'ai-fallback-text': 'fallbackText', 'ai-system': 'systemPrompt',
    };
    return map[id] || '';
  }

  // 智能应答只支持 ESP 主机：从机（电池机）不做录音/播放，其它类型的设备根本没有提问通道。
  // 后台两张表如果列全部设备，全是「永远 —」的噪音，也容易让人误以为功能坏了。
  function aiEspHosts(overview) {
    const machines = (overview && overview.machines) || [];
    const list = Array.isArray(machines) ? machines : Object.values(machines);
    return list.filter((m) => {
      const id = String(m.id || m.deviceId || '');
      if (!/^esp/i.test(id)) return false;
      const role = m.role || (m.espCfg && m.espCfg.role) || 'master';
      return role !== 'slave';
    });
  }

  async function loadAiDeviceStatus(overview) {
    const tbody = $('ai-dev-body');
    if (!tbody) return;
    const list = aiEspHosts(overview);
    if (!list.length) { tbody.innerHTML = '<tr><td colspan="5" class="empty">暂无 ESP 主机</td></tr>'; return; }
    tbody.innerHTML = '<tr><td colspan="5" class="empty">加载中…</td></tr>';
    const rows = [];
    for (const m of list) {
      const id = m.id || m.deviceId;
      if (!id) continue;
      let st = null;
      try { st = await api('/api/admin/ai-reply/status/' + encodeURIComponent(id)); } catch (_) {}
      const reply = st && st.reply;
      const at = reply && reply.ts ? timeAgo(reply.ts) : '—';
      const desc = reply
        ? (reply.fallback ? '兜底' : reply.count + ' 句') + ' · sid ' + reply.sid
        : '—';
      rows.push(`<tr>
        <td>${esc(m.name || id)}<div class="hint">${esc(id)}</div></td>
        <td>${esc(desc)}</td>
        <td>${st ? esc(st.sessionRounds) : '—'}</td>
        <td>${esc(at)}</td>
        <td><button class="btn small" data-ai-clear="${esc(id)}" type="button">清除</button></td>
      </tr>`);
    }
    tbody.innerHTML = rows.join('') || '<tr><td colspan="5" class="empty">暂无 ESP 主机</td></tr>';
  }

  // 应答历史：设备取走应答后 replies.json 会被清，历史必须单独留痕，
  // 否则后台永远看不到「刚才问了什么、答了什么、有没有声音」。
  async function loadAiHistory(overview) {
    const box = $('ai-history-list');
    if (!box) return;
    const sel = $('ai-history-dev');
    const hosts = aiEspHosts(overview);
    const nameOf = (id) => {
      const m = hosts.find((x) => String(x.id || x.deviceId) === String(id));
      return m ? (m.name || id) : id;
    };
    if (sel) {
      const cur = sel.value;
      sel.innerHTML = '<option value="">全部 ESP 主机</option>'
        + hosts.map((m) => {
          const id = m.id || m.deviceId;
          return `<option value="${esc(id)}">${esc(m.name || id)}</option>`;
        }).join('');
      sel.value = hosts.some((m) => String(m.id || m.deviceId) === cur) ? cur : '';
    }
    const dev = sel ? sel.value : '';
    const q = dev ? '&deviceId=' + encodeURIComponent(dev) : '';
    let data = null;
    try {
      data = await api('/api/admin/ai-reply/history?limit=50' + q);
    } catch (error) {
      box.innerHTML = `<p class="hint">加载失败：${esc(error.message)}</p>`;
      return;
    }
    const items = (data && data.items) || [];
    const cnt = $('ai-history-count');
    if (cnt) cnt.textContent = items.length ? `共 ${data.total} 条，显示 ${items.length} 条` : '暂无记录';
    if (!items.length) {
      box.innerHTML = '<p class="hint">还没有提问记录。先在 ESP 主机上按「提问」说一句。</p>';
      return;
    }
    box.innerHTML = items.map((h) => {
      const when = h.ts ? new Date(h.ts).toLocaleString('zh-CN', { hour12: false }) : '—';
      const badge = h.fallback
        ? `<span style="color:#FF7043">兜底${h.error ? ' · ' + esc(h.error) : ''}</span>`
        : `<span class="hint">${(h.sentences || []).length} 句</span>`;
      // 语言异常（模型混入粤语词被服务端改写）用醒目色标出来，便于回看是否提示词问题
      const warnTag = h.langWarn
        ? `<span style="color:#FF7043"> · ${esc(h.langWarn)}</span>` : '';
      // 回答语言：把「模型原始标记 + 判定后的语种」贴在答案开头，例如
      // （zh-CN 普通话）因为月亮绕着地球转… / （zh-HK 粤语）因为月亮绕住地球转…
      // 无标记时标注「推断」，提醒是粤语特征字兜底判出来的。
      // 标记与判定并排显示：有标记写原始 zh-CN/zh-HK，没标记明确写「无标记 · 推断」，
      // 这样一眼能区分「模型没返回标记」和「判错了」。
      // 判定来源：语音判定=STT 声学自动检测（最可信）；语音+文字=声学判普通话但
      // 转写里多个粤语专用字纠偏；文字推断=没拿到语种、只靠用字；默认=都没信号。
      const srcMap = { stt: '语音判定', 'stt+text': '语音+文字', text: '文字推断', default: '默认' };
      const srcLabel = srcMap[h.langSource] || '';
      const langPrefix = h.lang
        ? `<span class="hint">（${esc(h.lang)} ${h.lang === 'zh-HK' ? '粤语' : '普通话'}`
          // 语音判定时模型标记只是核对项，漏了不影响音色，不必打扰用户
          + `${srcLabel ? ' · ' + srcLabel : ''}`
          + `${h.marked === false && h.langSource !== 'stt' ? ' · 模型漏标记' : ''}）</span>`
        : '';
      // 屏显对照：t=模型原文（繁体/粤语字，用于合成音频），d=设备实际显示的文字
      // （简繁已转换、字库缺字已清理）。两者不同才在下面补一行，方便逐句核对转换。
      // 请求/返回核对区：怀疑模型跑偏时先看这里，而不是猜提示词
      const lr = h.llmReq && typeof h.llmReq === 'object' ? h.llmReq : null;
      const ctxLines = (lr && Array.isArray(lr.ctx) ? lr.ctx : [])
        .map((m) => `[${m.role}] ${m.content}`).join('\n');
      const reqBlock = (lr || h.answerRaw)
        ? `<details style="margin:6px 0 2px">
            <summary class="hint" style="cursor:pointer">发给模型的请求 / 原始返回</summary>
            <div class="hint" style="white-space:pre-wrap;margin-top:4px">【system 尾部】${esc((lr && lr.systemTail) || '（本次未记录）')}</div>
            <div class="hint" style="white-space:pre-wrap;margin-top:4px">【上下文 ${(lr && lr.ctx ? lr.ctx.length : 0)} 条${lr && lr.langSwitched ? ' · 因语言切换已清空' : ''}】\n${esc(ctxLines || '（无）')}</div>
            <div class="hint" style="white-space:pre-wrap;margin-top:4px">【原始返回】${esc(h.answerRaw || '（未记录）')}</div>
          </details>`
        : '';
      const rows = (h.sentences || []).map((s, i) => {
        const raw = String(s.t || '');
        const disp = String(s.d || '');
        const diff = disp && disp !== raw
          ? `<div class="hint" style="margin-top:1px">屏显：${esc(disp)}</div>` : '';
        return `<div style="display:flex;gap:8px;align-items:flex-start;padding:2px 0">
          <button class="btn small" type="button" data-ai-play="${esc(s.u || '')}" ${s.u ? '' : 'disabled'}>▶</button>
          <span class="hint" style="min-width:20px">${i + 1}</span>
          <span style="flex:1">${esc(raw)}${diff}</span></div>`;
      }).join('');
      // 整段对照：答=原文，屏显=设备看到的简体；相同（普通话）就不重复显示
      const wholeDisp = String(h.display || '').trim();
      const wholeDiff = wholeDisp && wholeDisp !== String(h.answer || '').trim()
        ? `<div class="hint" style="margin:0 0 6px">屏显：${esc(wholeDisp)}</div>` : '';
      return `<details style="border:1px solid rgba(128,128,128,.28);border-radius:8px;padding:8px 10px;margin-bottom:8px">
        <summary style="cursor:pointer;display:flex;gap:10px;flex-wrap:wrap;align-items:baseline">
          <span class="hint">${esc(when)}</span>
          <b>${esc(nameOf(h.deviceId))}</b>
          <span>问：${esc(h.question || '（未识别到语音）')}</span>
          ${badge}
          ${warnTag}
        </summary>
        <div style="margin:8px 0 4px"><span class="hint">答：</span>${langPrefix}${esc(h.answer || '')}</div>
        ${wholeDiff}
        ${reqBlock}
        ${rows || '<p class="hint">本次没有分句内容</p>'}
      </details>`;
    }).join('');
  }

  async function aiRefreshHistory() {
    let overview = null;
    try { overview = await api('/api/admin/overview'); } catch (_) {}
    await loadAiHistory(overview);
  }

  async function saveAiConfig() {
    const payload = {
      enabled: !!($('ai-enabled') && $('ai-enabled').checked),
      azureKey: aiVal('ai-azure-key'),
      azureRegion: aiVal('ai-azure-region'),
      sttLanguage: aiVal('ai-stt-lang'),
      ttsVoice: aiVal('ai-tts-voice'),
      ttsVoiceYue: aiVal('ai-tts-voice-yue'),
      deepseekKey: aiVal('ai-ds-key'),
      deepseekUrl: aiVal('ai-ds-url'),
      deepseekModel: aiVal('ai-ds-model'),
      maxChars: Number(aiVal('ai-max-chars')) || 200,
      maxSentences: Number(aiVal('ai-max-sent')) || 8,
      ctxRounds: Number(aiVal('ai-ctx')) || 0,
      idleTimeoutMin: Number(aiVal('ai-idle')) || 10,
      fallbackText: aiVal('ai-fallback-text'),
      systemPrompt: aiVal('ai-system'),
    };
    try {
      await api('/api/admin/ai-reply/config', { method: 'POST', body: JSON.stringify(payload) });
      toast('智能应答配置已保存', 'ok');
      await loadAiReply();
    } catch (error) {
      toast('保存失败：' + error.message, 'err');
    }
  }

  async function uploadAiFallback() {
    const fileEl = $('ai-fallback-file');
    const file = fileEl && fileEl.files && fileEl.files[0];
    if (!file) { toast('请先选择 MP3 文件', 'err'); return; }
    const fd = new FormData();
    fd.append('file', file);
    try {
      const res = await fetch('/api/admin/ai-reply/fallback', { method: 'POST', credentials: 'same-origin', body: fd });
      let data = null;
      try { data = await res.json(); } catch (_) {}
      if (!res.ok || (data && typeof data.code === 'number' && data.code !== 0)) {
        throw new Error((data && data.msg) || '上传失败');
      }
      toast('兜底语音已上传', 'ok');
      await loadAiReply();
    } catch (error) {
      toast('上传失败：' + error.message, 'err');
    }
  }

  function bindAiReplyOnce() {
    if (aiReplyBound) return;
    aiReplyBound = true;
    $('ai-save-btn')?.addEventListener('click', saveAiConfig);
    $('ai-reload-btn')?.addEventListener('click', loadAiReply);
    $('ai-fallback-upload')?.addEventListener('click', uploadAiFallback);
    $('ai-history-reload')?.addEventListener('click', () => { aiRefreshHistory(); });
    $('ai-history-dev')?.addEventListener('change', () => { aiRefreshHistory(); });
    $('ai-history-clear')?.addEventListener('click', async () => {
      const sel = $('ai-history-dev');
      const dev = sel ? sel.value : '';
      if (!window.confirm(dev ? '清空该设备的历史记录？' : '清空全部历史记录？')) return;
      try {
        await api('/api/admin/ai-reply/history/clear' + (dev ? '?deviceId=' + encodeURIComponent(dev) : ''), { method: 'POST' });
        toast('已清空历史', 'ok');
        await aiRefreshHistory();
      } catch (error) {
        toast('清空失败：' + error.message, 'err');
      }
    });
    $('ai-history-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ai-play]');
      if (!btn) return;
      const url = btn.dataset.aiPlay;
      if (!url) return;
      const audio = $('ai-audio');
      if (!audio) return;
      audio.src = url;
      const p = audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => toast('无法播放该音频', 'err'));
    });
    $('ai-dev-body')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-ai-clear]');
      if (!btn) return;
      const id = btn.dataset.aiClear;
      if (!window.confirm('清除设备 ' + id + ' 的最近应答？')) return;
      try {
        await api('/api/admin/ai-reply/clear/' + encodeURIComponent(id), { method: 'POST' });
        toast('已清除', 'ok');
        await loadAiReply();
      } catch (error) {
        toast('清除失败：' + error.message, 'err');
      }
    });
  }
