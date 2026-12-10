'use strict';

  // 智能应答（AI Reply）：管理 Azure 语音 + DeepSeek 的全局密钥与参数，
  // 查看每台设备最近应答状态。后端在 server/ai_reply.js。

  let aiReplyBound = false;

  const AI_FIELD_IDS = [
    'ai-azure-key', 'ai-azure-region', 'ai-stt-lang', 'ai-tts-voice',
    'ai-ds-key', 'ai-ds-url', 'ai-ds-model', 'ai-max-chars', 'ai-max-sent',
    'ai-ctx', 'ai-idle', 'ai-fallback-text', 'ai-system',
  ];

  function aiSet(id, value) {
    const el = $(id);
    if (el) el.value = value == null ? '' : String(value);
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
        ? '已启用 · 音色 ' + (cfg.ttsVoice || '-') + ' · 上限 ' + cfg.maxChars + ' 字 · 上下文 ' + cfg.ctxRounds + ' 轮 · 空闲 ' + cfg.idleTimeoutMin + ' 分钟'
        : '未启用（设备提问会播放兜底语音）';
      await loadAiDeviceStatus(overview);
    } catch (error) {
      const status = $('ai-status');
      if (status) status.textContent = '加载失败：' + error.message;
    }
  }

  function aiCfgKey(id) {
    const map = {
      'ai-azure-key': 'azureKey', 'ai-ds-key': 'deepseekKey',
      'ai-azure-region': 'azureRegion', 'ai-stt-lang': 'sttLanguage', 'ai-tts-voice': 'ttsVoice',
      'ai-ds-url': 'deepseekUrl', 'ai-ds-model': 'deepseekModel', 'ai-max-chars': 'maxChars',
      'ai-max-sent': 'maxSentences', 'ai-ctx': 'ctxRounds', 'ai-idle': 'idleTimeoutMin',
      'ai-fallback-text': 'fallbackText', 'ai-system': 'systemPrompt',
    };
    return map[id] || '';
  }

  async function loadAiDeviceStatus(overview) {
    const tbody = $('ai-dev-body');
    if (!tbody) return;
    const machines = (overview && overview.machines) || [];
    const list = Array.isArray(machines) ? machines : Object.values(machines);
    if (!list.length) { tbody.innerHTML = '<tr><td colspan="5" class="empty">暂无设备</td></tr>'; return; }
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
    tbody.innerHTML = rows.join('') || '<tr><td colspan="5" class="empty">暂无设备</td></tr>';
  }

  async function saveAiConfig() {
    const payload = {
      enabled: !!($('ai-enabled') && $('ai-enabled').checked),
      azureKey: aiVal('ai-azure-key'),
      azureRegion: aiVal('ai-azure-region'),
      sttLanguage: aiVal('ai-stt-lang'),
      ttsVoice: aiVal('ai-tts-voice'),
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
