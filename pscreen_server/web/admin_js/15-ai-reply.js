'use strict';

  // 智能应答（AI Reply）：管理 Azure 语音 + DeepSeek 的全局密钥与参数，
  // 查看每台设备最近应答状态。后端在 server/ai_reply.js。

  let aiReplyBound = false;
  let aiCmdScenes = null;   // 手动控制清单缓存，切设备时不必重复请求

  // 历史卡片里把引擎内部标识翻成短标签，便于一眼看清双引擎对照
  function engineLabel(e) {
    const map = { sdk: 'Azure SDK', rest: 'Azure REST', sensevoice: 'SenseVoice',
      'sensevoice-int8': 'SenseVoice', 'bailian-asr': '百炼 ASR' };
    const s = String(e || '');
    if (map[s]) return map[s];
    if (s.indexOf('sensevoice') === 0) return 'SenseVoice';
    if (s.indexOf('azure') === 0) return 'Azure';
    return s || '未知引擎';
  }

  // 联网检索的核对行：把「是否触发 / 实际发出去的 query / 命中几条 / 耗时 / 是否降级」摊开。
  // query 原文必须显示 —— 家长要能确认「它到底把哪一句话发出去搜了」，
  // 这是隐私护栏里最有效的一条（可观测即约束）。
  function webLine(w) {
    if (!w || typeof w !== 'object') return '（本次未记录）';
    if (w.mode === 'off') return '未开启（联网资料＝关闭）';
    if (!w.used) return '本次提问未触发检索（自动模式下只有命中时效词才搜）';
    // 改写前后都显示：口语直接当 query 往往搜不准（「苹果手机最新版本」会搜到 iOS
    // 系统更新页），看到改写结果才知道这一次是「改写帮上了」还是「改写跑偏了」。
    const rewrite = (w.rawQuery && w.query && w.rawQuery !== w.query)
      ? '原话「' + w.rawQuery + '」→ 改写「' + w.query + '」'
      : (w.query ? 'query「' + w.query + '」' : '');
    return '模式 ' + w.mode + ' · ' + rewrite + (w.rewriteMs ? ' · 改写 ' + w.rewriteMs + 'ms' : '')
      + ' · 命中 ' + (w.hits || 0) + ' 条 · '
      + (w.ms || 0) + 'ms' + (w.cached ? ' · 命中缓存' : '')
      + (w.error ? ' · 降级：' + w.error : '')
      + ' · 注入 ' + (w.injected || 0) + ' 字';
  }

  const AI_FIELD_IDS = [
    'ai-azure-key', 'ai-azure-region', 'ai-stt-lang', 'ai-stt-engine', 'ai-sv-url',
    'ai-tts-voice', 'ai-tts-voice-yue',
    'ai-tts-engine', 'ai-bailian-key', 'ai-bailian-ws', 'ai-bailian-region',
    'ai-bailian-model', 'ai-bailian-voice', 'ai-bailian-voice-yue', 'ai-bailian-yue-hint',
    'ai-llm-provider', 'ai-ds-key', 'ai-ds-url', 'ai-ds-model', 'ai-qwen-model',
    'ai-hy-key', 'ai-hy-url', 'ai-hy-model', 'ai-hy-effort', 'ai-max-chars', 'ai-max-sent',
    'ai-ctx', 'ai-idle', 'ai-fallback-text', 'ai-system', 'ai-query-style', 'ai-cmd-max',
    'ai-llm-timeout', 'ai-catalog-limit', 'ai-web-mode', 'ai-web-url', 'ai-web-timeout', 'ai-web-max', 'ai-web-cache',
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

  let aiWorkspaceReady = false, aiWorkspaceTab = 'history', aiOverview = null;
  let aiConfigLoaded = false, aiConfigDirty = false, aiConfigPending = null;
  let aiHistoryLoaded = false, aiHistorySeq = 0;

  // 移动原表单节点而非复制，保留字段 ID、监听器与未保存草稿。
  function initAiWorkspace() {
    if (aiWorkspaceReady) return;
    aiWorkspaceReady = true;
    const root = $('tab-ai-reply');
    const cards = [...root.children].filter((el) => el.classList.contains('card'));
    const [config, grants, history, status] = cards;
    config.id = 'ai-work-config'; grants.id = 'ai-work-host'; history.id = 'ai-work-history';
    const nav = document.createElement('nav');
    nav.className = 'ai-work-nav'; nav.setAttribute('aria-label', '智能应答任务');
    nav.innerHTML = [['history', '应答历史'], ['test', '测试台'], ['host', '主机设置与授权'], ['config', '全局配置']]
      .map(([id, name]) => `<button type="button" class="btn" data-ai-work="${id}" aria-pressed="false">${name}</button>`).join('');
    root.querySelector('.panel-head').after(nav);
    const test = document.createElement('div'); test.id = 'ai-work-test'; test.className = 'card';
    test.innerHTML = '<h3>测试台</h3><p class="hint">使用已保存的配置与授权。仅解析不操作设备；真实执行与远程开麦需要确认。</p>';
    root.append(test);
    const remote = $('ai-test-btn').parentElement;
    const streamDetails = $('ai-ask-input')?.closest('details');
    const testHost = $('ai-test-dev');
    const hostBar = document.createElement('div'); hostBar.className = 'ai-work-toolbar';
    const hostLabel = document.createElement('label'); hostLabel.textContent = '测试主机';
    hostLabel.append(testHost); hostBar.append(hostLabel); test.append(hostBar);
    const textDetails = $('ai-text-test-input').closest('details');
    const textPanel = document.createElement('section'); textPanel.className = 'ai-test-text';
    [...textDetails.children].forEach((el) => { if (el.tagName !== 'SUMMARY') textPanel.append(el); });
    textDetails.remove(); test.append(textPanel, remote);
    // oled-9.39：留言录音测试与远程录音提问同在测试台，单独搬运整块。
    const msgRecGroup = $('ai-msg-rec-group');
    if (msgRecGroup) test.append(msgRecGroup);
    // oled-9.79：回声消除远程拨打测试同在测试台，单独搬运整块（不新增 .card，保持四分区解构顺序）。
    const callGroup = $('esp-call-test-group');
    if (callGroup) test.append(callGroup);
    if (streamDetails) test.append(streamDetails);
    const testHint = textPanel.querySelector('p.hint');
    if (testHint) testHint.textContent = '使用所选测试主机已保存的授权；默认仅解析，不操作设备、不合成语音、不下发 ESP。真实执行需再次确认，测试结果 5 分钟有效且只能执行一次。';
    const jump = document.createElement('button'); jump.type = 'button'; jump.className = 'btn';
    jump.textContent = '查看测试主机历史'; jump.onclick = async () => {
      await ensureAiOverview(); $('ai-history-dev').value = testHost.value;
      aiHistoryLoaded = false; switchAiWorkspace('history');
    }; test.append(jump);
    const follow = $('ai-followup-panel'); follow.id = 'ai-followup-panel';
    const followPanel = document.createElement('div'); followPanel.id = 'ai-cmd-panel-followup';
    followPanel.hidden = true; followPanel.append(follow); grants.append(followPanel);
    $('ai-cmd-tabs').insertAdjacentHTML('afterbegin', '<button type="button" class="btn small" data-ai-tab="followup" role="tab" aria-selected="false">连续问答</button>');
    const statusPanel = document.createElement('div'); statusPanel.id = 'ai-cmd-panel-status'; statusPanel.hidden = true;
    const refreshStatus = document.createElement('button'); refreshStatus.type = 'button'; refreshStatus.className = 'btn';
    refreshStatus.textContent = '刷新设备应答状态'; refreshStatus.onclick = () => loadAiDeviceStatus(aiOverview);
    statusPanel.append(refreshStatus, status); grants.append(statusPanel);
    $('ai-cmd-tabs').insertAdjacentHTML('beforeend', '<button type="button" class="btn small" data-ai-tab="status" role="tab" aria-selected="false">设备应答状态</button>');
    $('ai-cmd-save').textContent = '保存主机设置与授权';
    const sceneTools = document.createElement('div'); sceneTools.className = 'ai-work-toolbar';
    sceneTools.innerHTML = '<input id="ai-scene-search" aria-label="搜索手动控制" placeholder="搜索手动控制"><button type="button" class="btn" data-scene-select="yes">全选筛选结果</button><button type="button" class="btn" data-scene-select="no">取消筛选结果选择</button>';
    $('ai-cmd-scenes').before(sceneTools);
    sceneTools.addEventListener('input', () => {
      const query = $('ai-scene-search').value.trim().toLowerCase();
      $('ai-cmd-scenes').querySelectorAll('label').forEach((label) => { label.hidden = !label.textContent.toLowerCase().includes(query); });
    });
    sceneTools.addEventListener('click', (event) => {
      const button = event.target.closest('[data-scene-select]'); if (!button) return;
      $('ai-cmd-scenes').querySelectorAll('label:not([hidden]) input').forEach((input) => { input.checked = button.dataset.sceneSelect === 'yes'; });
      aiCmdMarkDirty();
    });
    const saveRow = $('ai-save-btn').parentElement; saveRow.className = 'ai-work-save';
    $('ai-save-btn').textContent = '保存全部全局配置';
    const configBody = document.createElement('div'); configBody.className = 'ai-config-layout';
    const configNav = document.createElement('nav'); configNav.className = 'ai-config-nav'; configNav.setAttribute('aria-label', '配置分类');
    const configContent = document.createElement('div'); configContent.className = 'ai-config-content';
    configBody.append(configNav, configContent);
    const groups = [
      ['基础与回答', ['ai-enabled', 'ai-cmd-enabled', 'ai-cmd-max', 'ai-max-chars', 'ai-max-sent', 'ai-ctx', 'ai-idle', 'ai-llm-timeout', 'ai-catalog-limit']],
      ['语音识别', ['ai-stt-engine', 'ai-stt-lang', 'ai-sv-url']],
      ['语音合成', ['ai-tts-engine', 'ai-tts-voice', 'ai-tts-voice-yue', 'ai-bailian-model', 'ai-bailian-voice', 'ai-bailian-voice-yue', 'ai-bailian-yue-hint']],
      ['服务连接', ['ai-llm-provider', 'ai-azure-key', 'ai-azure-region', 'ai-bailian-key', 'ai-bailian-ws', 'ai-bailian-region', 'ai-ds-key', 'ai-ds-url', 'ai-ds-model', 'ai-qwen-model',
        'ai-hy-key', 'ai-hy-url', 'ai-hy-model', 'ai-hy-effort']],
      ['联网与提示词', ['ai-web-mode', 'ai-web-timeout', 'ai-web-max', 'ai-web-cache', 'ai-web-rewrite', 'ai-web-url', 'ai-system', 'ai-query-style']],
      ['失败兜底', ['ai-fallback-text', 'ai-fallback-file']],
    ];
    const oldWebBox = $('ai-web-mode').parentElement.parentElement;
    groups.forEach(([title, ids], index) => {
      const panel = document.createElement('section'); panel.hidden = index !== 0; panel.className = 'ai-config-group';
      const heading = document.createElement('h3'); heading.textContent = title; panel.append(heading);
      const appendField = (target, id) => {
        const field = $(id); let label = field.closest('label');
        if (!label) { label = document.createElement('label'); label.textContent = '联网资料策略'; label.append(field); }
        const hint = label.nextElementSibling;
        target.append(label);
        if (hint?.classList.contains('hint') && !hint.querySelector('input,select,textarea')) target.append(hint);
      };
      if (index === 3) {
        const providerCards = [
          ['文本模型选择', ['ai-llm-provider']],
          ['Azure 语音服务', ['ai-azure-key', 'ai-azure-region']],
          ['阿里云百炼（Qwen 文本 / ASR / TTS 共用）', ['ai-bailian-key', 'ai-bailian-ws', 'ai-bailian-region', 'ai-qwen-model']],
          ['DeepSeek 文本模型', ['ai-ds-key', 'ai-ds-url', 'ai-ds-model']],
          ['腾讯混元 Hy4.1 flash（TokenHub）', ['ai-hy-key', 'ai-hy-url', 'ai-hy-model', 'ai-hy-effort']],
        ];
        providerCards.forEach(([name, fields]) => {
          const card = document.createElement('div'); card.className = 'ai-provider-card';
          const titleEl = document.createElement('h4'); titleEl.textContent = name; card.append(titleEl);
          fields.forEach((id) => appendField(card, id));
          panel.append(card);
        });
      } else {
        ids.forEach((id) => appendField(panel, id));
      }
      if (index === 4) { const privacy = oldWebBox.querySelector('p.hint'); if (privacy) panel.append(privacy); }
      if (index === 5) panel.append($('ai-fallback-name'), $('ai-fallback-upload'));
      configContent.append(panel);
      const button = document.createElement('button'); button.type = 'button'; button.className = 'btn';
      button.textContent = title; button.setAttribute('aria-pressed', String(index === 0));
      button.onclick = () => {
        [...configContent.children].forEach((el) => { el.hidden = el !== panel; });
        [...configNav.children].forEach((el) => el.setAttribute('aria-pressed', String(el === button)));
      }; configNav.append(button);
    });
    config.replaceChildren(configBody, saveRow);
    config.addEventListener('input', () => { aiConfigDirty = true; $('ai-save-btn').textContent = '保存全部全局配置 · 未保存'; });
    nav.addEventListener('click', (event) => { const button = event.target.closest('[data-ai-work]'); if (button) switchAiWorkspace(button.dataset.aiWork); });
    const head = root.querySelector('.panel-head');
    [...head.querySelectorAll('p:not(#ai-status)')].forEach((el) => { el.hidden = true; });
    $('ai-reload-btn').textContent = '刷新当前分区';
    $('ai-history-clear').textContent = '清空全部历史';
    $('ai-history-dev').addEventListener('change', () => {
      $('ai-history-clear').textContent = $('ai-history-dev').value ? '清空该主机历史' : '清空全部历史';
    });
    for (const id of ['history', 'test', 'host', 'config']) $('ai-work-' + id).hidden = id !== aiWorkspaceTab;
  }

  function llmProviderName(provider) {
    return provider === 'qwen' ? 'Qwen' : provider === 'hy' ? '腾讯混元'
      : provider === 'deepseek' ? 'DeepSeek' : (provider || '未知模型');
  }
  function llmLabel(provider, model) {
    return llmProviderName(provider) + (model ? '（' + model + '）' : '');
  }
  function aiLlmInfo(cfg) {
    const provider = cfg.llmProvider === 'qwen' ? 'qwen' : cfg.llmProvider === 'hy' ? 'hy' : 'deepseek';
    const model = provider === 'qwen' ? (cfg.qwenModel || 'qwen-flash')
      : provider === 'hy' ? (cfg.hyModel || 'hy4-flash') : (cfg.deepseekModel || 'deepseek-chat');
    return { provider, name: llmProviderName(provider), model };
  }
  function aiCurrentLlmInfo() {
    const provider = $('ai-llm-provider')?.value === 'qwen' ? 'qwen'
      : $('ai-llm-provider')?.value === 'hy' ? 'hy' : 'deepseek';
    const model = provider === 'qwen' ? (aiVal('ai-qwen-model') || 'qwen-flash')
      : provider === 'hy' ? (aiVal('ai-hy-model') || 'hy4-flash')
      : (aiVal('ai-ds-model') || 'deepseek-chat');
    return { provider, name: llmProviderName(provider), model };
  }

  let aiLoadedProvider = 'deepseek', aiLoadedModel = 'deepseek-chat';
  let aiOverviewPending = null;
  async function ensureAiOverview() {
    if (aiOverview) return aiOverview;
    if (!aiOverviewPending) aiOverviewPending = api('/api/admin/overview').then((value) => {
      aiOverview = value;
      const options = aiEspHosts(value).map((m) => `<option value="${esc(m.id || m.deviceId)}">${esc(m.name || m.id || m.deviceId)}</option>`).join('');
      $('ai-history-dev').innerHTML = '<option value="">全部 ESP 主机</option>' + options;
      $('ai-test-dev').innerHTML = '<option value="">选择测试主机</option>' + options;
      return value;
    }).finally(() => { aiOverviewPending = null; });
    return aiOverviewPending;
  }

  async function switchAiWorkspace(tab, refresh = false) {
    aiWorkspaceTab = tab;
    for (const id of ['history', 'test', 'host', 'config']) $('ai-work-' + id).hidden = id !== tab;
    document.querySelectorAll('[data-ai-work]').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.aiWork === tab));
      button.classList.toggle('primary', button.dataset.aiWork === tab);
    });
    try {
      if (tab === 'config') {
        if (refresh && aiConfigDirty && !confirm('放弃未保存的全局配置并重新加载？')) return;
        if (!aiConfigLoaded || refresh) await loadAiConfig();
      } else {
        if (tab === 'test' && !aiConfigLoaded) await loadAiConfig();
        const overview = await ensureAiOverview();
        if (tab === 'history' && (!aiHistoryLoaded || refresh)) await loadAiHistory(overview);
        if (tab === 'host') {
          // 手动控制清单可能在「智能」页被新增/编辑/删除，回到授权页必须重新拉取，
          // 不能沿用 aiCmdScenes 旧缓存，否则勾选列表和「已授权 N 个」都是旧数据。
          // 仅当授权页有未保存勾选时保留现场，避免切换页签丢掉用户改动；手动刷新会二次确认后重载。
          if (!aiCmdDirty) await loadAiCommandEditor(overview);
          else if (refresh && confirm('授权页有未保存的变更，重新加载会放弃这些变更，是否继续？')) {
            aiCmdDirty = false;
            if ($('ai-cmd-status')) $('ai-cmd-status').style.cssText = '';
            await loadAiCommandEditor(overview);
          }
        }
      }
    } catch (error) { toast('加载失败：' + error.message, 'err'); }
  }

  async function loadAiReply() {
    initAiWorkspace();
    return switchAiWorkspace(aiWorkspaceTab);
  }

  async function loadAiConfig() {
    if (aiConfigPending) return aiConfigPending;
    aiConfigPending = fetchAiConfig().finally(() => { aiConfigPending = null; });
    return aiConfigPending;
  }
  async function fetchAiConfig() {
    $('ai-work-config').inert = true;
    try {
      const cfg = await api('/api/admin/ai-reply/config');
      if (!cfg) return;
      const enabled = $('ai-enabled');
      if (enabled) enabled.checked = !!cfg.enabled;
      const cmdEnabled = $('ai-cmd-enabled');
      if (cmdEnabled) cmdEnabled.checked = !!cfg.cmdEnabled;
      // 改写开关默认开：老配置里没有这个字段时也要显示成勾选，和 normalizeConfig 的默认保持一致。
      const webRewrite = $('ai-web-rewrite');
      if (webRewrite) webRewrite.checked = cfg.webSearchRewrite !== false;
      // 密钥框 value 恒为空（避免误把打码串当成真值存回去），状态只通过 placeholder 表达：
      // 有值 → 显示打码；无值 → 明确写「未配置」，绝不表现为「看起来像没填/空白」。
      const keyHints = {
        'ai-azure-key': cfg.azureKey, 'ai-ds-key': cfg.deepseekKey,
        'ai-bailian-key': cfg.bailianKey, 'ai-hy-key': cfg.hyKey,
      };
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
      const sttEngineLabel = { azure: 'Azure', sensevoice: 'SenseVoice', both: '双引擎对照', bailian: '百炼 ASR' }[cfg.sttEngine] || 'Azure';
      const ttsEngineLabel = { azure: 'Azure', bailian: '百炼' }[cfg.ttsEngine] || 'Azure';
      const ttsDetail = (cfg.ttsEngine || 'azure') === 'bailian'
        ? ' · 音色 ' + (cfg.bailianVoice || '-') + '/' + (cfg.bailianVoiceYue || '-')
          + ' · 模型 ' + (cfg.bailianModel || '-') + (cfg.bailianWorkspaceId ? ' · 空间已填' : ' · 空间未填')
        : ' · 普通话 ' + (cfg.ttsVoice || '-') + ' · 粤语 ' + (cfg.ttsVoiceYue || '-');
      const loadedLlm = aiLlmInfo(cfg);
      aiLoadedProvider = loadedLlm.provider;
      aiLoadedModel = loadedLlm.model;
      const llmDetail = ' · 文本模型 ' + llmLabel(aiLoadedProvider, aiLoadedModel);
      const webModeLabel = { off: '关', auto: '自动搜', always: '总是搜' }[cfg.webSearchMode] || '关';
      if (status) status.textContent = cfg.enabled
        ? '已启用 · STT ' + sttEngineLabel + ' · TTS ' + ttsEngineLabel + ttsDetail
          + ' · 上限 ' + cfg.maxChars + ' 字 · 上下文 ' + cfg.ctxRounds + ' 轮 · 空闲 ' + cfg.idleTimeoutMin + ' 分钟'
          + ' · 指令控制 ' + (cfg.cmdEnabled ? '开' : '关')
          + ' · 联网资料 ' + webModeLabel + (cfg.webSearchMode !== 'off'
            ? '（超时 ' + cfg.webSearchTimeoutMs + 'ms · ' + cfg.webSearchMaxResults + ' 条 · 缓存 '
              + cfg.webSearchCacheMin + ' 分钟）' : '')
          + llmDetail
          + ' · 模型上限 ' + cfg.llmTimeoutMs + 'ms'
        : '未启用（设备提问会播放兜底语音）';
      aiConfigLoaded = true;
      aiConfigDirty = false;
      $('ai-save-btn').textContent = '保存全部全局配置';
    } catch (error) {
      const status = $('ai-status');
      if (status) status.textContent = '加载失败：' + error.message;
    } finally {
      $('ai-work-config').inert = !aiConfigLoaded;
    }
  }

  function aiCfgKey(id) {
    const map = {
      'ai-azure-key': 'azureKey', 'ai-ds-key': 'deepseekKey',
      'ai-llm-provider': 'llmProvider',
      'ai-azure-region': 'azureRegion', 'ai-stt-lang': 'sttLanguage',
      'ai-stt-engine': 'sttEngine', 'ai-sv-url': 'sensevoiceUrl',
      'ai-tts-voice': 'ttsVoice', 'ai-tts-voice-yue': 'ttsVoiceYue',
      'ai-tts-engine': 'ttsEngine', 'ai-bailian-key': 'bailianKey', 'ai-bailian-ws': 'bailianWorkspaceId',
      'ai-bailian-region': 'bailianRegion', 'ai-bailian-model': 'bailianModel',
      'ai-bailian-voice': 'bailianVoice', 'ai-bailian-voice-yue': 'bailianVoiceYue',
      'ai-bailian-yue-hint': 'bailianYueHint',
      'ai-ds-url': 'deepseekUrl', 'ai-ds-model': 'deepseekModel',
      'ai-qwen-model': 'qwenModel',
      'ai-hy-key': 'hyKey', 'ai-hy-url': 'hyUrl', 'ai-hy-model': 'hyModel',
      'ai-hy-effort': 'hyReasoningEffort', 'ai-max-chars': 'maxChars',
      'ai-max-sent': 'maxPages', 'ai-ctx': 'ctxRounds', 'ai-idle': 'idleTimeoutMin',
      'ai-fallback-text': 'fallbackText', 'ai-system': 'systemPrompt',
      'ai-query-style': 'queryStylePrompt',
      'ai-cmd-max': 'cmdMaxActions',
      'ai-llm-timeout': 'llmTimeoutMs', 'ai-catalog-limit': 'catalogLookupLimit',
      'ai-web-mode': 'webSearchMode', 'ai-web-url': 'webSearchUrl',
      'ai-web-timeout': 'webSearchTimeoutMs', 'ai-web-max': 'webSearchMaxResults',
      'ai-web-cache': 'webSearchCacheMin',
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

  let aiWaItems = [], aiWaGrants = new Map(), aiWaDevice = '';
  let aiCmdDirty = false, aiCmdLoadedId = '', aiCmdLoadSeq = 0;
  let aiCmdActiveTab = 'scenes';
  function syncAiCmdSaveButton() {
    const button = $('ai-cmd-save');
    if (!button) return;
    const music = aiCmdActiveTab === 'music';
    button.textContent = music ? '保存音乐授权' : '保存主机设置与授权';
    button.dataset.scope = music ? 'music' : 'settings';
  }
  function aiCmdMarkDirty() {
    aiCmdDirty = true;
    const status = $('ai-cmd-status');
    if (status) {
      status.textContent = '有未保存的授权变更，请点击保存';
      status.style.cssText = 'color:#ff7043;background:rgba(255,112,67,.14);border:1px solid rgba(255,112,67,.45);font-weight:700;font-size:14px;padding:6px 10px;border-radius:6px;line-height:1.5';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
    }
  }
  function aiWaRender() {
    const home = $('ai-wa-home')?.value || '', room = $('ai-wa-room')?.value || '';
    const type = $('ai-wa-type')?.value || '', q = ($('ai-wa-search')?.value || '').trim().toLowerCase();
    const only = $('ai-wa-only')?.checked;
    const filtered = aiWaItems.filter((w) => (!home || w.home === home) && (!room || w.room === room)
      && (!type || w.typeKey === type) && (!only || aiWaGrants.has(w.id))
      && (!q || [w.deviceName, w.name, w.home, w.room].join(' ').toLowerCase().includes(q)));
    const devices = [...new Map(filtered.map((w) => [w.deviceId, w])).values()];
    if (!devices.some((w) => w.deviceId === aiWaDevice)) aiWaDevice = devices[0]?.deviceId || '';
    $('ai-wa-devices').innerHTML = devices.map((w) => {
      const count = aiWaItems.filter((x) => x.deviceId === w.deviceId && aiWaGrants.has(x.id)).length;
      return `<button type="button" class="btn ${w.deviceId === aiWaDevice ? 'primary' : ''}" data-wa-device="${esc(w.deviceId)}" style="display:block;width:100%;text-align:left;margin-bottom:6px">${esc(w.deviceName)}<br><small>${esc([w.home, w.room, w.typeName].filter(Boolean).join(' / '))} · 已选 ${count}</small></button>`;
    }).join('') || '<p class="hint">没有符合筛选的设备能力。</p>';
    $('ai-wa-actions').innerHTML = filtered.filter((w) => w.deviceId === aiWaDevice).map((w) => {
      const grant = aiWaGrants.get(w.id);
      const changed = grant && grant.fingerprint !== w.fingerprint;
      const status = !w.available ? w.reason : changed ? '定义已变更，待重新确认' : '可用';
      return `<div style="padding:10px 0;border-bottom:1px solid var(--border)"><label style="display:flex;align-items:flex-start;justify-content:flex-start;gap:8px;color:var(--text);cursor:pointer"><input style="flex:0 0 16px;width:16px;height:16px;margin:2px 0 0" type="checkbox" data-wa-id="${esc(w.id)}" ${grant ? 'checked' : ''} ${!w.available && !grant ? 'disabled' : ''}><span style="min-width:0;overflow-wrap:anywhere">${esc(w.name)} <small class="hint">[${w.class === 'state' ? '状态·只读' : w.class === 'attr' ? '属性·只读' : '动作·控制'}]</small></span></label>
        <div style="margin-left:24px"><div class="hint">${esc(status)}</div>
        ${changed && w.available ? `<button type="button" class="btn small" data-wa-reconfirm="${esc(w.id)}">确认新定义</button>` : ''}
        <details><summary class="hint">${w.class === 'action' ? '执行详情' : '读取详情'}</summary><div class="hint">${esc(w.entityId || '无唯一匹配')}<br>${w.class === 'action' ? esc(w.op) + ' · 固定参数：' + esc(w.param || '无') : w.class === 'attr' ? '读取属性：' + esc(w.attr) : '读取实体状态 state'}</div></details></div></div>`;
    }).join('') || '<p class="hint">选择左侧设备查看动作。</p>';
    const ids = new Set(aiWaItems.map((w) => w.id));
    $('ai-wa-invalid').innerHTML = [...aiWaGrants.values()].filter((g) => !ids.has(g.id)).map((g) =>
      `<div class="hint">已失效授权：${esc(g.deviceId)} / ${esc(g.typeKey)} / ${esc(g.wrapperId)} <button type="button" class="btn small" data-wa-remove="${esc(g.id)}">移除</button></div>`).join('');
  }
  function aiWaInitFilters() {
    for (const [id, field, label] of [['ai-wa-home', 'home', '全部家'], ['ai-wa-room', 'room', '全部房间'], ['ai-wa-type', 'typeKey', '全部类型']]) {
      const values = [...new Set(aiWaItems.map((w) => w[field]).filter(Boolean))];
      $(id).innerHTML = `<option value="">${label}</option>` + values.map((v) => `<option value="${esc(v)}">${esc(field === 'typeKey' ? aiWaItems.find((w) => w.typeKey === v).typeName : v)}</option>`).join('');
    }
  }

  // ---------- 语音指令白名单 ----------
  // 只允许勾选「手动控制」：自动场景有触发条件，不适合被一句话直接执行。
  async function loadAiCommandEditor(overview) {
    const sel = $('ai-cmd-dev');
    if (!sel) return;
    if (aiCmdDirty) return;
    const hosts = aiEspHosts(overview);
    const cur = sel.value;
    sel.innerHTML = '<option value="">选择 ESP 主机</option>' + hosts.map((m) => {
      const id = m.id || m.deviceId;
      return `<option value="${esc(id)}">${esc(m.name || id)}</option>`;
    }).join('');
    sel.value = hosts.some((m) => String(m.id || m.deviceId) === cur) ? cur : '';
    // 默认选中第一台主机：场景清单是全局的，但白名单按设备保存，
    // 不预选会让用户以为「手动控制没显示」。
    if (!sel.value && hosts.length) sel.value = String(hosts[0].id || hosts[0].deviceId);
    aiCmdScenes = null;
    if (sel.value) await loadAiDeviceCommands();
    else {
      const box = $('ai-cmd-scenes');
      if (box) {
        box.innerHTML = hosts.length
          ? '<span class="hint">先选择上面的设备，再勾选允许执行的手动控制。</span>'
          : '<span class="hint">暂无 ESP 主机，请先在「ESP 设备」里添加一台主机。</span>';
      }
      const reads = $('ai-cmd-reads');
      if (reads) reads.value = '';
      const status = $('ai-cmd-status');
      if (status) status.textContent = hosts.length ? '先选择设备' : '暂无 ESP 主机';
    }
  }

  async function loadAiDeviceCommands() {
    const sel = $('ai-cmd-dev');
    const id = sel ? sel.value : '';
    const status = $('ai-cmd-status');
    if (!id) {
      const box = $('ai-cmd-scenes');
      if (box) box.innerHTML = '<span class="hint">先选择上面的设备，再勾选允许执行的手动控制。</span>';
      const reads = $('ai-cmd-reads');
      if (reads) reads.value = '';
      if (status) status.textContent = '先选择设备';
      return;
    }
    const seq = ++aiCmdLoadSeq;
    if ($('ai-cmd-save')) $('ai-cmd-save').disabled = true;
    for (const name of ['scenes', 'wrappers', 'reads', 'followup']) $('ai-cmd-panel-' + name).inert = true;
    if (status) status.textContent = '加载中…';
    try {
      const [allow, sceneData, wrapperData] = await Promise.all([
        api('/api/admin/ai-reply/commands/' + encodeURIComponent(id)),
        aiCmdScenes ? Promise.resolve(aiCmdScenes) : api('/api/admin/scenes'),
        api('/api/admin/ai-reply/wrapper-actions'),
      ]);
      if (seq !== aiCmdLoadSeq || sel.value !== id) return;
      aiWaItems = wrapperData.items || [];
      aiWaGrants = new Map((allow.wrapperActions || []).map((g) => [g.id, g]));
      const followup = allow.followup || {};
      $('ai-followup-enabled').checked = followup.enabled === true;
      $('ai-followup-strategy').value = followup.strategy || 'model';
      $('ai-followup-turns').value = followup.maxTurns || 3;
      $('ai-followup-delay').value = followup.delayMs || 500;
      aiCmdLoadedId = id;
      aiCmdDirty = false;
      if ($('ai-cmd-status')) $('ai-cmd-status').style.cssText = '';
      aiWaInitFilters();
      aiWaRender();
      $('ai-cmd-save').disabled = false;
      for (const name of ['scenes', 'wrappers', 'reads', 'followup']) $('ai-cmd-panel-' + name).inert = false;
      if (!aiCmdScenes) aiCmdScenes = (sceneData && sceneData.scenes) || [];
      const manual = aiCmdScenes.filter((s) => s && s.kind === 'manual');
      const allowed = new Set((allow && allow.scenes) || []);
      renderAiCmdScenes(manual, allowed);
      // 已删除场景的旧授权 id 仍在白名单里，但界面只展示现存的手动控制；
      // 计数按现存清单交集算，避免「已授权 N 个」和勾选项数量对不上。
      const grantedCount = manual.filter((s) => allowed.has(s.id)).length;
      const readsEl = $('ai-cmd-reads');
      if (readsEl) {
        readsEl.value = ((allow && allow.reads) || [])
          .map((r) => [r.entityId, r.name, r.attr].filter(Boolean).join(' ')).join('\n');
      }
      if (status) {
        status.textContent = `已授权 ${grantedCount} 个手动控制 · ${aiWaGrants.size} 个设备能力 · ${((allow && allow.reads) || []).length} 个状态`;
      }
    } catch (error) {
      if (seq !== aiCmdLoadSeq) return;
      if (status) status.textContent = '加载失败，禁止保存以免覆盖授权：' + error.message;
      $('ai-wa-actions').textContent = '动作目录加载失败，请刷新后重试。';
    }
  }

  function renderAiCmdScenes(list, allowed) {
    const box = $('ai-cmd-scenes');
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<span class="hint">还没有手动控制。先到「智能」页创建一个，或把已有场景设为手动控制。</span>';
      return;
    }
    box.innerHTML = '<div class="hint" style="margin-bottom:4px">勾选允许该设备执行的手动控制：</div>'
      + list.map((s) => {
        // 只显示动作数量，完整动作清单放进 title（悬停可看），避免一屏塞满长实体 id
        const n = Array.isArray(s.actionTexts) ? s.actionTexts.length : 0;
        const desc = n ? ` · ${n} 个动作` : '';
        const title = n ? esc(s.actionTexts.join('、')) : '';
        return `<label style="display:flex;gap:6px;align-items:flex-start;margin:3px 0">
          <input type="checkbox" data-ai-cmd-scene="${esc(s.id)}"${allowed.has(s.id) ? ' checked' : ''}>
          <span title="${title}">${esc(s.name || s.id)}<span class="hint">${desc}</span></span>
        </label>`;
      }).join('');
  }

  async function saveAiDeviceCommands() {
    const sel = $('ai-cmd-dev');
    const id = sel ? sel.value : '';
    if (!id || id !== aiCmdLoadedId) { toast('请等待当前主机授权加载完成', 'err'); return; }
    const scenes = Array.from(document.querySelectorAll('[data-ai-cmd-scene]:checked'))
      .map((el) => el.dataset.aiCmdScene);
    const reads = [];
    const text = ($('ai-cmd-reads') && $('ai-cmd-reads').value) || '';
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      // 格式：实体 id 名称 [属性]；名称只取一个词，属性可省略
      const m = s.match(/^([a-z_]+\.[a-z0-9_]+)\s+(\S+)(?:\s+(\S+))?$/i);
      if (!m) { toast('状态读取格式错误：' + s, 'err'); return; }
      reads.push({ entityId: m[1], name: m[2], attr: m[3] || '' });
    }
    const saveButton = $('ai-cmd-save'), hostSelect = $('ai-cmd-dev');
    saveButton.disabled = true; hostSelect.disabled = true;
    for (const name of ['scenes', 'wrappers', 'reads', 'followup']) $('ai-cmd-panel-' + name).inert = true;
    try {
      const saved = await api('/api/admin/ai-reply/commands/' + encodeURIComponent(id), {
        method: 'POST', body: JSON.stringify({ scenes, reads, wrapperActions: [...aiWaGrants.values()],
          followup: { enabled: $('ai-followup-enabled').checked, strategy: $('ai-followup-strategy').value,
            maxTurns: Number($('ai-followup-turns').value), delayMs: Number($('ai-followup-delay').value) } }),
      });
      aiCmdDirty = false;
      if ($('ai-cmd-status')) $('ai-cmd-status').style.cssText = '';
      aiWaGrants = new Map((saved.wrapperActions || []).map((g) => [g.id, g]));
      aiWaRender();
      toast('语音指令白名单已保存', 'ok');
      const status = $('ai-cmd-status');
      if (status) {
        status.textContent = `已授权 ${((saved && saved.scenes) || []).length} 个手动控制 · ${aiWaGrants.size} 个设备能力 · ${((saved && saved.reads) || []).length} 个状态`;
      }
    } catch (error) {
      toast('保存失败：' + error.message, 'err');
    } finally {
      saveButton.disabled = false; hostSelect.disabled = false;
      for (const name of ['scenes', 'wrappers', 'reads', 'followup']) $('ai-cmd-panel-' + name).inert = false;
    }
  }

  async function loadAiDeviceStatus(overview) {
    const tbody = $('ai-dev-body');
    if (!tbody) return;
    const list = aiEspHosts(overview);
    if (!list.length) { tbody.innerHTML = '<tr><td colspan="5" class="empty">暂无 ESP 主机</td></tr>'; return; }
    tbody.innerHTML = '<tr><td colspan="5" class="empty">加载中…</td></tr>';
    const rows = new Array(list.length);
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
      const index = next++;
      const m = list[index];
      const id = m.id || m.deviceId;
      if (!id) continue;
      let st = null;
      try { st = await api('/api/admin/ai-reply/status/' + encodeURIComponent(id)); } catch (_) {}
      const reply = st && st.reply;
      const at = reply && reply.ts ? timeAgo(reply.ts) : '—';
      const desc = reply
        ? (reply.fallback ? '兜底' : reply.count + ' 句') + ' · sid ' + reply.sid
        : '—';
      rows[index] = `<tr>
        <td>${esc(m.name || id)}<div class="hint">${esc(id)}</div></td>
        <td>${esc(desc)}</td>
        <td>${st ? esc(st.sessionRounds) : '—'}</td>
        <td>${esc(at)}</td>
        <td><button class="btn small" data-ai-clear="${esc(id)}" type="button">清除</button></td>
      </tr>`;
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker));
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
    const seq = ++aiHistorySeq;
    const dev = sel ? sel.value : '';
    const q = dev ? '&deviceId=' + encodeURIComponent(dev) : '';
    let data = null;
    try {
      data = await api('/api/admin/ai-reply/history?limit=50' + q);
    } catch (error) {
      if (seq === aiHistorySeq) box.innerHTML = `<p class="hint">加载失败：${esc(error.message)}</p>`;
      return;
    }
    if (seq !== aiHistorySeq || sel.value !== dev) return;
    aiHistoryLoaded = true;
    const items = (data && data.items) || [];
    const cnt = $('ai-history-count');
    if (cnt) cnt.textContent = items.length ? `共 ${data.total} 条，显示 ${items.length} 条` : '暂无记录';
    if (!items.length) {
      box.innerHTML = '<p class="hint">还没有提问记录。先在 ESP 主机上按「提问」说一句。</p>';
      return;
    }
    box.innerHTML = '<div class="ai-history-tools"><input id="ai-history-search" aria-label="搜索最近50条历史" placeholder="搜索最近50条提问 / 回答"><select id="ai-history-filter" aria-label="历史结果"><option value="all">全部结果</option><option value="fallback">兜底记录</option><option value="normal">非兜底记录</option></select></div><div class="ai-history-split"><div id="ai-history-summaries"></div><div id="ai-history-detail"><p class="hint">选择记录查看完整详情</p></div></div>';
    let selected = -1;
    const renderList = () => {
      const query = $('ai-history-search').value.trim().toLowerCase();
      const filter = $('ai-history-filter').value;
      const visible = items.map((h, index) => ({ h, index })).filter(({ h }) =>
        (!query || [h.question, h.answer, nameOf(h.deviceId)].join(' ').toLowerCase().includes(query))
        && (filter === 'all' || (filter === 'fallback' ? h.fallback : !h.fallback)));
      $('ai-history-summaries').innerHTML = visible.map(({ h, index }) =>
        `<button type="button" class="btn ai-history-summary ${selected === index ? 'primary' : ''}" data-ai-record="${index}" aria-pressed="${selected === index}"><span>${esc(h.question || '未识别到语音')}</span><small>${esc(nameOf(h.deviceId))} · ${esc(h.ts ? new Date(h.ts).toLocaleString('zh-CN') : '—')} · ${h.fallback ? '兜底' : '非兜底'}</small></button>`).join('') || '<p class="hint">没有匹配记录</p>';
      if (!visible.some(({ index }) => selected === index)) {
        selected = visible[0]?.index ?? -1;
        $('ai-history-detail').innerHTML = selected < 0 ? '<p class="hint">没有匹配记录</p>' : renderDetail(items[selected]);
      }
      $('ai-history-summaries').querySelectorAll('[data-ai-record]').forEach((button) => {
        const active = Number(button.dataset.aiRecord) === selected;
        button.classList.toggle('primary', active); button.setAttribute('aria-pressed', String(active));
      });
    };
    const renderDetail = (h) => {
      const when = h.ts ? new Date(h.ts).toLocaleString('zh-CN', { hour12: false }) : '—';
      const badge = h.fallback
        ? `<span style="color:#FF7043">兜底${h.error ? ' · ' + esc(h.error) : ''}</span>`
        : `<span class="hint">${(h.sentences || []).length} 句</span>`;
      // 语言异常（模型混入粤语词被服务端改写）用醒目色标出来，便于回看是否提示词问题
      const warnTag = h.langWarn
        ? `<span style="color:#FF7043"> · ${esc(h.langWarn)}</span>` : '';
      // 语音指令：把意图和执行结果贴在标题行，排查「说了没反应」时先看这里
      const intentLabel = { action: '动作', query: '查状态', music: '音乐', device: '本机音量' }[h.intent] || '聊天';
      const cmdTag = h.cmdMode
        ? `<span class="hint"> · ${intentLabel}`
          + (h.cmdCalls && h.cmdCalls.length ? ` · ${h.cmdCalls.length} 个控制` : '')
          + (h.cmdStatus ? ` · ${esc(h.cmdStatus)}` : '')
          + '</span>'
        : '';
      // 联网标记：不展开也能一眼分清「这个答案是查来的还是编的」。
      // 降级（超时/HTTP 错）也标出来 —— 否则会以为搜过了，其实是按旧知识答的。
      const webInfo = (h.llmReq && h.llmReq.web) || null;
      const webTag = (webInfo && webInfo.used)
        ? (webInfo.error
          ? '<span class="hint"> · <span style="color:#FF7043">联网降级</span></span>'
          : `<span class="hint"> · <span style="color:#38BDF8">联网 ${webInfo.hits} 条 · ${webInfo.ms}ms${webInfo.cached ? ' · 缓存' : ''}</span></span>`)
        : '';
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
          // 指令模式的回答是 JSON，本来就不该有语种标记，不能误报「漏标记」
          + `${h.marked === false && h.langSource !== 'stt' && !h.cmdMode ? ' · 模型漏标记' : ''}）</span>`
        : '';
      // 屏显对照：t=模型原文（繁体/粤语字，用于合成音频），d=设备实际显示的文字
      // （简繁已转换、字库缺字已清理）。两者不同才在下面补一行，方便逐句核对转换。
      // 请求/返回核对区：怀疑模型跑偏时先看这里，而不是猜提示词
      const lr = h.llmReq && typeof h.llmReq === 'object' ? h.llmReq : null;
      const ctxLines = (lr && Array.isArray(lr.ctx) ? lr.ctx : [])
        .map((m) => `[${m.role}] ${m.content}`).join('\n');
      // 默认只露一行摘要；完整 system/上下文收进第二层，避免一条记录撑满屏幕。
      const rawText = String(h.answerRaw || '').replace(/\s+/g, ' ').trim();
      const rawShort = rawText.slice(0, 220);
      const cmdDetail = h.cmdMode
        ? `意图：${intentLabel}`
          + (h.cmdCalls && h.cmdCalls.length ? ` · 控制：${h.cmdCalls.join('、')}` : '')
          + (h.cmdStatus ? ` · ${h.cmdStatus}` : '')
        : '';
      const reqBlock = (lr || h.answerRaw)
        ? `<details style="margin:6px 0 2px">
            <summary class="hint" style="cursor:pointer">模型返回${cmdDetail ? ' · ' + esc(cmdDetail) : ''}</summary>
            <div class="hint" style="white-space:pre-wrap;margin-top:4px">${esc(rawShort || '（未记录）')}${rawText.length > rawShort.length ? '…' : ''}</div>
            <details style="margin-top:4px">
              <summary class="hint" style="cursor:pointer">完整请求 / 上下文</summary>
              <div class="hint" style="white-space:pre-wrap;margin-top:4px">【system 尾部】${esc((lr && lr.systemTail) || '（本次未记录）')}</div>
              <div class="hint" style="white-space:pre-wrap;margin-top:4px">【联网资料】${esc(webLine(lr && lr.web))}</div>
              <div class="hint" style="white-space:pre-wrap;margin-top:4px">【上下文 ${(lr && lr.ctx ? lr.ctx.length : 0)} 条${lr && lr.langSwitched ? ' · 因语言切换已清空' : ''}】\n${esc(ctxLines || '（无）')}</div>
              <div class="hint" style="white-space:pre-wrap;margin-top:4px">【原始返回】${esc(h.answerRaw || '（未记录）')}</div>
            </details>
          </details>`
        : '';
      const rows = (h.sentences || []).map((s, i) => {
        const raw = String(s.t || '');
        const disp = String(s.d || '');
        const diff = disp && disp !== raw
          ? `<div class="hint" style="margin-top:1px">屏显：${esc(disp)}</div>` : '';
        // 文字区给到与播放按钮相同的 31px 最小高度并垂直居中：单句（无繁体屏显对照）
        // 时不再贴顶留一大块空白；双句时内容自然撑开，排版与原来一致。
        return `<div style="display:flex;gap:8px;align-items:flex-start;padding:2px 0">
          <button class="btn small" type="button" data-ai-play="${esc(s.u || '')}" ${s.u ? '' : 'disabled'}>▶</button>
          <span class="hint" style="min-width:20px;line-height:31px">${i + 1}</span>
          <div style="flex:1;min-height:31px;display:flex;flex-direction:column;justify-content:center">${esc(raw)}${diff}</div></div>`;
      }).join('');
      // 整段对照：答=原文，屏显=设备看到的简体；相同（普通话）就不重复显示
      const wholeDisp = String(h.display || '').trim();
      const wholeDiff = wholeDisp && wholeDisp !== String(h.answer || '').trim()
        ? `<div class="hint" style="margin:0 0 6px">屏显：${esc(wholeDisp)}</div>` : '';
      // 提问音频：原始一份、送 STT 的裁剪版一份，各自带波形，直接对照裁剪收益。
      const qDur = (ms) => (ms ? (ms / 1000).toFixed(2) + 's' : '');
      const qSaved = Number(h.trimSavedMs) || 0;
      const qPct = (h.trimBeforeMs && qSaved) ? Math.round(qSaved / h.trimBeforeMs * 100) : 0;
      const qLabel = `${when} ${nameOf(h.deviceId)}`;
      const modelTag = h.llmProvider
        ? `<span class="hint"> · 文本模型 ${esc(llmLabel(h.llmProvider, h.llmModel))}</span>`
        : '<span class="hint"> · 文本模型未记录（旧历史）</span>';
      const engineTag = `<span class="hint"> · STT ${esc(engineLabel(h.sttEngine))} · TTS ${esc(h.ttsEngine ? (h.ttsEngine === 'bailian' ? '百炼' : 'Azure') : '未记录')}</span>`;
      const qMediaRow = (!h.qAudio && !h.qWave && !h.qTrimAudio)
        ? ''
        : `<div style="display:flex;gap:8px;align-items:center;margin:8px 0 4px;flex-wrap:wrap">
            <span class="hint">原始提问：</span>
            ${h.qAudio ? `<button class="btn small" type="button" data-q-play="${esc(h.qAudio)}">▶ 听原声</button>` : ''}
            ${h.qWave ? `<button class="btn small" type="button" data-q-wave="${esc(h.qWave)}" data-q-label="${esc(qLabel)}">看波形</button>` : ''}
            ${h.trimBeforeMs ? `<span class="hint">${qDur(h.trimBeforeMs)}</span>` : ''}
            ${!h.qAudio && !h.qWave ? '<span class="hint">（旧记录未保存，功能上线前的提问）</span>' : ''}
          </div>
          ${h.qTrimAudio ? `<div style="display:flex;gap:8px;align-items:center;margin:0 0 4px;flex-wrap:wrap">
            <span class="hint">送 STT：</span>
            <button class="btn small" type="button" data-q-play="${esc(h.qTrimAudio)}">▶ 听裁剪后</button>
            ${h.qTrimWave ? `<button class="btn small" type="button" data-q-wave="${esc(h.qTrimWave)}" data-q-title="裁剪后" data-q-label="${esc(qLabel)}">看波形</button>` : ''}
            ${h.trimAfterMs ? `<span class="hint">${qDur(h.trimAfterMs)}</span>` : ''}
            <span class="hint">· 省 ${qDur(qSaved)}${qPct ? `（${qPct}%）` : ''}</span>
          </div>` : (h.trimBeforeMs ? `<div class="hint" style="margin:0 0 4px">送 STT：未裁剪（没有可裁的静音）</div>` : '')}`;
      return `<details open class="ai-history-record">
        <summary style="cursor:pointer;display:flex;gap:10px;flex-wrap:wrap;align-items:baseline">
          <span class="hint">${esc(when)}</span>
          <b>${esc(nameOf(h.deviceId))}</b>
          <span>问：${esc(h.question || '（未识别到语音）')}</span>
          ${badge}
          ${warnTag}
          ${cmdTag}
          ${webTag}
          ${modelTag}
          ${engineTag}
        </summary>
        ${h.sttAltText ? `<div style="margin:6px 0;display:flex;gap:14px;flex-wrap:wrap;align-items:baseline">
          <span class="hint">STT 对照：</span>
          <span>主（${esc(engineLabel(h.sttEngine))}）：${esc(h.question || '')}</span>
          <span>副（${esc(engineLabel(h.sttAltEngine))}）：${esc(h.sttAltText)}</span>
        </div>` : ''}
        ${qMediaRow}
        <div style="margin:8px 0 4px"><span class="hint">答：</span>${langPrefix}${esc(h.answer || '')}</div>
        ${wholeDiff}
        ${h.timing ? `<div class="hint" style="margin:8px 0">链路 sid=${esc(String(h.sid))} · 服务端耗时（毫秒，含并行阶段，不可直接相加）：<pre style="white-space:pre-wrap">${esc(JSON.stringify(h.timing, null, 2))}</pre>设备上传、轮询、开播耗时请按同一 sid 查看设备日志。</div>` : ''}
        ${reqBlock}
        ${rows || '<p class="hint">本次没有分句内容</p>'}
      </details>`;
    };
    $('ai-history-search').addEventListener('input', renderList);
    $('ai-history-filter').addEventListener('change', renderList);
    $('ai-history-summaries').addEventListener('click', (event) => {
      const button = event.target.closest('[data-ai-record]');
      if (!button) return;
      selected = Number(button.dataset.aiRecord);
      $('ai-history-detail').innerHTML = renderDetail(items[selected]);
      renderList();
    });
    renderList();
  }

  async function aiRefreshHistory() {
    try { await loadAiHistory(await ensureAiOverview()); }
    catch (error) { toast('历史加载失败：' + error.message, 'err'); }
  }

  async function saveAiConfig() {
    // 数字框留空时不能退回 0（0 会被服务端 clamp 成最小值，看起来像「填了没生效」）。
    const aiNum = (id, dflt) => {
      const raw = aiVal(id);
      if (raw === '') return dflt;
      const n = Number(raw);
      return Number.isFinite(n) ? n : dflt;
    };
    const payload = {
      enabled: !!($('ai-enabled') && $('ai-enabled').checked),
      azureKey: aiVal('ai-azure-key'),
      azureRegion: aiVal('ai-azure-region'),
      sttLanguage: aiVal('ai-stt-lang'),
      sttEngine: aiVal('ai-stt-engine') || 'azure',
      sensevoiceUrl: aiVal('ai-sv-url'),
      ttsVoice: aiVal('ai-tts-voice'),
      ttsVoiceYue: aiVal('ai-tts-voice-yue'),
      ttsEngine: aiVal('ai-tts-engine') || 'azure',
      bailianKey: aiVal('ai-bailian-key'),
      bailianWorkspaceId: aiVal('ai-bailian-ws'),
      bailianRegion: aiVal('ai-bailian-region') || 'cn-beijing',
      bailianModel: aiVal('ai-bailian-model') || 'qwen-audio-3.1-tts-flash',
      bailianVoice: aiVal('ai-bailian-voice') || 'longanhuan_v3.1',
      bailianVoiceYue: aiVal('ai-bailian-voice-yue') || 'longanhuan_v3.1',
      bailianYueHint: aiVal('ai-bailian-yue-hint') || 'zh-yue',
      llmProvider: aiVal('ai-llm-provider') || 'deepseek',
      deepseekKey: aiVal('ai-ds-key'),
      deepseekUrl: aiVal('ai-ds-url'),
      deepseekModel: aiVal('ai-ds-model'),
      qwenModel: aiVal('ai-qwen-model'),
      hyKey: aiVal('ai-hy-key'),
      hyUrl: aiVal('ai-hy-url'),
      hyModel: aiVal('ai-hy-model'),
      hyReasoningEffort: aiVal('ai-hy-effort') || 'no_think',
      maxChars: Number(aiVal('ai-max-chars')) || 200,
      maxPages: Number(aiVal('ai-max-sent')) || 10,
      ctxRounds: Number(aiVal('ai-ctx')) || 0,
      idleTimeoutMin: Number(aiVal('ai-idle')) || 10,
      fallbackText: aiVal('ai-fallback-text'),
      systemPrompt: aiVal('ai-system'),
      queryStylePrompt: aiVal('ai-query-style'),
      cmdEnabled: !!($('ai-cmd-enabled') && $('ai-cmd-enabled').checked),
      cmdMaxActions: Number(aiVal('ai-cmd-max')) || 3,
      llmTimeoutMs: aiNum('ai-llm-timeout', 12000),
      catalogLookupLimit: aiNum('ai-catalog-limit', 20),
      webSearchMode: aiVal('ai-web-mode') || 'off',
      webSearchUrl: aiVal('ai-web-url') || 'https://api.deepseek.com/v1/tools/search',
      webSearchTimeoutMs: aiNum('ai-web-timeout', 3000),
      webSearchMaxResults: aiNum('ai-web-max', 3),
      webSearchCacheMin: aiNum('ai-web-cache', 10),
      webSearchRewrite: !!($('ai-web-rewrite') && $('ai-web-rewrite').checked),
    };
    if (!aiConfigLoaded) { toast('配置尚未加载，不能保存', 'err'); return; }
    $('ai-work-config').inert = true;
    try {
      await api('/api/admin/ai-reply/config', { method: 'POST', body: JSON.stringify(payload) });
      toast('智能应答配置已保存', 'ok');
      await loadAiConfig();
    } catch (error) {
      toast('保存失败：' + error.message, 'err');
    } finally {
      $('ai-work-config').inert = false;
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
      $('ai-fallback-name').textContent = '已上传兜底语音';
      fileEl.value = '';
    } catch (error) {
      toast('上传失败：' + error.message, 'err');
    }
  }

  function bindAiReplyOnce() {
    if (aiReplyBound) return;
    initAiWorkspace();
    syncAiCmdSaveButton();
    aiReplyBound = true;
    $('ai-followup-panel')?.addEventListener('input', aiCmdMarkDirty);
    $('ai-save-btn')?.addEventListener('click', saveAiConfig);
    $('ai-reload-btn')?.addEventListener('click', () => switchAiWorkspace(aiWorkspaceTab, true));
    $('ai-fallback-upload')?.addEventListener('click', uploadAiFallback);
    $('ai-cmd-dev')?.addEventListener('change', () => {
      if ((aiCmdDirty || musicGrantsDirty) && !confirm('当前授权（含音乐授权）尚未保存，确定放弃变更并切换主机？')) {
        $('ai-cmd-dev').value = aiCmdLoadedId; return;
      }
      musicGrantsDirty = false;
      loadMusicGrants();
      aiCmdDirty = false;
      if ($('ai-cmd-status')) $('ai-cmd-status').style.cssText = '';
      loadAiDeviceCommands();
    });
    window.addEventListener('beforeunload', (event) => { if (aiConfigDirty || aiCmdDirty || musicGrantsDirty) { event.preventDefault(); event.returnValue = ''; } });
    $('ai-cmd-tabs')?.addEventListener('click', (event) => {
      const tab = event.target.closest('[data-ai-tab]');
      if (!tab) return;
      if (tab.dataset.aiTab === 'status') loadAiDeviceStatus(aiOverview);
      for (const button of $('ai-cmd-tabs').querySelectorAll('[data-ai-tab]')) {
        const active = button === tab;
        button.classList.toggle('primary', active);
        button.setAttribute('aria-selected', String(active));
        $('ai-cmd-panel-' + button.dataset.aiTab).hidden = !active;
      }
      aiCmdActiveTab = tab.dataset.aiTab;
      syncAiCmdSaveButton();
      const status = $('ai-cmd-status');
      if (status) { status.textContent = '—'; status.style.cssText = ''; }
      if (aiCmdActiveTab === 'music' && typeof loadMusicGrants === 'function') loadMusicGrants();
    });
    for (const id of ['ai-wa-home', 'ai-wa-room', 'ai-wa-type', 'ai-wa-only']) $(id)?.addEventListener('change', aiWaRender);
    $('ai-wa-search')?.addEventListener('input', aiWaRender);
    $('ai-cmd-scenes')?.addEventListener('change', aiCmdMarkDirty);
    $('ai-cmd-reads')?.addEventListener('input', aiCmdMarkDirty);
    $('ai-wa-devices')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-wa-device]');
      if (button) { aiWaDevice = button.dataset.waDevice; aiWaRender(); }
    });
    $('ai-wa-actions')?.addEventListener('change', (event) => {
      const id = event.target.dataset.waId;
      if (!id) return;
      const w = aiWaItems.find((item) => item.id === id);
      if (event.target.checked && w?.available) aiWaGrants.set(id, w);
      else aiWaGrants.delete(id);
      aiCmdMarkDirty(); aiWaRender();
    });
    $('ai-wa-actions')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-wa-reconfirm]');
      if (!button) return;
      const w = aiWaItems.find((item) => item.id === button.dataset.waReconfirm);
      if (w?.available && confirm(`确认授权新定义：${w.deviceName} / ${w.name}，${w.op}(${w.param || ''})，目标 ${w.entityId}？`)) {
        aiWaGrants.set(w.id, w); aiCmdMarkDirty(); aiWaRender();
      }
    });
    $('ai-wa-invalid')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-wa-remove]');
      if (button) { aiWaGrants.delete(button.dataset.waRemove); aiCmdMarkDirty(); aiWaRender(); }
    });
    $('ai-cmd-save')?.addEventListener('click', () => {
      if (aiCmdActiveTab === 'music') {
        if (typeof musicGrantSave === 'function' && musicGrantSave) musicGrantSave();
        else toast('音乐授权尚未加载，请切换一次页签', 'err');
        return;
      }
      saveAiDeviceCommands();
    });
    let textTest = null;
    const invalidateTextTest = () => { textTest = null; $('ai-text-test-execute').disabled = true; };
    $('ai-work-config').addEventListener('input', invalidateTextTest);
    $('ai-work-host').addEventListener('input', invalidateTextTest);
    $('ai-text-test-input')?.addEventListener('input', invalidateTextTest);
    $('ai-cmd-dev')?.addEventListener('change', invalidateTextTest);
    $('ai-test-dev')?.addEventListener('change', () => { invalidateTextTest(); $('ai-text-test-result').textContent = ''; $('ai-text-test-status').textContent = ''; });
    const testSection = (title, value) => `<details open><summary>${esc(title)}</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(typeof value === 'string' ? value : JSON.stringify(value, null, 2))}</pre></details>`;
    $('ai-text-test-parse')?.addEventListener('click', async () => {
      if (aiCmdDirty) { toast('请先保存授权再测试', 'err'); return; }
      const id = $('ai-test-dev').value, text = $('ai-text-test-input').value.trim();
      if (aiConfigDirty || musicGrantsDirty) { toast('请先保存配置与音乐授权再测试', 'err'); return; }
      if (!id || !text) { toast('请选择测试主机并输入测试文字', 'err'); return; }
      invalidateTextTest();
      const button = $('ai-text-test-parse'); button.disabled = true;
      const testingLlm = aiCurrentLlmInfo();
      $('ai-text-test-status').textContent = '正在调用 ' + llmLabel(testingLlm.provider, testingLlm.model) + '，仅解析，不操作设备…';
      $('ai-text-test-result').textContent = '';
      try {
        const result = await api('/api/admin/ai-reply/text-test', { method: 'POST', body: JSON.stringify({ deviceId: id, text }) });
        if ($('ai-test-dev').value !== id || $('ai-text-test-input').value.trim() !== text || aiCmdDirty || aiConfigDirty || musicGrantsDirty) throw new Error('输入或授权已变化，请重新测试');
        textTest = { ...result, deviceId: id };
        $('ai-text-test-status').textContent = `${result.plan.message} · ${llmLabel(result.provider, result.model)} · ${result.lang || 'zh-CN'} · ${result.elapsedMs}ms`;
        $('ai-text-test-result').innerHTML = testSection('当前环境（日期/天气，与真实语音一致）', result.env || null)
          + testSection('实际 system 尾部', result.systemTail || '')
          + testSection('模型原始返回', result.raw)
          + testSection('解析结果', result.parsed)
          + testSection('授权与实际目标（尚未执行）', result.plan);
        // 本机音量动作只能由设备在收到应答后自己执行，后台无法远程代执行，禁用按钮避免误解。
        $('ai-text-test-execute').disabled = !result.plan.valid || result.plan.intent === 'chat' || result.plan.intent === 'device';
      } catch (e) { $('ai-text-test-status').textContent = '测试失败：' + e.message; }
      finally { button.disabled = false; }
    });
    $('ai-text-test-execute')?.addEventListener('click', async () => {
      if (!textTest || aiCmdDirty || aiConfigDirty || musicGrantsDirty || $('ai-test-dev').value !== textTest.deviceId) { toast('输入或授权已变化，请保存后重新解析', 'err'); return; }
      const current = textTest;
      if (current.plan.intent === 'music') {
        if (!confirm('将在所选主机真实播放或控制音乐：\n' + JSON.stringify(current.plan.music, null, 2))) return;
      }
      const it = current.plan.intent;
      const description = it === 'action' || it === 'reminder'
        ? JSON.stringify(current.plan.targets, null, 2) : JSON.stringify(current.plan.reads, null, 2);
      const confirmTitle = it === 'action' ? '即将真实控制设备，请核对目标与参数：\n'
        : it === 'reminder' ? '即将真实改动该主机的提醒/闹钟配置，请核对：\n'
        : '即将读取真实状态或属性：\n';
      if (it !== 'music' && !confirm(confirmTitle + description)) return;
      invalidateTextTest(); $('ai-text-test-parse').disabled = true;
      $('ai-text-test-status').textContent = it === 'reminder'
        ? '正在执行提醒/闹钟操作；将真实改动该主机的提醒配置…'
        : '正在执行本次已确认结果；查询完成后将由当前文本模型整理回答，不会重新决定操作…';
      try {
        const result = await api('/api/admin/ai-reply/text-test/execute', { method: 'POST', body: JSON.stringify({ token: current.token, confirmed: true }) });
        $('ai-text-test-result').insertAdjacentHTML('beforeend', testSection('真实执行 / 读取结果', result));
        $('ai-text-test-status').textContent = result.answer + '；' + result.verification;
      } catch (e) { $('ai-text-test-status').textContent = '执行未完成：' + e.message + '。请先核对设备，勿盲目重复执行。'; }
      finally { $('ai-text-test-parse').disabled = false; }
    });
    $('ai-ask-btn')?.addEventListener('click', async () => {
      const btn = $('ai-ask-btn');
      const dev = $('ai-test-dev')?.value || '';
      const text = $('ai-ask-input')?.value.trim() || '';
      if (!dev) { toast('请先在上方选择测试主机', 'err'); return; }
      if (!text) { toast('请输入要实测的问题文本', 'err'); return; }
      if (!confirm('将把这段文本当作提问下发给主机 ' + dev + '，真实走 LLM + 语音合成并播放。主机需已升级 oled-9.1+。确认继续？')) return;
      btn.disabled = true;
      $('ai-ask-status').textContent = '已下发，正在走完整链路（识别已跳过，LLM + TTS + 分块合成）…';
      $('ai-ask-result').textContent = '';
      try {
        const result = await api('/api/admin/ai-reply/text-ask', { method: 'POST', body: JSON.stringify({ deviceId: dev, text }) });
        $('ai-ask-status').textContent = '已下发，sid=' + result.sid + '（' + result.lang + '）';
        $('ai-ask-result').innerHTML = testSection('真机日志对照', result.hint)
          + testSection('本次请求', { sid: result.sid, device: result.device, question: text });
        toast('已下发，请观察设备播放并在日志中按 sid 对照', 'ok');
      } catch (e) { $('ai-ask-status').textContent = '下发失败：' + e.message; }
      finally { btn.disabled = false; }
    });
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
      const playBtn = e.target.closest('[data-ai-play],[data-q-play]');
      if (playBtn) {
        const url = playBtn.dataset.aiPlay || playBtn.dataset.qPlay;
        if (!url) return;
        const audio = $('ai-audio');
        if (!audio) return;
        audio.src = url;
        const p = audio.play();
        if (p && typeof p.catch === 'function') p.catch(() => toast('无法播放该音频', 'err'));
        return;
      }
      const waveBtn = e.target.closest('[data-q-wave]');
      if (waveBtn) {
        const url = waveBtn.dataset.qWave;
        if (!url) return;
        const qTitle = waveBtn.dataset.qTitle || '原始提问';
        const root = $('dialog-root');
        if (!root) return;
        root.innerHTML = `<div class="overlay">
          <div class="card dialog" role="dialog" aria-modal="true" style="max-width:960px">
            <div class="dialog-head">
              <h3>${esc(qTitle)}波形 · ${esc(waveBtn.dataset.qLabel || '')}</h3>
              <button class="icon-btn" type="button" data-wave-close>×</button>
            </div>
            <div class="dialog-body">
              <img src="${esc(url)}" alt="${esc(qTitle)}波形图" style="width:100%;display:block;border-radius:8px">
              <p class="hint" style="margin:8px 0 0">浅色为峰值包络、深色为 RMS 能量。开头的大尖峰通常是按键/撞击声；首尾的长平线是静音；中间密集起伏是说话。</p>
            </div>
          </div>
        </div>`;
        const layer = root.querySelector('.overlay');
        const close = () => { root.innerHTML = ''; };
        layer.querySelectorAll('[data-wave-close]').forEach((b) => b.addEventListener('click', close));
        layer.addEventListener('click', (ev) => { if (ev.target === layer) close(); });
        return;
      }
    });
    $('ai-test-btn')?.addEventListener('click', async () => {
      const sel = $('ai-test-dev');
      const device = sel ? sel.value : '';
      const status = $('ai-test-status');
      if (!device) { toast('请先选择要测试的 ESP 主机', 'err'); return; }
      if (aiConfigDirty || aiCmdDirty || musicGrantsDirty) { toast('请先保存配置与授权再进行远程测试', 'err'); return; }
      if (!confirm('将让所选 ESP 主机开麦录音，检测到说完即自动上传进行识别和智能应答（一直不说话约 8 秒后自动取消）。请确认你有权录制现场声音，并已告知在场人员。设备忙碌会拒绝；90 秒未领取自动取消。是否继续？')) return;
      const btn = $('ai-test-btn');
      if (btn) btn.disabled = true;
      if (status) status.textContent = '提交中…';
      try {
        const res = await api('/api/admin/ai-reply/test', {
          method: 'POST',
          body: JSON.stringify({ deviceId: device, confirmed: true }),
        });
        if (status) status.textContent = '录音请求已排队，等待主机领取（90 秒过期）；领取不等于录音成功，请查设备日志和提问历史';
        toast('现场录音请求已排队', 'ok');
        setTimeout(() => { aiRefreshHistory(); }, 6000);
      } catch (error) {
        if (status) status.textContent = '提交失败：' + error.message;
        toast('测试失败：' + error.message, 'err');
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    // 固定 10 秒 AI 提问测试：复用真实提问链路，后台历史中的「原始提问」可直接试听。
    $('ai-test-fixed-btn')?.addEventListener('click', async () => {
      const sel = $('ai-test-dev');
      const device = sel ? sel.value : '';
      const status = $('ai-test-status');
      if (!device) { toast('请先选择要测试的 ESP 主机', 'err'); return; }
      if (aiConfigDirty || aiCmdDirty || musicGrantsDirty) { toast('请先保存配置与授权再进行远程测试', 'err'); return; }
      if (!confirm('将让所选 ESP 主机按真实 AI 提问链路录音 10 秒，录音会上传并进入提问历史，可直接与留言录音对比。请确认你有权录制现场声音，并已告知在场人员。设备忙碌会拒绝；90 秒未领取自动取消。是否继续？')) return;
      const btn = $('ai-test-fixed-btn');
      if (btn) btn.disabled = true;
      if (status) status.textContent = '提交中…';
      try {
        await api('/api/admin/ai-reply/test-fixed', {
          method: 'POST', body: JSON.stringify({ deviceId: device, confirmed: true }),
        });
        if (status) status.textContent = '10 秒提问录音请求已排队，等待主机领取；完成后到应答历史试听“原始提问”';
        toast('10 秒提问录音请求已排队', 'ok');
        setTimeout(() => { aiRefreshHistory(); }, 12000);
      } catch (error) {
        if (status) status.textContent = '提交失败：' + error.message;
        toast('测试失败：' + error.message, 'err');
      } finally { if (btn) btn.disabled = false; }
    });

    // oled-9.38：远程留言录音测试——走 /api/admin/esp/record-test，不依赖智能应答配置/TTS。
    // 复用 ai-test-dev 主机下拉；录完在「ESP 设备 → 最近录音」试听单声道 WAV。
    $('esp-rec-test-btn')?.addEventListener('click', async () => {
      const sel = $('ai-test-dev');
      const device = sel ? sel.value : '';
      const status = $('esp-rec-test-status');
      if (!device) { toast('请先选择要测试的 ESP 主机', 'err'); return; }
      if (!confirm('将让所选 ESP 主机开麦录满 30 秒（单声道），录完直接上传，可在「ESP 设备 → 最近录音」试听。请确认你有权录制现场声音，并已告知在场人员。设备忙碌会拒绝；90 秒未领取自动取消。需 oled-9.59 或更新固件。是否继续？')) return;
      const btn = $('esp-rec-test-btn');
      if (btn) btn.disabled = true;
      if (status) status.textContent = '提交中…';
      try {
        const res = await api('/api/admin/esp/record-test', {
          method: 'POST',
          body: JSON.stringify({ deviceId: device, confirmed: true }),
        });
        if (status) status.textContent = '录音请求已排队，等待主机领取录满 30 秒（90 秒过期）；领取不等于录音成功，请到「ESP 设备 → 最近录音」查看是否上传';
        toast('远程录音请求已排队', 'ok');
      } catch (error) {
        if (status) status.textContent = '提交失败：' + error.message;
        toast('测试失败：' + error.message, 'err');
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    // oled-9.79：回声消除远程拨打测试。懒加载音源，绝不在初始化时发请求。
    let espCallLoaded = false;
    let espCallTimer = null;
    const espCallStopPoll = () => { if (espCallTimer) { clearInterval(espCallTimer); espCallTimer = null; } };
    const espCallStatus = (text) => { const s = $('esp-call-status'); if (s) s.textContent = text; };
    const espCallShow = (job) => {
      const box = $('esp-call-result');
      if (!box) return;
      if (!job || !['done', 'failed', 'expired', 'cancelled'].includes(job.state)) { box.style.display = 'none'; return; }
      box.style.display = '';
      const m = job.metrics || {};
      const db = (v, unit) => (typeof v === 'number' ? v + unit : '—');
      const parts = [
        '音源：' + (job.sourceLabel || '—'),
        '时长：' + job.sec + ' 秒',
        'AEC：' + (job.aec ? '开启' : '未开启（仅原始录音）'),
        '参考延迟：' + job.delayMs + ' ms' + (m.aecMode ? '（' + m.aecMode + '）' : ''),
        '原始 RMS：' + db(m.rawRmsDbfs, ' dBFS') + ' / 峰值 ' + db(m.rawPeakDbfs, ' dBFS'),
        'AEC 后 RMS：' + db(m.aecRmsDbfs, ' dBFS') + ' / 峰值 ' + db(m.aecPeakDbfs, ' dBFS'),
        '回声抑制：' + db(m.suppressionDb, ' dB'),
      ];
      if (job.reason) parts.push('原因：' + job.reason);
      const met = $('esp-call-metrics');
      if (met) met.textContent = parts.join('　|　');
      const raw = $('esp-call-audio-raw'), aec = $('esp-call-audio-aec');
      if (raw) { raw.src = job.rawUrl ? job.rawUrl + '?t=' + (job.finishedAt || Date.now()) : ''; raw.style.display = job.rawUrl ? '' : 'none'; }
      if (aec) { aec.src = job.aecUrl ? job.aecUrl + '?t=' + (job.finishedAt || Date.now()) : ''; aec.style.display = job.aecUrl ? '' : 'none'; }
    };
    const espCallLoadHistory = async () => {
      const box = $('esp-call-history-list');
      if (!box) return;
      const status = $('esp-call-history-status');
      try {
        const res = await api('/api/admin/esp/call-test/history');
        const items = Array.isArray(res && res.items) ? res.items : [];
        if (status) status.textContent = '保留最近 30 条（含双轨录音与指标），重启服务后仍可查';
        const stateText = { queued: '等待接听', claimed: '已接听', playing: '回传中',
          done: '完成', failed: '失败', expired: '超时未完成', cancelled: '已取消' };
        const db = (v, unit) => (typeof v === 'number' ? v + unit : '—');
        box.innerHTML = items.length ? items.map((j) => {
          const m = j.metrics || {};
          const when = j.createdAt ? new Date(j.createdAt).toLocaleString('zh-CN', { hour12: false }) : '—';
          const audios = [];
          if (j.rawUrl) audios.push('<label style="display:flex;flex-direction:column;gap:3px">原始录音<audio controls preload="none" src="' + esc(j.rawUrl) + '" style="width:230px;max-width:100%"></audio></label>');
          if (j.aecUrl) audios.push('<label style="display:flex;flex-direction:column;gap:3px">AEC 后<audio controls preload="none" src="' + esc(j.aecUrl) + '" style="width:230px;max-width:100%"></audio></label>');
          return '<div style="padding:8px 0;border-bottom:1px solid var(--border)">'
            + '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-size:12px">'
            + '<strong>' + esc(when) + '</strong>'
            + '<span>设备 ' + esc(j.deviceId || '—') + '</span>'
            + '<span>' + esc(stateText[j.state] || j.state || '—') + '</span>'
            + '<span>' + esc(j.sourceLabel || '—') + '</span>'
            + '<span>' + esc(j.sec || 0) + ' 秒</span>'
            + '<span>AEC ' + (j.aec ? '开' : '关') + ' / 延迟 ' + esc(j.delayMs || 0) + 'ms</span>'
            + '<span>抑制 ' + db(m.suppressionDb, ' dB') + '（原始 ' + db(m.rawRmsDbfs, ' dBFS')
            + ' → AEC ' + db(m.aecRmsDbfs, ' dBFS') + '）</span>'
            + (m.aecMode ? '<span>' + esc(m.aecMode) + '</span>' : '')
            + (j.reason ? '<span style="color:var(--danger)">' + esc(j.reason) + '</span>' : '')
            + '<button class="btn small" type="button" data-esp-call-del="' + esc(j.id || '') + '">删除</button>'
            + '</div>'
            + (audios.length ? '<div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:6px">' + audios.join('') + '</div>' : '')
            + '</div>';
        }).join('') : '暂无历史记录';
      } catch (error) {
        if (status) status.textContent = '历史加载失败：' + error.message;
      }
    };
    const espCallLoadSources = async () => {
      try {
        const res = await api('/api/admin/esp/call-test/sources');
        const track = $('esp-call-track'), station = $('esp-call-station');
        const curTrack = track ? track.value : '', curStation = station ? station.value : '';
        if (track) track.innerHTML = (res.tracks || []).map(t => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')
          || '<option value="">曲库暂无音频</option>';
        if (station) station.innerHTML = (res.stations || []).map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')
          || '<option value="">电台目录为空</option>';
        if (track && curTrack && (res.tracks || []).some(t => t.id === curTrack)) track.value = curTrack;
        if (station && curStation && (res.stations || []).some(s => s.id === curStation)) station.value = curStation;
        espCallLoaded = true;
      } catch (error) { espCallStatus('音源加载失败：' + error.message); }
    };
    const espCallPoll = async (device) => {
      try {
        const job = await api('/api/admin/esp/call-test/status/' + encodeURIComponent(device));
        if (!job) { espCallStatus('暂无测试任务'); espCallStopPoll(); return; }
        if (job.state === 'queued') espCallStatus('已下发，等待主机领取（最多 90 秒）…');
        else if (job.state === 'claimed') espCallStatus('主机已接听，正在播放测试音并采集…');
        else if (job.state === 'playing') espCallStatus('录音中，等待回传原始/AEC 双轨 WAV…');
        else {
          espCallStopPoll();
          espCallStatus(job.state === 'done' ? '测试完成，可并列试听下方两条录音' : '测试未成功：' + (job.reason || job.state));
          espCallShow(job);
          espCallLoadHistory();
        }
      } catch (error) { espCallStopPoll(); espCallStatus('状态查询失败：' + error.message); }
    };
    const espCallSyncFields = () => {
      const type = $('esp-call-source-type')?.value || 'music';
      const wrap = { music: $('esp-call-music-wrap'), radio: $('esp-call-radio-wrap'), upload: $('esp-call-upload-wrap') };
      for (const [k, el] of Object.entries(wrap)) if (el) el.style.display = k === type ? '' : 'none';
      const offset = $('esp-call-offset');
      if (offset) offset.disabled = type === 'radio';
    };
    $('esp-call-source-type')?.addEventListener('change', espCallSyncFields);
    $('esp-call-sources')?.addEventListener('click', espCallLoadSources);
    $('esp-call-source-type')?.addEventListener('click', () => { if (!espCallLoaded) espCallLoadSources(); });
    $('esp-call-track')?.addEventListener('click', () => { if (!espCallLoaded) espCallLoadSources(); });
    $('esp-call-start')?.addEventListener('click', async () => {
      const device = $('ai-test-dev')?.value || '';
      if (!device) { toast('请先选择要测试的 ESP 主机', 'err'); return; }
      const type = $('esp-call-source-type')?.value || 'music';
      const btn = $('esp-call-start');
      if (!espCallLoaded) await espCallLoadSources();
      const body = {
        deviceId: device, confirmed: true, sourceType: type,
        offsetSec: Number($('esp-call-offset')?.value) || 0,
        sec: Number($('esp-call-sec')?.value) === 60 ? 60 : 30,
        aec: $('esp-call-aec')?.checked !== false,
        delayMs: Number($('esp-call-delay')?.value) || 0,
      };
      if (type === 'music') {
        body.trackId = $('esp-call-track')?.value || '';
        if (!body.trackId) { toast('请选择曲库音乐片段', 'err'); return; }
      } else if (type === 'radio') {
        body.stationId = $('esp-call-station')?.value || '';
        if (!body.stationId) { toast('请选择电台片段', 'err'); return; }
      } else {
        const file = $('esp-call-file')?.files?.[0];
        if (!file) { toast('请选择要上传的音频文件', 'err'); return; }
        if (file.size > 3 * 1024 * 1024) { toast('上传音频请控制在 3MB 以内', 'err'); return; }
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
          reader.onerror = () => reject(new Error('读取文件失败'));
          reader.readAsDataURL(file);
        });
        body.fileName = file.name; body.fileBase64 = base64;
      }
      if (!confirm('将让所选 ESP 主机自动接听并播放 ' + body.sec + ' 秒测试音，同时用单颗麦克风采集做回声消除并回传两条录音。请确认主机旁无人需要避免录音，并有权录制现场声音。设备忙碌会拒绝；90 秒未领取自动取消。是否继续？')) return;
      if (btn) btn.disabled = true;
      const result = $('esp-call-result'); if (result) result.style.display = 'none';
      espCallStatus('提交中…');
      try {
        await api('/api/admin/esp/call-test', { method: 'POST', body: JSON.stringify(body) });
        espCallStopPoll();
        espCallPoll(device);
        espCallTimer = setInterval(() => espCallPoll(device), 2000);
        espCallLoadHistory();
        toast('远程拨打请求已下发', 'ok');
      } catch (error) {
        espCallStatus('拨打失败：' + error.message);
        toast('拨打失败：' + error.message, 'err');
      } finally { if (btn) btn.disabled = false; }
    });
    $('esp-call-cancel')?.addEventListener('click', async () => {
      const device = $('ai-test-dev')?.value || '';
      if (!device) return;
      espCallStopPoll();
      try {
        await api('/api/admin/esp/call-test/cancel', { method: 'POST', body: JSON.stringify({ deviceId: device, clear: true }) });
        espCallStatus('已取消/清除');
        const result = $('esp-call-result'); if (result) result.style.display = 'none';
        espCallLoadHistory();
      } catch (error) { espCallStatus('取消失败：' + error.message); }
    });
    $('esp-call-history-reload')?.addEventListener('click', espCallLoadHistory);
    document.querySelector('.ai-work-nav [data-ai-work="test"]')?.addEventListener('click', () => espCallLoadHistory());
    $('esp-call-history-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-esp-call-del]');
      if (!btn) return;
      const id = btn.dataset.espCallDel;
      if (!id || !window.confirm('删除这条测试记录及其录音文件？')) return;
      try {
        await api('/api/admin/esp/call-test/' + encodeURIComponent(id), { method: 'DELETE' });
        espCallLoadHistory();
      } catch (error) { toast('删除失败：' + error.message, 'err'); }
    });
    espCallSyncFields();

    // ---- oled-9.90：全双工对讲（浏览器 16k PCM 收发，不经过 STT/LLM/TTS）----
    let talk = null;
    const espTalkStatus = (text) => { const el = $('esp-talk-status'); if (el) el.textContent = text || ''; };
    const espTalkMeter = (id, rms) => {
      const bar = $(id);
      if (bar) bar.style.width = Math.min(100, Math.round(rms * 900)) + '%';
    };
    const espTalkCleanup = (statusText) => {
      if (!talk) { espTalkStatus(statusText || ''); return; }
      const t = talk; talk = null;
      if (t.pollTimer) clearInterval(t.pollTimer);
      if (t.uiTimer) clearInterval(t.uiTimer);
      if (t.upWs) {
        try { t.upWs.onclose = null; t.upWs.onerror = null; t.upWs.close(1000, 'hangup'); } catch (_) {}
        t.upWs = null;
      }
      try { t.upWriter?.close(); } catch (_) {}
      try { t.downReader?.cancel(); } catch (_) {}
      try { t.micStream?.getTracks().forEach((tr) => tr.stop()); } catch (_) {}
      try { t.srcNode?.disconnect(); t.procNode?.disconnect(); t.sinkNode?.disconnect(); } catch (_) {}
      try { t.ctx?.close(); } catch (_) {}
      const live = $('esp-talk-live'); if (live) live.style.display = 'none';
      espTalkMeter('esp-talk-bar-up', 0);
      espTalkMeter('esp-talk-bar-down', 0);
      const startBtn = $('esp-talk-start'); if (startBtn) startBtn.disabled = false;
      espTalkStatus(statusText || '通话已结束');
    };
    const espTalkLoadHistory = async () => {
      const box = $('esp-talk-history-list');
      if (!box) return;
      const status = $('esp-talk-history-status');
      try {
        const res = await api('/api/admin/esp/talk/history');
        const items = Array.isArray(res && res.items) ? res.items : [];
        if (status) status.textContent = '保留最近 20 条（含双向录音），重启服务后仍可查';
        const stateText = { ringing: '等待接听', active: '通话中', ended: '已结束', failed: '失败' };
        box.innerHTML = items.length ? items.map((j) => {
          const st = j.stats || {};
          const when = j.createdAt ? new Date(j.createdAt).toLocaleString('zh-CN', { hour12: false }) : '—';
          const dur = j.durationMs ? (j.durationMs / 1000).toFixed(1) + 's' : '—';
          const audios = [];
          if (j.adminUrl) audios.push('<label style="display:flex;flex-direction:column;gap:3px">后台麦克风 / 下行<audio controls preload="none" src="' + esc(j.adminUrl) + '" style="width:230px;max-width:100%"></audio></label>');
          if (j.espUrl) audios.push('<label style="display:flex;flex-direction:column;gap:3px">ESP 上行（AEC 后）<audio controls preload="none" src="' + esc(j.espUrl) + '" style="width:230px;max-width:100%"></audio></label>');
          return '<div style="padding:8px 0;border-bottom:1px solid var(--border)">'
            + '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-size:12px">'
            + '<strong>' + esc(when) + '</strong><span>设备 ' + esc(j.deviceId || '—') + '</span>'
            + '<span>' + esc(stateText[j.state] || j.state || '—') + '</span>'
            + '<span>时长 ' + esc(dur) + '</span>'
            + '<span>AEC ' + (j.aec ? '开' : '关') + ' / 延迟 ' + esc(j.delayMs || 0) + 'ms</span>'
            + '<span>下行 ' + Math.round((st.downBytes || 0) / 640) + ' 帧 / 上行 ' + Math.round((st.realUpBytes || st.upBytes || 0) / 640) + ' 帧</span>'
            + (j.reason ? '<span style="color:var(--danger)">' + esc(j.reason) + '</span>' : '')
            + '<button class="btn small" type="button" data-esp-talk-del="' + esc(j.id || '') + '">删除</button>'
            + '</div>'
            + (audios.length ? '<div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:6px">' + audios.join('') + '</div>' : '')
            + '</div>';
        }).join('') : '暂无对讲记录';
      } catch (error) {
        if (status) status.textContent = '历史加载失败：' + error.message;
      }
    };
    const espTalkStartAudio = async (t) => {
      const ctx = t.ctx, sid = t.session.id;
      const gain = ctx.createGain();
      gain.gain.value = Number($('esp-talk-vol')?.value ?? 0.8);
      gain.connect(ctx.destination);
      // 下行：读 16k/mono/16bit PCM 分块，按采样时间无缝排入 AudioBufferSourceNode
      const downRes = await fetch('/api/admin/esp/talk/admin-down?sessionId=' + encodeURIComponent(sid),
        { credentials: 'same-origin', cache: 'no-store' });
      if (!downRes.ok || !downRes.body) throw new Error('无法建立对讲监听流 (HTTP ' + downRes.status + ')');
      t.downReader = downRes.body.getReader();
      let playNextAt = ctx.currentTime + 0.12;
      let carry = new Uint8Array(0);
      (async () => {
        try {
          for (;;) {
            const { done, value } = await t.downReader.read();
            if (done || talk !== t) break;
            const buf = new Uint8Array(carry.length + value.length);
            buf.set(carry); buf.set(value, carry.length);
            const usable = buf.length - (buf.length % 2);
            if (usable < 2) { carry = buf.slice(); continue; }
            const frames = Math.floor(usable / 2);
            const view = new DataView(buf.buffer, buf.byteOffset, usable);
            const audio = ctx.createBuffer(1, frames, 16000);
            const ch = audio.getChannelData(0);
            let sum = 0, sumRaw = 0, dSq = 0, peak = 0, zc = 0, prev = 0;
            for (let i = 0; i < frames; i++) {
              const raw = view.getInt16(i * 2, true);
              const v = raw / 32768;
              ch[i] = v; sum += v * v; sumRaw += raw * raw;
              const av = Math.abs(raw);
              if (av > peak) peak = av;
              if (i && ((raw >= 0) !== (prev >= 0))) zc++;
              const d = raw - prev; dSq += d * d;
              prev = raw;
            }
            // 刺耳高频爆音保护：ESP 双 I2S 并发采集偶发满幅近 Nyquist 坏帧（hf≈1.4、peak≈32767）。
            // 语音/440Hz 测试音 hf 通常 <0.3，用高频差分能量比 + 峰值判定，不受低频声音掩盖，
            // 命中即整块静音，避免网页播放刺耳伤耳。
            const zcr = frames > 1 ? zc / (frames - 1) : 0;
            const hf = sumRaw > 0 ? Math.sqrt(dSq / frames) / Math.sqrt(sumRaw / frames) : 0;
            if (peak > 12000 && (hf > 0.5 || zcr > 0.35)) {
              ch.fill(0);
              espTalkMeter('esp-talk-bar-down', 0);
            } else {
              espTalkMeter('esp-talk-bar-down', Math.sqrt(sum / frames));
            }
            // 落后时最小空隙恢复（避免每帧 20ms 空白造成断续）；积压过大时拉回防延迟累积。
            if (playNextAt < ctx.currentTime + 0.01) playNextAt = ctx.currentTime + 0.01;
            else if (playNextAt > ctx.currentTime + 0.4) playNextAt = ctx.currentTime + 0.12;
            const src = ctx.createBufferSource();
            src.buffer = audio; src.connect(gain);
            src.start(playNextAt);
            playNextAt += frames / 16000;
            carry = buf.slice(usable);
          }
        } catch (e) { if (talk === t) espTalkCleanup('监听中断：' + e.message); }
      })();
      // 上行：ScriptProcessor 采集麦克风 → 线性重采样到 16k → 同端口 WebSocket 二进制帧。
      // 后台是 HTTP/1.1 明文，Chrome/Edge 会拒绝 ReadableStream fetch（Failed to fetch 且请求不发出）。
      const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const upWs = new WebSocket(wsProto + '//' + location.host
        + '/api/admin/esp/talk/ws-up?sessionId=' + encodeURIComponent(sid));
      t.upWs = upWs;
      upWs.onerror = () => { if (talk === t) espTalkCleanup('麦克风流中断：WebSocket 连接失败'); };
      upWs.onclose = async (ev) => {
        if (talk !== t) return;
        // 4000 是服务端 endSession 主动关闭浏览器麦克风 WS 的信号，不是故障原因。
        // 从通话历史取回真实结束原因（如「设备上行链路中断」），避免误报「麦克风流中断」。
        if (ev && ev.code === 4000) {
          try {
            const res = await api('/api/admin/esp/talk/history');
            if (talk !== t) return;
            const items = Array.isArray(res && res.items) ? res.items : [];
            const h = items.find((x) => x && x.id === (t.session && t.session.id));
            espTalkCleanup('通话已结束：' + (h && h.reason ? h.reason : '远端断开'));
            return;
          } catch (_) {}
        }
        if (talk === t) espTalkCleanup('麦克风流中断：连接已关闭' + (ev && ev.code ? ' (' + ev.code + ')' : ''));
      };
      t.srcNode = ctx.createMediaStreamSource(t.micStream);
      t.procNode = ctx.createScriptProcessor(1024, 1, 1);
      t.sinkNode = ctx.createGain();
      t.sinkNode.gain.value = 0;
      t.procNode.onaudioprocess = (ev) => {
        if (talk !== t || t.upWs?.readyState !== WebSocket.OPEN) return;
        const input = ev.inputBuffer.getChannelData(0);
        const ratio = ctx.sampleRate / 16000;
        const outFrames = Math.max(1, Math.floor(input.length / ratio));
        const bytes = new Uint8Array(outFrames * 2);
        const view = new DataView(bytes.buffer);
        let sum = 0;
        const muted = $('esp-talk-mic')?.checked === false;
        for (let i = 0; i < outFrames; i++) {
          const pos = i * ratio;
          const i0 = Math.floor(pos);
          const frac = pos - i0;
          const v = muted ? 0 : (input[i0] * (1 - frac) + (input[Math.min(i0 + 1, input.length - 1)] || 0) * frac);
          const s = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
          view.setInt16(i * 2, s, true);
          sum += v * v;
        }
        espTalkMeter('esp-talk-bar-up', Math.sqrt(sum / outFrames));
        try { t.upWs.send(bytes); } catch (_) {}
      };
      t.srcNode.connect(t.procNode);
      t.procNode.connect(t.sinkNode);
      t.sinkNode.connect(ctx.destination);
    };
    $('esp-talk-start')?.addEventListener('click', async () => {
      const device = $('ai-test-dev')?.value || '';
      if (!device) { toast('请先选择要拨打的 ESP 主机', 'err'); return; }
      if (talk) { toast('已有对讲进行中，请先挂断', 'err'); return; }
      if (!confirm('将让所选 ESP 主机自动接听并开启实时双向 PCM 对讲（不经 STT/LLM/TTS），同时录制双方音频供回听。浏览器会请求麦克风权限，请确认有权录制现场声音并避免啸叫。是否继续？')) return;
      const btn = $('esp-talk-start');
      if (btn) btn.disabled = true;
      espTalkLoadHistory();
      espTalkStatus('准备音频权限…');
      let t = null;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx || !navigator.mediaDevices?.getUserMedia || !window.ReadableStream)
          throw new Error('当前浏览器不支持实时音频采集，请使用最新版 Chrome / Edge');
        t = { session: null, ctx: new AudioCtx(), micStream: null, pollTimer: null, uiTimer: null,
              upWs: null, downReader: null, startedAt: 0 };
        await t.ctx.resume();
        t.micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
        talk = t;
        const body = {
          deviceId: device, confirmed: true,
          aec: $('esp-talk-aec')?.checked !== false,
          delayMs: Number($('esp-talk-delay')?.value) || 0,
        };
        espTalkStatus('已发起拨打，等待主机自动接听…');
        const session = await api('/api/admin/esp/talk/start', { method: 'POST', body: JSON.stringify(body) });
        t.session = session;
        t.startedAt = session.createdAt || Date.now();
        const live = $('esp-talk-live'); if (live) live.style.display = '';
        const deadline = Date.now() + 95000;
        const poll = async () => {
          if (talk !== t) return;
          try {
            const st = await api('/api/admin/esp/talk/status/' + encodeURIComponent(device));
            if (talk !== t) return;
            if (!st) { espTalkCleanup('通话已结束'); espTalkLoadHistory(); return; }
            t.session = st;
            if (st.state === 'active') {
              if (t.pollTimer) { clearInterval(t.pollTimer); t.pollTimer = null; }
              espTalkStatus('对讲已接通，双向 PCM 实时传输中…');
              await espTalkStartAudio(t);
              if (t.uiTimer) clearInterval(t.uiTimer);
              t.uiTimer = setInterval(() => {
                if (talk !== t) return;
                const el = $('esp-talk-live-status');
                if (el) el.textContent = '通话中 ' + Math.floor((Date.now() - (t.session.startedAt || t.startedAt)) / 1000) + 's · 设备 ' + device;
              }, 1000);
              espTalkLoadHistory();
            } else if (st.state === 'failed' || st.state === 'ended') {
              espTalkCleanup('对讲未接通：' + (st.reason || st.state));
              espTalkLoadHistory();
            } else if (Date.now() > deadline) {
              espTalkCleanup('接听超时（90 秒）');
            }
          } catch (e) { espTalkCleanup('状态查询失败：' + e.message); }
        };
        t.pollTimer = setInterval(poll, 1200);
        poll();
      } catch (error) {
        espTalkCleanup('拨打失败：' + error.message);
        toast('拨打失败：' + error.message, 'err');
      }
    });
    $('esp-talk-hangup')?.addEventListener('click', async () => {
      const device = $('ai-test-dev')?.value || '';
      if (!device) return;
      try {
        await api('/api/admin/esp/talk/hangup', { method: 'POST', body: JSON.stringify({ deviceId: device }) });
        espTalkCleanup('已挂断');
        espTalkLoadHistory();
      } catch (error) { espTalkCleanup('挂断失败：' + error.message); }
    });
    $('esp-talk-history-reload')?.addEventListener('click', espTalkLoadHistory);
    $('esp-talk-history-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-esp-talk-del]');
      if (!btn) return;
      const id = btn.dataset.espTalkDel;
      if (!id || !window.confirm('删除这条对讲记录及其双向录音？')) return;
      try {
        await api('/api/admin/esp/talk/' + encodeURIComponent(id), { method: 'DELETE' });
        espTalkLoadHistory();
      } catch (error) { toast('删除失败：' + error.message, 'err'); }
    });

    $('ai-dev-body')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-ai-clear]');
      if (!btn) return;
      const id = btn.dataset.aiClear;
      if (!window.confirm('清除设备 ' + id + ' 的最近应答？')) return;
      try {
        await api('/api/admin/ai-reply/clear/' + encodeURIComponent(id), { method: 'POST' });
        toast('已清除', 'ok');
        await loadAiDeviceStatus(aiOverview);
      } catch (error) {
        toast('清除失败：' + error.message, 'err');
      }
    });
  }
