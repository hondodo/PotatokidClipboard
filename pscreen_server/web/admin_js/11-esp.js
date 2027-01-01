'use strict';

  // 手动控制（场景）在按键里的引用：只认「智能」页建的手动控制。
  // 自动化有自己的触发条件，不该被按键当动作直接调起来。
  function espSceneOf(sceneId) {
    if (!sceneId) return null;
    return (state.scenes || []).find((item) => item.id === sceneId && item.kind === 'manual') || null;
  }

  const ESP_THEMES = {
    blue: { on: '#6cb6ff' },
    white: { on: '#ffffff' },
    yellow: { on: '#ffd23f' },
  };

  // 电台字幕页标题行：与服务端 esp_radio_title.js 同构，后台预览所见即真机所见。
  const ESP_RADIO_TITLE_DEFAULT = '{station} {time:HH:mm}';
  const ESP_RADIO_TITLE_TOKENS = [
    ['{station}', '当前电台名'],
    ['{time:HH:mm}', '24 小时 时:分'],
    ['{time:yyyy年MM月dd日 HH:mm}', '日期 + 24 小时'],
    ['{time:hh:mm a}', '12 小时 + AM/PM'],
    ['{time:A hh:mm}', '上午/下午 + 12 小时'],
    ['{time:yyyy年MM月dd日 A hh:mm}', '日期 + 上午/下午 + 12 小时'],
  ];

  function espFormatRadioTime(date, fmt) {
    const pad2 = (n) => String(n).padStart(2, '0');
    const h24 = date.getUTCHours();
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    const map = {
      yyyy: String(date.getUTCFullYear()),
      MM: pad2(date.getUTCMonth() + 1),
      dd: pad2(date.getUTCDate()),
      HH: pad2(h24),
      hh: pad2(h12),
      mm: pad2(date.getUTCMinutes()),
      ss: pad2(date.getUTCSeconds()),
      A: h24 < 12 ? '上午' : '下午',
      a: h24 < 12 ? 'AM' : 'PM',
    };
    return String(fmt || '').replace(/yyyy|MM|dd|HH|hh|mm|ss|A|a/g, (token) => map[token]);
  }

  function espRenderRadioTitle(tpl, tzMin, station = '交通广播') {
    // 只换掉 | 与换行、去首尾空白；中间空格按输入原样保留（排版用），与服务端同构。
    const template = String(tpl || '').replace(/[|\r\n]/g, ' ').trim().slice(0, 120)
      || ESP_RADIO_TITLE_DEFAULT;
    const tz = Number.isFinite(Number(tzMin)) ? Number(tzMin) : 480;
    const date = new Date(Date.now() + tz * 60000);
    return template
      .replace(/\{station\}/g, station)
      .replace(/\{time:([^{}]+)\}/g, (_, fmt) => espFormatRadioTime(date, fmt))
      .replace(/\{time\}/g, () => espFormatRadioTime(date, 'HH:mm'))
      .trim();
  }

  // 音乐歌词页标题行：与电台标题模板完全独立，按歌曲元数据 + 设备服务时区时间渲染，默认 {name}。
  const ESP_MUSIC_TITLE_DEFAULT = '{name}';
  const ESP_MUSIC_TITLE_TOKENS = [
    ['{name}', '歌名'],
    ['{artist}', '歌手'],
    ['{album}', '专辑'],
    ['{name} · {artist}', '歌名 · 歌手'],
    ['{name} - {artist} ({album})', '歌名 - 歌手 (专辑)'],
    ['{time:HH:mm}', '24 小时 时:分'],
    ['{time:yyyy年MM月dd日 HH:mm}', '日期 + 24 小时'],
    ['{time:hh:mm a}', '12 小时 + AM/PM'],
    ['{time:A hh:mm}', '上午/下午 + 12 小时'],
    ['{time:yyyy年MM月dd日 A hh:mm}', '日期 + 上午/下午 + 12 小时'],
  ];

  function espRenderMusicTitle(tpl, tzMin, track = { name: '一千零一个愿望', artist: '4 In Love', album: 'First Love' }) {
    // 与服务端 esp_music_title.js 同构，后台预览所见即真机所见。
    const template = String(tpl || '').replace(/[|\r\n]/g, ' ').trim().slice(0, 120)
      || ESP_MUSIC_TITLE_DEFAULT;
    const tz = Number.isFinite(Number(tzMin)) ? Number(tzMin) : 480;
    const date = new Date(Date.now() + tz * 60000);
    const clean = v => String(v || '').replace(/[|\r\n]/g, ' ').trim();
    const name = clean(track.name) || '我的音乐';
    const text = template
      .replace(/\{time:([^{}]+)\}/g, (_, fmt) => espFormatRadioTime(date, fmt))
      .replace(/\{time\}/g, () => espFormatRadioTime(date, 'HH:mm'))
      .replace(/\{name\}/g, name)
      .replace(/\{artist\}/g, clean(track.artist))
      .replace(/\{album\}/g, clean(track.album))
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[（(]\s*[）)]/g, '')
      .trim()
      .replace(/^(\s*[·•\-–—]\s*)+/, '')
      .replace(/(\s*[·•\-–—]\s*)+$/, '')
      .trim();
    return text || name;
  }

  /** 插入标题行占位符弹窗：三段式，挂 dialog-root（body 下 fixed 层）。 */
  function espPickTitleToken(input, tokens, heading, hint, footnote = '') {
    const root = $('dialog-root');
    if (!root || !input) return;
    const layer = document.createElement('div');
    layer.className = 'ent-pick-layer esp-radio-title-layer';
    root.appendChild(layer);
    const close = () => layer.remove();
    layer.innerHTML = `<div class="overlay">
      <div class="card dialog" role="dialog" aria-modal="true">
        <div class="dialog-head"><h3>${esc(heading)}</h3><button class="icon-btn" type="button" data-rt-close>×</button></div>
        <div class="dialog-body">
          <p class="hint">${esc(hint)}</p>
          <div class="esp-radio-token-list" style="display:flex;flex-wrap:wrap;gap:8px;margin:10px 0">
            ${tokens.map(([token, label]) =>
              `<button class="btn small" type="button" data-rt-token="${esc(token)}">${esc(label)} · ${esc(token)}</button>`).join('')}
          </div>
          ${footnote ? `<p class="hint">${esc(footnote)}</p>` : ''}
        </div>
        <div class="dialog-foot"><button class="btn" type="button" data-rt-close>关闭</button></div>
      </div>
    </div>`;
    layer.addEventListener('click', (event) => {
      if (event.target.closest('[data-rt-close]') || event.target.classList.contains('overlay')) return close();
      const btn = event.target.closest('[data-rt-token]');
      if (!btn) return;
      const token = btn.dataset.rtToken;
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      input.value = input.value.slice(0, start) + token + input.value.slice(end);
      input.focus();
      input.setSelectionRange(start + token.length, start + token.length);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      close();
    });
  }

  function espPickRadioTitleToken(input) {
    espPickTitleToken(input, ESP_RADIO_TITLE_TOKENS, '插入标题行占位符',
      '点击插入到光标处；普通文字（如「直播中」）直接写在模板里即可。时间按设备服务时区计算。',
      '格式符（大小写敏感）：yyyy 年 / MM 月 / dd 日 / HH 24 小时 / hh 12 小时 / mm 分 / ss 秒 / A 上午·下午 / a AM·PM。');
  }

  function espPickMusicTitleToken(input) {
    espPickTitleToken(input, ESP_MUSIC_TITLE_TOKENS, '插入音乐标题行占位符',
      '点击插入到光标处；普通文字直接写在模板里即可。该模板只对音乐歌词生效，与电台标题模板独立，时间按设备服务时区计算。',
      '时间格式符（大小写敏感）：yyyy 年 / MM 月 / dd 日 / HH 24 小时 / hh 12 小时 / mm 分 / ss 秒 / A 上午·下午 / a AM·PM。字段为空时，多余的连接符（· / -）与空括号会自动清理；超宽自动跑马灯。');
  }

  // 常用 HA 动作（带参写法与服务端白名单一致）。当前配置不在列表里时，
  // 下拉会把原值补在最前面，不会被静默改掉。
  const ESP_HA_ACTIONS = [
    ['toggle', '切换'],
    ['turn_on', '开'],
    ['turn_off', '关'],
    ['run', '执行'],
    ['set_temperature(+0.5)', '温度 +'],
    ['set_temperature(-0.5)', '温度 −'],
    ['set_hvac_mode', '空调模式'],
    ['set_percentage(+25)', '数值 +'],
    ['set_percentage(-25)', '数值 −'],
    ['brightness(+10)', '亮度 +'],
    ['brightness(-10)', '亮度 −'],
    ['color_temp(+500)', '色温 +'],
    ['color_temp(-500)', '色温 −'],
    ['fan_percentage(+25)', '风扇档位 +'],
    ['fan_percentage(-25)', '风扇档位 −'],
    ['light_brightness(+10)', '灯亮度 +'],
    ['light_brightness(-10)', '灯亮度 −'],
    ['fan_oscillate(true)', '开启摇头'],
    ['fan_oscillate(false)', '关闭摇头'],
    ['set_position(+25)', '开合 +'],
    ['set_position(-25)', '开合 −'],
    ['volume_up', '音量 +'],
    ['volume_down', '音量 −'],
    ['volume_mute', '静音'],
    ['media_play_pause', '播放/暂停'],
    ['media_next_track', '下一集'],
    ['media_previous_track', '上一集'],
    ['select_source', '切换信源'],
    ['notify', '打开应用'],
    ['next_effect', '下个效果'],
    ['press', '触发'],
  ];

  // 需要参数的动作：选了它却没填参数，HA 会直接 400，所以行内补一个参数输入框。
  const ESP_HA_PARAM_ACTIONS = new Set([
    'set_temperature', 'set_operation_mode', 'set_hvac_mode', 'set_percentage',
    'select_option', 'number_set', 'brightness', 'next_effect', 'next_option',
    'color_temp', 'set_position', 'volume_set', 'select_source', 'notify', 'fan_mode',
  ]);

  // 录音键细分模式：与服务端 ESP_REC_MODES 一一对应。
  // 标签按「这个键实际做什么」写，不再用固件函数名；每项配一句行为说明，配置时不必猜。
  const ESP_REC_MODE_LABELS = [
    ['record', '录音'],
    ['quick', '立即发送录音'],
    ['send', '（旧）发送当前录音'],   // 存量配置回显用，下拉已不展示
    ['delete', '丢弃当前录音'],
    ['replay', '重听当前未发送录音'],
    ['inbox', '新留言（打开即播）'],
    ['inbox_prev', '留言上一条（切条即播）'],
    ['inbox_next', '留言下一条（切条即播）'],
    ['inbox_play', '重播当前留言'],
    ['list', '本机录音（打开即播）'],
    ['list_prev', '录音上一条（切条即播）'],
    ['list_next', '录音下一条（切条即播）'],
    ['list_play', '重播当前录音'],
    ['ai_talk', '智能提问（提问/提交切换）'],
    ['ai_talk_silence', '智能提问（自动检测静音提交）·实验'],
    ['ai_abort', '智能应答-中断'],
    ['ai_replay', '智能应答-重播'],
  ];
  // 行为说明：紧跟在下拉下方展示，解决「名字看不出前置条件/实际行为」的问题。
  const ESP_REC_MODE_HINT = {
    record: '点按切换：第一下开始录音，第二下停止并回放，回放完 5 秒自动发送；等待期可用「立即发送录音」或「丢弃当前录音」提前处理。物理键和 433 遥控都能用。仅主机可用。',
    quick: '回放或 5 秒等待期内按下=立即中断并发送，本身不含录音；单击/双击/长按都可自由配置。仅主机可用。',
    send: '旧版「发送当前录音」，等价于「立即发送录音」；新配置请改用后者。',
    delete: '回放或 5 秒等待期内按下=立即中断并删除，可重新录制；空闲时按下无效果。',
    replay: '重听还在设备上、尚未发送的那条录音（试听或 5 秒等待期内都能按，从头重播并重新计时）。与「重播当前录音」不同：那个只播后台已保存的旧录音。空闲时按下无效果。仅主机可用，需固件 oled-7.58。',
    inbox: '打开新留言列表，按时间从旧到新依次播放全部未读；没有未读时只播最新一条。其它留言键会中断连播；已播的标为已读、没播的保持未读，下次按下接着播。仅主机可用。',
    inbox_prev: '切到新留言上一条并立即播放，会中断未读连播。不在留言列表时会自动打开并依次播放全部未读。仅主机可用。',
    inbox_next: '切到新留言下一条并立即播放，会中断未读连播。不在留言列表时会自动打开并依次播放全部未读。仅主机可用。',
    inbox_play: '重播当前这条新留言（不切条），会中断未读连播。不在留言列表时会自动打开并依次播放全部未读。仅主机可用。',
    list: '打开本机录音列表并立即播放最新一条。仅主机可用，从机无录音。',
    list_prev: '切到本机录音上一条并立即播放。不在录音列表时会自动打开并播最新一条。仅主机可用。',
    list_next: '切到本机录音下一条并立即播放。不在录音列表时会自动打开并播最新一条。仅主机可用。',
    list_play: '重播当前这条本机录音（不切条）。不在录音列表时会自动打开并播最新一条。仅主机可用。',
    ai_talk: '智能应答提问键：空闲时按下=开始录音，屏幕显示「聆听中」并计时；录音中再按一次=提交，直接上传后台（不回放、不等待），屏幕显示「思考中」，后台识别→DeepSeek 回答→合成语音后逐句下发播放并显示文字。录满「单条录音上限」秒数自动提交。物理键和 433 遥控都能用。需先在「智能应答」页配置密钥并启用。仅主机可用。',
    ai_abort: '随时中断智能应答：录音中=丢弃录音、思考中=放弃本次提问、播放中=停止播放，均立即回到空闲。中断后提问会开启新一轮会话。空闲时按下无效果。仅主机可用。',
    ai_talk_silence: '实验功能：与「智能提问（提问/提交切换）」相同的问答流程，但说完约 1.2 秒不说话就自动收尾并提交，不用再按一次。按一次开始录音（屏幕显示「聆听中」），本地按音量判断有没有开口；后悔了再按一次仍然可以提前提交。8 秒内没有检测到说话（或说话不足 0.3 秒）会直接取消，避免把静音传上去。仅主机可用，需固件 oled-7.99 及以上；环境噪音大时可能误判，先小范围试用。',
    ai_replay: '重播上一条智能应答的语音和文字，不重新提问、不走 AI。播完自动回到空闲；播放中按「中断」可停止。仅主机可用。',
  };
  // 下拉分组：留言 / 录音各自成套（打开+上一条+下一条+重播），录音与发送单独一组。
  // 旧的通用 prev/next/play 保留服务端解析兼容老配置，但不再在下拉里展示。
  const ESP_REC_MODE_GROUPS = [
    ['收听留言', ['inbox', 'inbox_prev', 'inbox_next', 'inbox_play']],
    ['收听录音', ['list', 'list_prev', 'list_next', 'list_play']],
    ['录音与发送', ['record', 'replay', 'quick', 'delete']],
    ['智能应答', ['ai_talk', 'ai_talk_silence', 'ai_abort', 'ai_replay']],
  ];
  // 433 遥控槽位录音限制：oled-7.42 起固件已支持点按录音/采集（不再要求长按物理键），
  // 故清空此集合放开配置。保留结构与判断分支，未来若需重新限制只需把动作码加回集合。
  const ESP_REC_MODE_RF_DISABLED = new Set();
  // 语音 4 键推荐布局：一次配齐「听留言 + 下一条 + 录音 + 发送」，免去理解依赖关系。
  const ESP_VOICE_LAYOUT = [
    ['inbox', '听新留言'],
    ['inbox_next', '留言下一条'],
    ['record', '录音（回放+自动发）'],
    ['quick', '立即发送录音'],
  ];

  // 语音通话动作：与服务端 ESP_TALK_ACTIONS 一致，下发固件统一带 talk_ 前缀。
  // 来电页 / 拨号页与普通页「拨号」键共用这一组动作。
  const ESP_TALK_ACTIONS = [
    ['answer', '接听'], ['hangup', '挂断'], ['dial', '拨号'],
    ['backspace', '删除'], ['confirm', '确定拨号'],
    ...Array.from({ length: 10 }, (_, i) => [String(i), `数字 ${i}`]),
  ];
  const ESP_TALK_NAME = Object.fromEntries(ESP_TALK_ACTIONS);
  const ESP_SPECIAL_LABELS = { incoming: '来电页', dial: '拨号页' };
  const ESP_SPECIAL_TIPS = {
    incoming: '特殊页：来电时自动跳转，普通状态下无法进入。显示来电号码与昵称（来自通讯录），响铃 60 秒；铃声按设备从「我的音乐」选择。用下方按键配置接听 / 挂断。',
    dial: '特殊页：在普通页按「拨号」键进入，普通状态下无法直接进入。数字键 0~9 自由配置（每页最多 8 个槽位），「删除」退格，「确定拨号」发出 3 位号码；拨出后该键变为挂断。20 秒无新操作自动退出，按「挂断」立即挂断并退出。',
  };

  // 三手势：单击是按键固有能力（不可关闭），双击 / 长按各自独立开关 + 独立动作。
  // 双击 / 长按未勾选即不执行，即使动作字段里还留着上次配置的内容。
  // 勾了双击，单击要等约 500ms 判定；双击 / 长按都不勾时按下即触发单击。
  const ESP_GESTURE_LABELS = { single: '单击', double: '双击', long: '长按' };
  const ESP_GESTURE_KEYS = ['single', 'double', 'long'];

  function espEmptyGesture() {
    return {
      on: false, kind: 'ha', action: 'toggle', param: '',
      entityId: '', sceneId: '', remoteTarget: '', recMode: '',
    };
  }

  /** 旧配置没有 gestures 字段：补一份默认结构，避免渲染时到处判空。 */
  function espEnsureGestures(button) {
    if (!button.gestures || typeof button.gestures !== 'object') button.gestures = {};
    const g = button.gestures;
    if (!g.single || typeof g.single !== 'object') {
      g.single = {
        on: false, kind: button.kind || 'ha', action: button.action || 'toggle',
        param: button.param || '', entityId: button.entityId || '',
        sceneId: button.sceneId || '', remoteTarget: button.remoteTarget || '',
        recMode: button.recMode || '',
      };
    }
    if (!g.double || typeof g.double !== 'object') g.double = espEmptyGesture();
    if (!g.long || typeof g.long !== 'object') g.long = espEmptyGesture();
    // 单击固定开放：界面不提供关闭入口，旧配置回显时也强制打开。
    g.single.on = true;
    return g;
  }

  /**
   * oled-7.57 起录音改为点按 toggle（短按开始、再按停止），长按不再被固件占用。
   * 所有按键的双击 / 长按都可自由配置；保留此函数仅为兼容旧调用点。
   */
  function espRecLongLocked(button) {
    return false;
  }

/** 单击动作以行内编辑器（顶层字段）为准，双击/长按用 gestures 里的副本。 */
  function espGestureSpec(button, key) {
    espEnsureGestures(button);
    if (key === 'single') {
      return {
        on: !!button.gestures.single.on,
        kind: button.kind || 'ha', action: button.action || 'toggle',
        param: button.param || '', entityId: button.entityId || '',
        sceneId: button.sceneId || '', remoteTarget: button.remoteTarget || '',
        recMode: button.recMode || '',
      };
    }
    return button.gestures[key];
  }

  /** 一句话描述某个手势会做什么，显示在按键行里。 */
  function espGestureSummary(spec) {
    if (spec && spec.kind === 'music') return musicActionSummary(spec.param);
    if (spec && spec.kind === 'talkcode') return '配对码 · 屏幕显示8位数字';
    if (spec && spec.kind === 'talk') return `语音通话 · ${ESP_TALK_NAME[spec.action] || spec.action || '未选择'}`;
    if (!spec) return '未配置';
    if (spec.kind === 'rec') {
      const pair = ESP_REC_MODE_LABELS.find(([value]) => value === (spec.recMode || 'record'));
      return `语音 · ${pair ? pair[1] : (spec.recMode || '录音')}`;
    }
    if (spec.kind === 'scene') {
      const scene = espSceneOf(spec.sceneId);
      return `手动控制 · ${scene ? scene.name : '未选择'}`;
    }
    if (spec.kind === 'remote') {
      const dev = espRemoteDeviceOf(spec.remoteTarget || '');
      const cap = dev && (dev.capabilities || []).find((item) => item.cmd === spec.action);
      return `遥控 · ${cap ? cap.label : (spec.action || '未选择')}`;
    }
    if (spec.kind === 'sys') {
      const pair = ESP_SYS_ACTION_LABELS.find(([value]) => value === spec.action);
      return `系统 · ${pair ? pair[1] : spec.action}`;
    }
    const act = `${spec.action || '未选择'}${spec.param ? `(${spec.param})` : ''}`;
    return spec.entityId ? `${act} · ${spec.entityId}` : act;
  }

  /** 手势动作的保存格式：与服务端 normalizeEspGestures 对齐。 */
  function espGesturePayload(spec) {
    const s = spec || espEmptyGesture();
    if (s.kind === 'music') return { on: s.on === true, kind: 'music', action: 'music', param: s.param || '{}', entityId: '', sceneId: '', remoteTarget: '', recMode: '' };
    if (s.kind === 'talkcode') return { on: s.on === true, kind: 'talkcode', action: 'talkcode', param: '', entityId: '', sceneId: '', remoteTarget: '', recMode: '' };
    if (s.kind === 'talk') return { on: s.on === true, kind: 'talk', action: s.action || 'answer', param: '', entityId: '', sceneId: '', remoteTarget: '', recMode: '' };
    return {
      on: s.on === true,
      kind: s.kind === 'sys' ? 'sys' : s.kind === 'remote' ? 'remote'
        : s.kind === 'scene' ? 'scene' : s.kind === 'rec' ? 'rec' : s.kind === 'talkcode' ? 'talkcode' : 'ha',
      sceneId: s.kind === 'scene' ? (s.sceneId || '') : '',
      remoteTarget: s.kind === 'remote' ? (s.remoteTarget || '') : '',
      action: s.kind === 'rec' ? (s.recMode || 'record')
        : s.kind === 'remote' ? (s.action || '')
          : s.kind === 'sys' ? (s.action || 'next_page')
            : s.kind === 'scene' ? 'run'
              : s.kind === 'talkcode' ? 'talkcode'
                : `${s.action || 'toggle'}${s.param ? `(${s.param})` : ''}`,
      recMode: s.kind === 'rec' ? (s.recMode || 'record') : '',
      param: s.kind === 'ha' ? (s.param || '') : '',
      entityId: s.kind === 'ha' ? (s.entityId || '') : '',
    };
  }

  function espUid(prefix) {
    return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }

  // 每页状态栏配置：新增项容忍旧配置缺字段，默认值与服务端 normalizeEspStatusBar 保持一致。
  function espStatusBarOf(page) {
    const raw = (page && page.statusBar) || {};
    const on = (key, def) => (raw[key] === undefined ? def : raw[key] !== false);
    return {
      enabled: on('enabled', true),
      showPage: on('showPage', true),
      showTime: on('showTime', true),
      showWifiIcon: on('showWifiIcon', true),
      showRssi: on('showRssi', false),
      showIp: on('showIp', false),
      showBatt: on('showBatt', false),
      showVolt: on('showVolt', false),
    };
  }

  /**
   * 4 个模板位与显示开关的关系（与服务端 / 固件同口径）：
   * - 主/副状态：恒定可用；
   * - 行3：页面名或按键提示隐藏一个就开放；
   * - 行4：两个都隐藏才开放。
   * 「逐个开放」是为了避免用户编辑了真机看不到的行。
   */
  function espRowVisibility(page) {
    const showTitle = !page || page.showTitle !== false;
    const showKeys = !page || page.showKeys !== false;
    return {
      showTitle,
      showKeys,
      line3: !showTitle || !showKeys,
      line4: !showTitle && !showKeys,
    };
  }

  function newEspPage(index, special = '') {
    return {
      id: special || espUid('p'),
      name: ESP_SPECIAL_LABELS[special] || `页面 ${index + 1}`,
      icon: '',
      special,
      deviceType: '',
      bindings: { main: '', s1: '', s2: '' },
      // 自定义显示模板 + 值替换（留空 = 走设备类型字典）
      tplMain: '',
      tplSub: '',
      tplLine3: '',
      tplLine4: '',
      showTitle: true,
      showKeys: true,
      valueMap: '',
      entityValueMap: '',
      // 绑定的遥控设备（中控/电视主键）；空串 = 普通 HA 页面。
      remoteTarget: '',
      buttons: [],
      loop: true,
      idle: 0,
      statusBar: espStatusBarOf(null),
      image: { data: '', invert: false, enabled: false },
    };
  }

  /** 特殊页默认按键：与服务端 defaultEspSpecialPage 保持一致。 */
  function espDefaultSpecialPage(kind) {
    const page = newEspPage(0, kind);
    const btn = (id, name, action, slot) => ({
      id, name, label: name, kind: 'talk', action, param: '',
      entityId: '', sceneId: '', remoteTarget: '', recMode: '', slot, enabled: true,
    });
    page.buttons = kind === 'incoming'
      ? [btn('inc_answer', '接听', 'answer', 1), btn('inc_hangup', '挂断', 'hangup', 2)]
      : [
        ...['1', '2', '3', '4', '5', '6'].map((d, i) => btn('dial_' + d, d, d, i + 1)),
        btn('dial_back', '删除', 'backspace', 7),
        btn('dial_ok', '确定拨号', 'confirm', 8),
      ];
    return page;
  }

  /**
   * 上传图片 → 128×64 1-bit 行优先点阵（每行 16 字节，MSB 在前），base64 输出。
   * 与固件 drawImageBits / 服务端 IMG| 协议共用同一格式；不做灰度，阈值二值化。
   */
  function espImageToBits(file) {
    return new Promise((resolve, reject) => {
      if (!file) return reject(new Error('未选择图片'));
      if (file.size > 2 * 1024 * 1024) return reject(new Error('原图请选 2MB 以内'));
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('图片格式无法识别'));
        img.onload = () => {
          const cv = document.createElement('canvas');
          cv.width = 128;
          cv.height = 64;
          const c = cv.getContext('2d', { willReadFrequently: true });
          c.fillStyle = '#fff';
          c.fillRect(0, 0, 128, 64);
          // 透明底按白处理，避免 PNG 透明区被二值化成一片黑点。
          c.drawImage(img, 0, 0, 128, 64);
          const data = c.getImageData(0, 0, 128, 64).data;
          const bits = new Uint8Array(1024);
          for (let y = 0; y < 64; y += 1) {
            for (let x = 0; x < 128; x += 1) {
              const i = (y * 128 + x) * 4;
              // 透明像素无论 RGB 是什么都当白底。
              const a = data[i + 3] / 255;
              const gray = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) * a + 255 * (1 - a);
              if (gray < 128) bits[y * 16 + (x >> 3)] |= 0x80 >> (x & 7);
            }
          }
          let bin = '';
          for (let i = 0; i < bits.length; i += 4096) {
            bin += String.fromCharCode.apply(null, bits.subarray(i, i + 4096));
          }
          resolve(btoa(bin));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /** 预览解码：base64 → 1024 字节点阵，反色由预览端按位取反，与固件一致。 */
  function espDecodeImageBits(data, invert) {
    if (!data) return null;
    let bin;
    try { bin = atob(String(data).replace(/[^A-Za-z0-9+/=]/g, '')); } catch (error) { return null; }
    if (bin.length < 1024) return null;
    const bits = new Uint8Array(1024);
    for (let i = 0; i < 1024; i += 1) bits[i] = bin.charCodeAt(i) & 0xff;
    if (invert) for (let i = 0; i < 1024; i += 1) bits[i] = ~bits[i] & 0xff;
    return bits;
  }

  async function loadEspDevices(force = false) {
    if (state.espDevices && !force) return state.espDevices;
    // 复用 overview 里的机器列表，筛出 ESP 设备（platform 含 esp 或名字带小屏）。
    let machines = state.overview && state.overview.machines;
    if (!machines) {
      const data = await api('/api/admin/overview');
      state.overview = data;
      machines = data.machines || [];
    }
    state.espDevices = machines.filter((m) => {
      const p = String(m.platform || '').toLowerCase();
      return p.includes('esp') || String(m.model || '').toLowerCase().includes('oled')
        || (m.espPages && m.espPages.length > 0);
    });
    if (!state.espDevices.length && machines.length) state.espDevices = machines.slice(); // 兜底：全列出来也能配
    if (state.espDevices.length && !state.espDevEditId) state.espDevEditId = state.espDevices[0].id;
    renderEspDevices();
    return state.espDevices;
  }

  let espPresenceTimer = null;

  const espPad2 = (n) => String(n).padStart(2, '0');

  /** 感应时间：当天只显示时分秒，跨天补 MM-DD，避免把「昨天 23:57」读成今天。 */
  function espClock(ts) {
    const ms = Number(ts) || 0;
    if (!ms) return '—';
    const d = new Date(ms);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear()
      && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const hms = `${espPad2(d.getHours())}:${espPad2(d.getMinutes())}:${espPad2(d.getSeconds())}`;
    return sameDay ? hms : `${espPad2(d.getMonth() + 1)}-${espPad2(d.getDate())} ${hms}`;
  }

  function espAgo(ts) {
    const ms = Number(ts) || 0;
    if (!ms) return '';
    const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (sec < 60) return `${sec} 秒前`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min} 分钟前`;
    const hour = Math.floor(min / 60);
    if (hour < 24) return `${hour} 小时前`;
    return `${Math.floor(hour / 24)} 天前`;
  }

  /**
   * 人体感应摘要：有人时以「进入」为主，无人时以「离开」为主，另一个时间跟在后面。
   * 时间只在 0/1 跳变时刷新（服务端保证），所以「离开 xx」就是人走后那一刻。
   * 侧栏很窄，返回带 .pir-seg 的片段：每段时间整体不折断，换行只发生在 ` · ` 处，
   * 避免出现「离开 00:03:50（45 秒前）进…」被省略号截断的情况。
   */
  function espPresenceLine(pir) {
    if (!pir) return '';
    const enter = pir.lastEnterAt ? `进入 ${espClock(pir.lastEnterAt)}` : '';
    const leave = pir.lastLeaveAt ? `离开 ${espClock(pir.lastLeaveAt)}` : '';
    const main = pir.present ? enter : leave;
    const other = pir.present ? leave : enter;
    const ago = pir.present ? espAgo(pir.lastEnterAt) : espAgo(pir.lastLeaveAt);
    if (!main) return esc(pir.present ? '已上报有人（无进入时间）' : '还没有人进入过');
    const segs = [`${esc(main)}（${esc(ago)}）`];
    if (other) segs.push(esc(other));
    return segs.map((text) => `<span class="pir-seg">${text}</span>`).join('<span class="pir-sep">·</span>');
  }

  /** 感应行的 hover 提示：进入 / 离开 / 最近一次心跳（状态更新时间）。 */
  function espPirTitle(pir) {
    if (!pir) return '设备未接感应或还没上报过';
    return `最近进入 ${espClock(pir.lastEnterAt)} · 最近离开 ${espClock(pir.lastLeaveAt)} · 状态更新 ${espClock(pir.updatedAt)}`;
  }

  function renderEspDevices() {
    const list = $('espdev-list');
    if (!list || !state.espDevices) return;
    list.innerHTML = state.espDevices.map((dev) => {
      const active = dev.id === state.espDevEditId ? ' active' : '';
      const pages = dev.espPages || [];
      const tag = pages.length ? `${pages.length} 页` : '未配置';
      // 人体感应：四态（有人/无人/休眠/离线）由服务端归一化后下发。
      const pir = dev.espPresence;
      const stateText = dev.presenceText || (pir ? (pir.present ? '有人' : '无人') : '');
      const stateClass = dev.presenceState === 'present' ? ' pir-on'
        : (dev.presenceState === 'sleep' ? ' pir-sleep' : '');
      const stateTitle = dev.presenceState === 'sleep'
        ? '深睡从机休眠中，自动化按「无人」判定；人来了 PIR 会唤醒并立刻上报'
        : (dev.presenceState === 'unknown' ? '心跳超时，感应状态已冻结，自动化不判定' : '');
      // 标签常驻占位：新上报时增量更新就能显示出来，不必整列表重渲染。
      const pirTag = stateText
        ? `<span class="tag${stateClass}" data-pir${stateTitle ? ` title="${stateTitle}"` : ''}>${stateText}</span>`
        : '<span class="tag" data-pir style="display:none"></span>';
      const pirLine = espPresenceLine(pir);
      // 电量：从机休眠前上报 batteryMv；未接检测脚时不显示。
      const batteryTag = dev.batteryMv > 0
        ? `<span class="tag" title="电池电压">${esc((dev.batteryMv / 1000).toFixed(2))}V</span>`
        : '';
      return `<div class="espdev-item${active}" data-id="${esc(dev.id)}">`
        + `<span class="espdev-name">${esc(dev.name || dev.id)}</span>`
        + `<span class="espdev-tags">${pirTag}<span class="tag">${esc(dev.role === 'slave' ? '从机' : '主机')}</span>${batteryTag}<span class="tag">${esc(tag)}</span></span>`
        + `<span class="espdev-pir" title="${esc(espPirTitle(pir))}">${pirLine || '感应未上报'}</span>`
        + '</div>';
    }).join('');
    list.querySelectorAll('.espdev-item').forEach((el) => {
      el.addEventListener('click', async () => {
        state.espDevEditId = el.dataset.id;
        renderEspDevices();
        await openEspDevEditor(state.espDevEditId);
      });
    });
    $('espdev-meta').textContent = `${state.espDevices.length} 台 ESP 设备`;
    ensureEspPresencePolling();
  }

  /**
   * 只覆盖感应那一块，不重建整个列表——高频轮询时不会打断 hover 提示和点击。
   */
  function applyEspPresence(dev) {
    const list = $('espdev-list');
    if (!list) return;
    const id = (window.CSS && CSS.escape) ? CSS.escape(dev.id) : String(dev.id);
    const item = list.querySelector(`.espdev-item[data-id="${id}"]`);
    if (!item) return;
    const pir = dev.espPresence;
    const tagEl = item.querySelector('.tag[data-pir]');
    if (tagEl) {
      tagEl.textContent = dev.presenceText || (pir.present ? '有人' : '无人');
      tagEl.classList.toggle('pir-on', dev.presenceState === 'present');
      tagEl.classList.toggle('pir-sleep', dev.presenceState === 'sleep');
      tagEl.style.display = '';
    }
    const lineEl = item.querySelector('.espdev-pir');
    if (lineEl) {
      lineEl.innerHTML = espPresenceLine(pir) || '感应未上报';
      lineEl.title = espPirTitle(pir);
    }
  }

  /**
   * 感应状态轮询：只在列表可见时跑，切到别的标签页自动空转返回。
   * 固件在电平跳变时立刻上报，链路是秒级的，所以这里 4 秒一次就接近「实时」；
   * 走轻量接口 /api/admin/esp/presence（只回 id + espPresence）。
   */
  async function refreshEspPresence() {
    const list = $('espdev-list');
    if (!list || !state.espDevices || list.offsetParent === null) return;
    if (document.visibilityState === 'hidden') return;
    const data = await api('/api/admin/esp/presence');
    const rows = data.devices || [];
    for (const dev of state.espDevices) {
      const fresh = rows.find((item) => item.id === dev.id);
      if (!fresh || !fresh.espPresence) continue;
      dev.espPresence = fresh.espPresence;
      dev.online = fresh.online !== false;
      dev.presenceState = fresh.presenceState || '';
      dev.presenceText = fresh.presenceText || '';
      applyEspPresence(dev);
    }
  }

  function ensureEspPresencePolling() {
    if (espPresenceTimer) return;
    espPresenceTimer = setInterval(() => {
      refreshEspPresence().catch(() => {}); // 瞬时失败不打扰，下一轮再说
    }, 4000);
  }

  let espDevDraft = null;

  function espActivePage() {
    if (!espDevDraft) return null;
    return espDevDraft.pages.find((p) => p.id === espDevDraft.activePageId) || espDevDraft.pages[0] || null;
  }

  /** 遥控设备目录（中控/电视）：一设备一实体，含能力表与实时状态。 */
  // 与智能页共用 state.espRemoteDevices 这一份缓存。刷新失败时保留旧值，
  // 不要把缓存清成 []——否则选项会「第一次能看到、刷新失败后就没了」。
  async function loadEspRemoteDevices(force = false) {
    if (state.espRemoteDevices && !force) {
      state.smartRemote = state.espRemoteDevices;
      return state.espRemoteDevices;
    }
    try {
      const data = await api('/api/admin/remote/devices');
      state.espRemoteDevices = data.devices || [];
    } catch (error) {
      // 保留上一次成功加载的目录；只有从未加载过才留空，让界面给出正确提示。
    }
    state.smartRemote = state.espRemoteDevices;
    return state.espRemoteDevices;
  }

  function espRemoteDeviceOf(deviceId) {
    if (!deviceId) return null;
    return (state.espRemoteDevices || []).find((item) => item.deviceId === deviceId) || null;
  }

  /** 遥控命令的默认参数：枚举取第一项，数字取最小值（通常 0），文本留空。 */
  function espDefaultRemoteParam(cap) {
    const arg = cap && cap.args && cap.args[0];
    if (!arg) return '';
    if (arg.type === 'number') return String(arg.min == null ? 0 : arg.min);
    if (arg.type === 'text') return '';
    const first = (arg.options || [])[0];
    return first ? first.value : '';
  }

  // 遥控设备状态标签：模板快捷插入。字段与服务端 REMOTE_STATE_FIELDS 对齐。
  const ESP_REMOTE_TAGS = [
    ['page', '当前页'],
    ['channel', '当前频道'],
    ['volume', '当前音量'],
    ['sleep', '定时开关'],
    ['sleepLeft', '定时剩余'],
    ['recchannel', '录制频道'],
    ['rectime', '已录时长'],
  ];

  /** 当前页绑定的遥控设备可用的快捷标签（带当前值）；未绑定返回 null。 */
  function espRemoteQuickTokens(page) {
    const bound = page && page.remoteTarget;
    if (!bound) return null;
    const dev = espRemoteDeviceOf(bound);
    if (!dev) return null;
    const fields = dev.fields || {};
    return {
      label: `遥控状态 · ${dev.name || bound}`,
      items: ESP_REMOTE_TAGS.map(([field, label]) => ({
        id: `${dev.entityId}.${field}`,
        name: label,
        value: fields[field] || '',
      })),
    };
  }

  /**
   * 系统状态 / 天气城市 → 虚拟设备（替代已废弃的顶部固定块 espSysVarGroups）。
   * 带 home/room/device 归属，喂进 openEntityPicker 的 extraEntities，
   * 在「设备」下拉里像 HA 设备一样被筛到；id 直接用 sys 变量名，
   * 所以点选生成的仍是原样 {sys.xxx}，插入内容不变。
   * 手机端不再被两块固定内容吃掉可见区。
   */
  function espSysVarVirtualEntities() {
    const SYS_VARS = [
      ['sys.time', '时间 HH:MM'], ['sys.timeSec', '时间 HH:MM:SS'], ['sys.date', '日期'],
      ['sys.lunar', '农历'], ['sys.weather.auto', '天气·自动定位'],
      ['sys.online', '是否联网'], ['sys.wifi', 'WiFi 信号'], ['sys.rssi', '信号强度 dBm'],
      ['sys.present', '人体感应'], ['sys.occupied', '占用状态'], ['sys.ip', '本机 IP'],
      ['sys.batt', '电量 %'], ['sys.volt', '电池电压 V'],
      ['sys.page', '当前页'], ['sys.total', '总页数'], ['sys.pageOf', '页码 4/5'],
      // 播放状态（服务端按音乐会话算好）：先有「是否在播」，再拆类型 + 内容名。
      ['sys.vol', '当前音量 %'],
      ['sys.play', '播放状态（播放中/已暂停/未播放）'],
      ['sys.playType', '播放类型（电台/音乐）'],
      ['sys.playName', '播放内容（电台名/歌曲名）'],
    ];
    const out = SYS_VARS.map(([id, name]) => ({
      id, name, state: '',
      home: '系统', room: '本机状态', device: '本机状态', deviceId: 'vdev_sys', actions: [],
    }));
    for (const c of (state.weatherCities || [])) {
      if (c.id === 'auto') continue;
      out.push({
        id: `sys.weather.${c.id}`,
        name: `天气·${c.name || c.id}`,
        state: '',
        home: '系统', room: '天气城市', device: '天气城市', deviceId: 'vdev_weather', actions: [],
      });
    }
    return out;
  }

  /**
   * 旧版「插入实体」弹窗顶部的系统状态 / 天气城市固定块。
   * 已废弃（占用手机端可见区），保留定义仅为兼容外部引用，不再传给弹窗。
   */
  function espSysVarGroups() {
    const SYS_VARS = [
      ['sys.time', '时间 HH:MM'], ['sys.timeSec', '时间 HH:MM:SS'], ['sys.date', '日期'],
      ['sys.lunar', '农历'], ['sys.weather.auto', '天气·自动定位'],
      ['sys.online', '是否联网'], ['sys.wifi', 'WiFi 信号'], ['sys.rssi', '信号强度 dBm'],
      ['sys.present', '人体感应'], ['sys.occupied', '占用状态'], ['sys.ip', '本机 IP'],
      ['sys.batt', '电量 %'], ['sys.volt', '电池电压 V'],
      ['sys.page', '当前页'], ['sys.total', '总页数'], ['sys.pageOf', '页码 4/5'],
      ['sys.vol', '当前音量 %'],
      ['sys.play', '播放状态（播放中/已暂停/未播放）'],
      ['sys.playType', '播放类型（电台/音乐）'],
      ['sys.playName', '播放内容（电台名/歌曲名）'],
      // 图片不再靠模板 token：在「屏幕显示内容 → 图片显示」上传并勾选即可。
    ];
    const sysItems = SYS_VARS.map(([id, name]) => ({ id, name, value: `{${id}}` }));
    const cityItems = () => (state.weatherCities || [])
      .filter((c) => c.id !== 'auto')
      .map((c) => ({ id: `sys.weather.${c.id}`, name: `天气·${c.name}`, value: `{sys.weather.${c.id}}` }));
    return [
      { label: '系统状态（新增）', isNew: true, items: sysItems },
      { label: '天气城市（映射表生成 · 一页可多城市）', items: cityItems },
    ];
  }

  /**
   * 所有遥控设备的状态字段 → 伪造成 HA 实体，供「插入实体」弹窗混选。
   * 这样遥控状态与 HA 实体在同一列表，可跨设备、可搜索、可家庭/房间筛选。
   * id 用三段式 remote.<设备id>.<字段>，与后端模板渲染的 REMOTE_TPL_TOKEN_RE 对齐。
   */
  function espRemoteStatusEntities() {
    const out = [];
    for (const dev of (state.espRemoteDevices || [])) {
      const fields = dev.fields || {};
      for (const [field, label] of ESP_REMOTE_TAGS) {
        out.push({
          id: `${dev.entityId}.${field}`,
          name: `${dev.name || dev.deviceId} · ${label}`,
          state: fields[field] || '',
          home: dev.home || '未归属家庭',
          room: dev.kind === 'home' ? '遥控 · 中控' : '遥控 · 电视',
          device: dev.name || dev.deviceId,
          __remoteBadge: '遥控',
          actions: [],
        });
      }
      // 整体摘要标签（当前场景 + 音量），对应 {remote.xxx} 两段式。
      // 必须放在字段循环外：每台设备只生成 1 个，否则会随字段数重复。
      out.push({
        id: dev.entityId,
        name: `${dev.name || dev.deviceId} · 场景与音量`,
        state: dev.state || '',
        home: dev.home || '未归属家庭',
        room: dev.kind === 'home' ? '遥控 · 中控' : '遥控 · 电视',
        device: dev.name || dev.deviceId,
        __remoteBadge: '遥控',
        actions: [],
      });
    }
    return out;
  }

  /** 实体 id → 实体（带 state/attributes），预览用；目录未加载时为空表。 */
  function espEntityIndex() {
    if (state.espEntityIndexSrc === state.haEntities && state.espEntityIndexMap) return state.espEntityIndexMap;
    const map = new Map();
    for (const entity of ((state.haEntities && state.haEntities.entities) || [])) map.set(entity.id, entity);
    state.espEntityIndexSrc = state.haEntities;
    state.espEntityIndexMap = map;
    return map;
  }

  function espTypeInfo(key) {
    const types = state.espTypes || state.deviceTypes || [];
    return types.find((t) => t.key === (key || '')) || null;
  }

  /** 空白行清洗：只由 `--` / `·` / 空白组成的行置空（与服务端 ESP 下发一致）。 */
  function espCleanLine(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return '';
    return text.replace(/--/g, '').replace(/·/g, '').trim() ? text : '';
  }

  /** 值替换表：`on=开启, off=关闭`（逗号 / 分号 / 换行分隔）。 */
  function espParseValueMap(text) {
    const map = new Map();
    String(text || '').split(/[\n,;，；]+/).forEach((line) => {
      const m = line.match(/^\s*([^=:：]+?)\s*[=:：]\s*(.*?)\s*$/);
      if (m && m[1]) map.set(m[1], m[2]);
    });
    return map;
  }

  /**
   * 按实体的值替换表：`entity_id: on=有人, off=无人`（一行一个实体）。
   * 键允许 HA 实体两段式，也允许遥控语义字段三段式（如 remote.android_x.sleep）。
   */
  function espParseEntityValueMap(text) {
    const map = new Map();
    String(text || '').split('\n').forEach((line) => {
      const idx = line.search(/[:：]/);
      if (idx <= 0) return;
      const entityId = line.slice(0, idx).trim();
      if (!/^(?:[a-z][a-z0-9_]*\.[a-z0-9_]+|remote\.[a-z0-9_]+\.[a-z]+)$/i.test(entityId)) return;
      const rules = espParseValueMap(line.slice(idx + 1));
      if (rules.size) map.set(entityId, rules);
    });
    return map;
  }

  /** 取实体显示值：优先属性，缺失回落 state；优先按实体替换，再落到页面级。 */
  function espEntityValue(index, map, entityMaps, entityId, attr) {
    const entity = entityId ? index.get(entityId) : null;
    if (!entity) return '';
    const attrs = entity.attributes || {};
    const raw = (attr && attrs[attr] != null && attrs[attr] !== '')
      ? String(attrs[attr])
      : (entity.state != null && entity.state !== '' ? String(entity.state) : '');
    const own = entityMaps.get(entityId);
    if (own && own.has(raw)) return own.get(raw);
    return map.size && map.has(raw) ? map.get(raw) : raw;
  }

  /**
   * 抽出模板里的实体令牌，支持可选第三段属性：
   * `{climate.bed}` → baseId=climate.bed, attr=state
   * `{climate.bed.temperature}` → baseId=climate.bed, attr=temperature
   * key 是 ctx.entities 的查找键（与 {token} 原文一致）。
   * 与服务端 admin.js 的 parseEspTemplateTokens 同构。
   */
  // 本机类 sys 变量由固件绘制时替换，服务端/预览都原样保留 token（与服务端同构）。
  const ESP_FIRMWARE_SYS_KEYS = new Set([
    'sys.online', 'sys.wifi', 'sys.rssi', 'sys.present', 'sys.occupied',
    'sys.ip', 'sys.page', 'sys.total', 'sys.pageof', 'sys.batt', 'sys.volt',
  ]);

  function espTemplateTokens(text) {
    const re = /\{([a-z][a-z0-9_]*\.[a-z0-9_]+)(?:\.([a-z0-9_]+))?\}/gi;
    const out = [];
    let m;
    while ((m = re.exec(String(text || '')))) {
      if (m[1].toLowerCase() === 'sys' || m[1].toLowerCase().startsWith('sys.')) continue;
      const attr = m[2] || 'state';
      out.push({ baseId: m[1], attr, key: attr === 'state' ? m[1] : `${m[1]}.${attr}` });
    }
    return out;
  }

  /** 渲染 `{main}/{s1}/{s2}/{title}/{domain.entity[.attr]}/{sys.*}` 模板（与服务端同构）。 */
  function espRenderTemplate(tpl, ctx) {
    return String(tpl || '')
      .replace(/\{([^{}]+)\}/g, (all, rawKey) => {
        const key = rawKey.trim();
        if (key === 'main') return ctx.main;
        if (key === 's1') return ctx.s1;
        if (key === 's2') return ctx.s2;
        if (key === 'title' || key === '名称') return ctx.title;
        const lowerKey = key.toLowerCase();
        if (lowerKey.startsWith('sys.') || key === 'image') {
          // 与服务端同构：图片走独立 IMG 行，正文 {image} 永远渲染为空。
          if (key === 'image') return '';
          if (ctx.sys && Object.prototype.hasOwnProperty.call(ctx.sys, key)) return ctx.sys[key];
          return ESP_FIRMWARE_SYS_KEYS.has(lowerKey) ? `{${key}}` : '';
        }
        // 封装未解析时保留原文（预览可见、真机也可见），不静默显示空。
        if (key.startsWith('@w:')) {
          return Object.prototype.hasOwnProperty.call(ctx.entities, key) ? ctx.entities[key] : `{${key}}`;
        }
        return ctx.entities[key] || '';
      })
      .replace(/[ \t]+/g, ' ')
      .replace(/--/g, '')
      .trim();
  }

  /** 字典副状态：缺失的段整段丢弃，避免 `亮度 80% · --`。 */
  function espRenderSub(tpl, s1, s2) {
    const MISSING = '\u0000';
    return String(tpl || '')
      .replace('{s1}', s1 || MISSING)
      .replace('{s2}', s2 || MISSING)
      .split(/\s*·\s*/)
      .map((part) => part.trim())
      .filter((part) => part && !part.includes(MISSING))
      .join(' · ')
      .replace(/--/g, '')
      .trim();
  }

  /** 预览用：按页内模板把实体解析成四行文本（模板留空即空行，无字典兜底）。 */
  function espPreviewLines(page) {
    const index = espEntityIndex();
    const map = espParseValueMap(page.valueMap);
    const entityMaps = espParseEntityValueMap(page.entityValueMap);
    // 与服务端同构：行3/行4 只在对应开关让位后参与渲染。
    const vis = espRowVisibility(page);
    // 与服务端 normalizeEspTemplate 同构：协议分隔符转空格，换行直接去掉（不插空格）。
    // 多行输入框里换行只用于排版，前后的空格由用户自己输入，预览与真机保持一致。
    const normTpl = (s) => String(s || '').replace(/\|/g, ' ').replace(/[\r\n]/g, '').replace(/\s+/g, ' ').trim();
    const tplMain = normTpl(page.tplMain);
    const tplSub = normTpl(page.tplSub);
    const tplLine3 = vis.line3 ? normTpl(page.tplLine3) : '';
    const tplLine4 = vis.line4 ? normTpl(page.tplLine4) : '';
    // 模板里直写的实体 id 也从目录里取值。
    const tplAll = `${tplMain} ${tplSub} ${tplLine3} ${tplLine4}`;
    // 与服务端同构：「显示图片」勾选优先；旧配置按「模板只有 {image}」兼容。
    const showImageOnly = !!(page.image && page.image.enabled && page.image.data)
      || (/\{image\}/.test(tplAll) && !tplAll.replace(/\{image\}/g, ' ').trim());
    const ctx = {
      title: showImageOnly ? '' : (page.name || ''),
      entities: {},
      sys: {},
    };
    // 系统变量预览值（示例；真机由服务端/固件取实时值）。
    const sysTokens = tplAll.match(/\{(?:sys\.[a-zA-Z0-9_.]+|image)\}/g) || [];
    const nowD = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const wk = ['日', '一', '二', '三', '四', '五', '六'][nowD.getDay()];
    const demoSys = {
      'sys.time': `${p2(nowD.getHours())}:${p2(nowD.getMinutes())}`,
      'sys.timeSec': `${p2(nowD.getHours())}:${p2(nowD.getMinutes())}:${p2(nowD.getSeconds())}`,
      'sys.date': `${p2(nowD.getMonth() + 1)}-${p2(nowD.getDate())} 周${wk}`,
      'sys.lunar': '十月十一',
      'sys.weather.auto': '晴 26°',
      // 播放变量是服务端按音乐会话算的，预览给示例值，真机显示实时值。
      'sys.vol': '45',
      'sys.play': '播放中',
      'sys.playType': '电台',
      'sys.playName': '珠江经济台',
      // 来电页/拨号页的实时值示例（真机由固件替换）。
      'sys.call.number': '101',
      'sys.call.name': '妈妈',
      'sys.call.input': '10_',
      'sys.call.left': '58',
      'sys.call.status': '输入 3 位号码',
    };
    for (const t of sysTokens) {
      const key = t.slice(1, -1);
      // 图片不作为文字绘制；预览靠点阵块表示，不再写 "[图片]" 占位字样。
      if (key === 'image') continue;
      if (Object.prototype.hasOwnProperty.call(demoSys, key)) ctx.sys[key] = demoSys[key];
      else if (key.startsWith('sys.weather.')) {
        ctx.sys[key] = '晴 26°'; // 预览示例值；城市名由模板手写
      }
    }
    // 三段式遥控标签 `{remote.xxx.channel}` 优先单独匹配（含整体 `{remote.xxx}`）。
    const remoteTplRe = /\{(remote\.([a-z0-9_]+)(?:\.([a-z]+))?)\}/g;
    const remotes = new Map((state.espRemoteDevices || []).map((item) => [item.entityId, item]));
    let rm;
    while ((rm = remoteTplRe.exec(tplAll))) {
      const dev = remotes.get(rm[2] ? `remote.${rm[2]}` : rm[1]);
      const fields = dev && dev.fields ? dev.fields : null;
      if (rm[3] && fields) {
        // 遥控语义字段也走「按实体替换」→ 页面级兜底，键形如 remote.xxx.sleep。
        let value = fields[rm[3]] || '';
        const own = entityMaps.get(rm[1]);
        if (own && own.has(value)) value = own.get(value);
        else if (map.has(value)) value = map.get(value);
        ctx.entities[rm[1]] = value;
      } else if (!rm[3]) ctx.entities[rm[1]] = dev ? (dev.state || '') : '';
      else ctx.entities[rm[1]] = '';
    }
    // 其余 HA 实体（排除已被上面处理的 remote.*），支持可选第三段属性。
    for (const token of espTemplateTokens(tplAll)) {
      if (token.baseId.startsWith('remote.')) continue;
      ctx.entities[token.key] = espEntityValue(index, map, entityMaps, token.baseId, token.attr);
    }
    // 动作封装：前端同构解析，预览所见即真机上报（未解析保留 token 原文）。
    if (typeof wrapperPreviewValues === 'function') {
      Object.assign(ctx.entities, wrapperPreviewValues(tplAll, map, entityMaps));
    }

    const mainTxt = tplMain ? espRenderTemplate(tplMain, ctx) : '';
    const subTxt = tplSub ? espRenderTemplate(tplSub, ctx) : '';
    const line3Txt = tplLine3 ? espRenderTemplate(tplLine3, ctx) : '';
    const line4Txt = tplLine4 ? espRenderTemplate(tplLine4, ctx) : '';
    // 槽位可以是物理数字，也可以是设备级 433 遥控键 id（rfN）：后者用遥控键
    // 自己登记的名字（如「客厅遥控」）显示，和数字槽位的显示名同一套心智。
    const rfNames = new Map(((espDevDraft && espDevDraft.rfKeys) || []).map((item) => [item.id, item.name]));
    const slotOrder = (slot) => (typeof slot === 'string' ? 9 : Number(slot) || 0);
    let keys = (page.buttons || [])
      .filter((item) => item.enabled !== false
        && (typeof item.slot === 'string' ? !!item.slot : Number(item.slot) >= 1))
      .sort((a, b2) => slotOrder(a.slot) - slotOrder(b2.slot))
      .map((item) => {
        const slotName = typeof item.slot === 'string'
          ? (rfNames.get(item.slot) || item.slot)
          : ((espDevDraft && espDevDraft.slotNames) || {})[String(item.slot)] || item.slot;
        return `${slotName}:${String(item.name || item.label || '').trim()}`;
      })
      .join('  ');
    // 纯图片页：标题/正文/按键提示全部留空，预览与真机下发保持一致。
    if (showImageOnly) {
      return { title: '', main: '', sub: '', line3: '', line4: '', keys: '', rows: [] };
    }
    const title = vis.showTitle ? (page.name || '未命名') : '';
    const keysText = vis.showKeys ? keys : '';
    // 空行不占位：与服务端 ROWS 行同构，隐藏后内容整体上移。
    const allRows = [title, mainTxt, subTxt, line3Txt, line4Txt, keysText];
    const rows = allRows.map((text) => espCleanLine(text)).filter((text) => text !== '').slice(0, 4);
    return { title, main: mainTxt, sub: subTxt, line3: line3Txt, line4: line4Txt, keys: keysText, rows };
  }

  function espClip(ctx, text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let out = text;
    while (out.length && ctx.measureText(`${out}…`).width > maxWidth) out = out.slice(0, -1);
    return `${out}…`;
  }

  function drawEspPreview() {
    const canvas = $('espdev-canvas');
    const page = espActivePage();
    if (!canvas || !espDevDraft || !page) return;
    const ctx = canvas.getContext('2d');
    const theme = ESP_THEMES[$('espdev-theme').value] || ESP_THEMES.blue;
    const on = theme.on;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, 128, 64);
    ctx.fillStyle = on;
    ctx.textBaseline = 'alphabetic';

    // 顶部状态栏：按本页 statusBar 逐项绘制（每页独立配置，v0.5）。
    const index = espDevDraft.pages.indexOf(page) + 1;
    const sb = espStatusBarOf(page);
    const dev = (state.espDevices || []).find((d) => d.id === espDevDraft.id) || {};
    const hasBar = sb.enabled !== false;
    let sx = 3;
    ctx.font = '8px monospace';
    if (hasBar) {
      if (sb.showPage !== false) {
        ctx.fillText(page.special ? ESP_SPECIAL_LABELS[page.special] : `${index}/${espDevDraft.pages.length}`, sx, 9);
        sx += 26;
      }
      if (sb.showTime !== false) {
        const d0 = new Date();
        ctx.fillText(`${String(d0.getHours()).padStart(2, '0')}:${String(d0.getMinutes()).padStart(2, '0')}`, sx, 9);
        sx += 30;
      }
      if (sb.showIp && dev.ip) { ctx.fillText(dev.ip, sx, 9); sx += dev.ip.length * 5 + 3; }
      if (sb.showRssi && dev.rssi != null) { ctx.fillText(`${dev.rssi}dBm`, sx, 9); sx += 34; }
      if (sb.showBatt && dev.batteryMv > 0) {
        const pct = Math.max(0, Math.min(100, Math.round((dev.batteryMv - 3600) * 100 / 1200)));
        ctx.strokeRect(sx, 4, 10, 6);          // 电池外框
        ctx.fillRect(sx + 10, 6, 2, 2);        // 正极凸点
        if (pct > 0) ctx.fillRect(sx + 1, 5, Math.round(pct / 10), 4);
        ctx.fillText(`${pct}%`, sx + 14, 9);
        sx += 14 + `${pct}%`.length * 5 + 3;
      }
      if (sb.showVolt && dev.batteryMv > 0) {
        const v = `${(dev.batteryMv / 1000).toFixed(2)}V`;
        ctx.fillText(v, sx, 9);
        sx += v.length * 5 + 3;
      }
      if (sb.showWifiIcon !== false) {
        for (let i = 0; i < 3; i += 1) ctx.fillRect(110 + i * 4, 9 - (3 + i * 2), 2, 3 + i * 2);
      }
    }
    // 四行统一字号、等距排列；隐藏行时空位被后续内容顶替（与固件 ROWS 行同构）。
    // 状态栏显示时内容区从 y=12 起、每行 13px；隐藏时从 y=2 起、每行 15px。
    const rowTop = hasBar ? 12 : 2;
    const rowStep = hasBar ? 13 : 15;

    // 图片（服务端下发的 1-bit 点阵）：预览按真实点位画，所见即真机所见。
    const hasImg = !!(page.image && page.image.data && (page.image.enabled
      || /\{image\}/.test(`${page.tplMain || ''} ${page.tplSub || ''}`)));
    if (hasImg) {
      const bits = espDecodeImageBits(page.image.data, page.image.invert);
      const imgTop = hasBar ? 12 : 0;
      if (bits) {
        ctx.fillStyle = on;
        for (let y = 0; y < 64 - imgTop; y += 1) {
          for (let xb = 0; xb < 16; xb += 1) {
            const byte = bits[y * 16 + xb];
            for (let bit = 0; bit < 8; bit += 1) {
              if (byte & (0x80 >> bit)) ctx.fillRect(xb * 8 + bit, imgTop + y, 1, 1);
            }
          }
        }
      } else {
        ctx.fillStyle = on;
        ctx.fillRect(3, imgTop + 8, 122, 40);
        ctx.fillStyle = '#000';
        ctx.font = '9px "Microsoft YaHei", sans-serif';
        ctx.fillText('点阵数据无效', 8, imgTop + 32);
      }
      ctx.fillStyle = on;
    }

    const lines = espPreviewLines(page);
    // 与真机一致：四行统一 12px 中文字号，不再「标题小 / 主状态大 / 副状态小」。
    ctx.font = '12px "Microsoft YaHei", sans-serif';
    lines.rows.forEach((text, i) => {
      const baseline = rowTop + rowStep * (i + 1) - 2;
      ctx.fillText(espClip(ctx, text, 122), 3, baseline);
    });

    const buttonCount = (page.buttons || []).filter((item) => item.enabled !== false).length;
    $('espdev-preview-meta').innerHTML =
      `页面 <b>${page.special ? ESP_SPECIAL_LABELS[page.special] : `${index}/${espDevDraft.pages.length}`}</b> · ${buttonCount} 个按键 · ${lines.rows.length} 行显示`
      + `<br>状态栏：${hasBar ? '显示' : '隐藏（内容上移）'} · 图片：${hasImg ? '显示' : '关闭'} · 超宽文字按节拍滚动`;
  }

  function renderEspPages() {
    const box = $('espdev-pages');
    if (!box) return;
    if (!espDevDraft) { box.innerHTML = ''; return; }
    const pages = espDevDraft.pages;
    const normal = pages.filter((p) => !p.special);
    const specialChips = ['incoming', 'dial'].map((kind) => {
      const page = pages.find((p) => p.special === kind);
      const active = page && page.id === espDevDraft.activePageId ? ' active' : '';
      return `<div class="esp-page-chip special${active}" data-special="${kind}" style="border-style:dashed" title="${esc(ESP_SPECIAL_TIPS[kind])}">
        <span class="nm">${esc(ESP_SPECIAL_LABELS[kind])}</span>
        <span class="num">${page ? '已配' : '默认'}</span>
      </div>`;
    }).join('');
    $('espdev-pagecount').textContent = `${normal.length} 普通页 + 2 特殊页`;
    box.innerHTML = normal.map((page, index) => `
      <div class="esp-page-chip${page.id === espDevDraft.activePageId ? ' active' : ''}" data-page="${esc(page.id)}">
        <span class="nm">${esc(page.name || '未命名')}</span>
        <span class="num">${index + 1}</span>
        <button class="x" type="button" data-del="${esc(page.id)}" title="删除这一页">×</button>
      </div>`).join('')
      + '<button class="esp-page-add" type="button" id="espdev-addpage">＋ 添加页面</button>'
      + '<span class="hint" style="width:100%;margin-top:6px">特殊页（仅通话状态自动跳转，普通状态下不能进入）：</span>'
      + specialChips;

    box.querySelectorAll('[data-page]').forEach((el) => {
      el.addEventListener('click', (event) => {
        if (event.target.closest('[data-del]')) return;
        espDevDraft.activePageId = el.dataset.page;
        renderEspPages();
        renderEspPageEditor();
      });
    });
    box.querySelectorAll('[data-special]').forEach((el) => {
      el.addEventListener('click', () => {
        const kind = el.dataset.special;
        let page = espDevDraft.pages.find((p) => p.special === kind);
        if (!page) {
          page = espDefaultSpecialPage(kind);
          espDevDraft.pages.push(page);
          toast(`已载入${ESP_SPECIAL_LABELS[kind]}默认配置，可修改后保存`, 'success');
        }
        espDevDraft.activePageId = page.id;
        renderEspPages();
        renderEspPageEditor();
      });
    });
    box.querySelectorAll('[data-del]').forEach((el) => {
      el.addEventListener('click', (event) => {
        event.stopPropagation();
        const page = espDevDraft.pages.find((p) => p.id === el.dataset.del);
        if (!page) return;
        if (!confirm(`删除页面「${page.name || '未命名'}」？该页的显示与按键配置会一起删除。`)) return;
        espDevDraft.pages = espDevDraft.pages.filter((p) => p.id !== page.id);
        if (!espDevDraft.pages.some((p) => !p.special)) espDevDraft.pages.unshift(newEspPage(0));
        espDevDraft.activePageId = espDevDraft.pages.find((p) => !p.special).id;
        renderEspPages();
        renderEspPageEditor();
      });
    });
    $('espdev-addpage').addEventListener('click', addEspPage);
  }

  function addEspPage() {
    if (!espDevDraft) return;
    const page = newEspPage(espDevDraft.pages.length);
    espDevDraft.pages.push(page);
    espDevDraft.activePageId = page.id;
    renderEspPages();
    renderEspPageEditor();
  }

  function renderEspPageEditor() {
    const host = $('espdev-editor');
    const page = espActivePage();
    if (!host) return;
    if (!espDevDraft || !page) {
      host.innerHTML = '<div class="empty">请选择左侧设备</div>';
      return;
    }
    $('espdev-title').textContent = `页面配置 · ${page.name || '未命名'}`;
    const sb = espStatusBarOf(page);
    const imgData = String((page.image && page.image.data) || '');
    const imgEnabled = !!(page.image && page.image.enabled && imgData);
    // 设备本机上报的槽位→GPIO。后台只展示，不反向下发；
    // 槽位 0 显示「—」，本机没启用的槽位显示「未映射」。
    const pinMap = new Map((espDevDraft.buttons || []).map((item) => [Number(item.slot), Number(item.pin)]));
    const pinOf = (slot) => {
      // 433 遥控键没有 GPIO，按「遥控触发」展示，不参与未映射告警。
      if (typeof slot === 'string') return { text: '433 遥控', mapped: true };
      const n = Number(slot);
      if (!n) return { text: '—', mapped: true };
      if (pinMap.has(n)) return { text: `GPIO${pinMap.get(n)}`, mapped: true };
      return { text: '未映射', mapped: false };
    };
    const mappingText = pinMap.size
      ? [...pinMap.entries()].sort((a, b) => a[0] - b[0]).map(([slot, pin]) => `${slot}→GPIO${pin}`).join(' · ')
      : '设备尚未上报';
    const missingSlots = [...new Set((page.buttons || [])
      .filter((item) => item.enabled !== false && typeof item.slot === 'number'
        && item.slot >= 1 && !pinMap.has(item.slot)))].sort((a, b) => a - b);

    // 槽位显示名（设备级）：屏幕底部提示用「蓝色按钮:空调开关」代替「1:空调开关」。
    const slotNames = (espDevDraft && espDevDraft.slotNames) || {};
    // 熄屏秒数（设备级）：0 = 常亮。
    const screenOnSec = Number((espDevDraft.screen || {}).onSeconds) || 0;
    const volNum = Number(espDevDraft && espDevDraft.volume);
    const voiceVol = Number.isFinite(volNum) ? Math.max(0, Math.min(100, volNum)) : 70;
    // 设备上报的实际音量：与配置值不同时在滑块后面提示，方便看出设备本地调过。
    const volNow = Number.isFinite(Number(espDevDraft && espDevDraft.volNow)) ? Number(espDevDraft.volNow) : null;
    // 单条录音上限（设备级）：10/20/30 秒。
    const recSecVal = [10, 20, 30].includes(Number(espDevDraft && espDevDraft.recSec))
      ? Number(espDevDraft.recSec) : 30;
    // 统一麦克风固定增益倍数（兼容旧版 srGain/recGain）。
    const audioGainNum = Number(espDevDraft && espDevDraft.audioGain);
    const legacyGainNum = Number(espDevDraft && (espDevDraft.recGain ?? espDevDraft.srGain));
    const audioGainVal = Number.isFinite(audioGainNum)
      ? Math.max(1, Math.min(32, audioGainNum))
      : (Number.isFinite(legacyGainNum) ? Math.max(1, Math.min(32, legacyGainNum)) : 6);
    const srSilenceVal = [500, 800, 1000, 1200, 1500, 2000, 2500, 3000]
      .includes(Number(espDevDraft && espDevDraft.srSilenceMs))
      ? Number(espDevDraft.srSilenceMs) : 1200;
    // 智能应答「当地天气城市」下拉（来自天气城市表，与屏显模板解耦）。
    const weatherCityOptions = (espDevDraft.weatherCities || []).map((c) =>
      `<option value="${esc(c.id)}" ${c.id === espDevDraft.localWeatherCity ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
    const localCitySelect = `<div class="esp-field-row"><label>当地天气城市</label>
      <select id="esp-local-weather-city">
        <option value="" ${!espDevDraft.localWeatherCity ? 'selected' : ''}>未设置（不提供当地天气）</option>
        ${weatherCityOptions}
      </select></div>`;
    // 语音家长（设备级）：admin 与 parent 账号都可被勾选。
    const voiceParentSet = new Set(Array.isArray(espDevDraft && espDevDraft.voiceParents)
      ? espDevDraft.voiceParents : []);
    const voiceParentUsers = ((state.overview && state.overview.users) || [])
      .filter((user) => user.role === 'parent' || user.role === 'admin');
    const voiceParentFields = voiceParentUsers.length
      ? voiceParentUsers.map((user) => `
          <label class="esp-voice-parent">
            <input type="checkbox" data-voice-parent="${esc(user.name)}" ${voiceParentSet.has(user.name) ? 'checked' : ''}>
            <span>${esc(user.displayName || user.name)}</span>
          </label>`).join('')
      : '<span class="hint">还没有家长账号，请先在「用户」里创建家长。</span>';
    // 只列出实际用到的槽位（本机已映射 + 各页面按键），没有时给 1~4 方便先起名。
    const usedSlots = new Set();
    (espDevDraft.buttons || []).forEach((item) => {
      const slot = Number(item.slot);
      if (slot >= 1) usedSlots.add(slot);
    });
    espDevDraft.pages.forEach((item) => (item.buttons || []).forEach((button) => {
      const slot = Number(button.slot);
      if (slot >= 1) usedSlots.add(slot);
    }));
    const slotList = usedSlots.size ? [...usedSlots].sort((a, b) => a - b) : [1, 2, 3, 4];
    const slotNameFields = slotList.map((slot) => `
      <label class="esp-slotname"><span>${slot}</span>
        <input data-slotname="${slot}" maxlength="16" value="${esc(slotNames[String(slot)] || '')}" placeholder="默认 ${slot}">
      </label>`).join('');

    const buttonRow = (button, index) => {
      const isSys = button.kind === 'sys';
      const isRemote = button.kind === 'remote';
      // 手动控制：按下即执行「智能」页里那条场景的动作组。
      const isScene = button.kind === 'scene';
      // 录音 / 语音键：短按开始录音、再按停止；长按按配置的手势动作执行。
      const isRec = button.kind === 'rec';
      const isMusic = button.kind === 'music';
      const isTalkCode = button.kind === 'talkcode';
      const isTalk = button.kind === 'talk';
      const recLongLocked = espRecLongLocked(button);
      const sceneObj = isScene ? espSceneOf(button.sceneId) : null;
      const pin = pinOf(button.slot);
      // 每个遥控按键各自绑定目标设备；旧配置按键没这字段时回退页面级 remoteTarget。
      const btnTarget = button.remoteTarget || page.remoteTarget || '';
      const remoteDev = isRemote ? espRemoteDeviceOf(btnTarget) : null;
      const remoteSpec = isRemote && remoteDev
        ? (remoteDev.capabilities || []).find((item) => item.cmd === button.action)
        : null;
      const actionValue = isSys || isRemote
        ? button.action
        : `${button.action}${button.param ? `(${button.param})` : ''}`;
      const actionList = isSys ? ESP_SYS_ACTION_LABELS
        : isRemote ? (remoteDev ? (remoteDev.capabilities || []).map((item) => [item.cmd, item.label]) : [])
          : ESP_HA_ACTIONS;
      let actionOpts = actionList
        .map(([value, label]) => `<option value="${value}" ${value === actionValue ? 'selected' : ''}>${label}</option>`)
        .join('');
      if (!actionList.some(([value]) => value === actionValue)) {
        actionOpts = `<option value="${esc(actionValue)}" selected>${esc(actionValue)}</option>${actionOpts}`;
      }
      // 遥控按键的「实体」列换成命令参数：枚举出下拉，数字出输入框。
      const arg = remoteSpec && remoteSpec.args && remoteSpec.args[0];
      let paramCell;
      if (isRemote) {
        if (!remoteSpec) {
          paramCell = `<span class="hint">${btnTarget ? '请选择命令' : '请先选目标设备'}</span>`;
        } else if (!arg) {
          paramCell = '<span class="hint">无需参数</span>';
        } else if (arg.type === 'enum') {
          paramCell = `<select data-f="param">${(arg.options || []).map((opt) =>
            `<option value="${esc(opt.value)}" ${opt.value === button.param ? 'selected' : ''}>${esc(opt.label)}</option>`).join('')}</select>`;
        } else if (arg.type === 'text') {
          paramCell = `<input data-f="param" type="text" value="${esc(button.param || '')}" maxlength="40" placeholder="${esc(arg.label || '参数')}">`;
        } else {
          paramCell = `<input data-f="param" type="number" value="${esc(button.param || '')}" min="${esc(arg.min == null ? '' : arg.min)}" max="${esc(arg.max == null ? '' : arg.max)}" placeholder="${esc(arg.label || '参数')}">`;
        }
      }
      // 需要参数的 HA 动作（如 set_temperature）必须显式填值，否则 HA 会 400。
      const needsHaParam = !isSys && !isRemote && ESP_HA_PARAM_ACTIONS.has(button.action);
      // 槽位分为「物理槽位 1..8」和「433 遥控键」两组：遥控键是设备级实体，
      // 名字在右侧「433 遥控键」里改，这里选它即可像槽位一样绑动作。
      const rfKeys = espDevDraft.rfKeys || [];
      const rfGroup = rfKeys.length
        ? `<optgroup label="433 遥控">${rfKeys.map((key) =>
          `<option value="${esc(key.id)}" ${button.slot === key.id ? 'selected' : ''}>${esc(key.name)}</option>`).join('')}</optgroup>`
        : '';
      const slotOpts = ['<option value="0">—</option>',
        `<optgroup label="物理槽位">${Array.from({ length: 8 }, (_, i) =>
          `<option value="${i + 1}" ${Number(button.slot) === i + 1 ? 'selected' : ''}>${i + 1}</option>`).join('')}</optgroup>`,
        rfGroup].join('');
      const total = (page.buttons || []).length;
      // 三手势：单击固定开启；双击 / 长按按勾选展示动作摘要。
      const g = espEnsureGestures(button);
      const gestParts = ['单击'];
      if (g.double.on) gestParts.push(`双击：${espGestureSummary(g.double)}`);
      if (g.long.on) gestParts.push(`长按：${espGestureSummary(g.long)}`);
      const gestSummary = gestParts.length > 1 ? gestParts.join(' · ') : '单击（按下立即触发）';
      return `<tr data-btn="${esc(button.id)}">
        <td class="slot-cell"><select data-f="slot">${slotOpts}</select>${
          typeof button.slot === 'number' && slotNames[String(button.slot)]
            ? `<span class="esp-slot-sub">${esc(slotNames[String(button.slot)])}</span>` : ''
        }</td>
        <td><span class="pin-badge${pin.mapped ? '' : ' off'}">${esc(pin.text)}</span></td>
        <td><input data-f="name" maxlength="40" value="${esc(button.name || button.label || '')}" placeholder="屏幕显示名称"></td>
        <td><div class="esp-action-cell">
          <select data-f="kind">
            <option value="ha" ${!isSys && !isRemote && !isScene && !isRec && !isMusic && !isTalkCode && !isTalk ? 'selected' : ''}>HA 动作</option>
            <option value="remote" ${isRemote ? 'selected' : ''}>设备遥控</option>
            <option value="sys" ${isSys ? 'selected' : ''}>系统动作</option>
            <option value="scene" ${isScene ? 'selected' : ''}>手动控制</option>
            <option value="rec" ${isRec ? 'selected' : ''}>录音 / 语音</option>
            <option value="music" ${isMusic ? 'selected' : ''}>音乐播放</option>
            <option value="talkcode" ${isTalkCode ? 'selected' : ''}>语音配对码</option>
            <option value="talk" ${isTalk ? 'selected' : ''}>语音通话</option>
          </select>
          ${isRemote ? `<select class="esp-remote-target" data-f="remoteTarget" title="${esc(remoteDev ? `本按键控制：${remoteDev.name}` : '本按键要控制的中控/电视')}"><option value="">选择目标设备…</option>${remoteDevOptsFor(btnTarget)}</select>` : ''}
          ${isMusic ? `<button class="btn small" type="button" data-music-edit="${esc(button.id)}">${esc(musicActionSummary(button.param))}</button>` : isRec ? `<div class="esp-rec-cell"><select data-f="recMode" title="语音键的功能">${ESP_REC_MODE_GROUPS.map(([group, values]) =>
            `<optgroup label="${esc(group)}">${values.map((value) => {
              const pair = ESP_REC_MODE_LABELS.find(([v]) => v === value) || [value, value];
              const rfOff = typeof button.slot === 'string' && ESP_REC_MODE_RF_DISABLED.has(value);
              return `<option value="${value}" ${(button.recMode || 'record') === value ? 'selected' : ''}${rfOff ? ' disabled title="433 遥控键不支持录音，请绑到物理槽位"' : ''}>${pair[1]}${rfOff ? '（433 不支持）' : ''}</option>`;
            }).join('')}</optgroup>`).join('')}</select>
            <span class="esp-rec-hint" title="${esc(ESP_REC_MODE_HINT[button.recMode || 'record'] || '')}（点击展开/收起）">${esc(ESP_REC_MODE_HINT[button.recMode || 'record'] || '')}</span></div>`
                : isScene ? '<span class="esp-scene-hint" title="动作组在「智能」页维护，这里只选执行哪一个">执行所选场景</span>'
                  : isTalkCode ? '<span class="esp-scene-hint" title="按下后屏幕显示8位数字配对码，手机在 /pair 输入配对">屏幕显示8位配对码</span>'
                    : isTalk ? `<select data-f="talkAction" title="语音通话动作">${ESP_TALK_ACTIONS.map(([value, label]) =>
                      `<option value="${value}" ${button.action === value ? 'selected' : ''}>${label}</option>`).join('')}</select>`
                      : `<select data-f="action">${actionOpts}</select>`}
          ${needsHaParam ? `<input data-f="param" class="esp-ha-param" value="${esc(button.param || '')}"
            placeholder="参数：+0.5 / -0.5 / 制冷"
            title="该动作必须填参数，否则 HA 会拒绝"
            style="${button.param ? '' : 'border-color:rgba(248,113,113,.65);'}">` : ''}
          <div class="esp-gest-bar">
            <span class="esp-gest-title">手势</span>
            <span class="esp-gest-checks">
              <label class="inline-check" title="单击是按键固有能力，不能关闭；短按松手触发上方动作">
                <input type="checkbox" checked disabled>单击</label>
              <label class="inline-check" title="勾选后单击需等约 500ms 判定双击，按键响应会变慢">
                <input type="checkbox" data-gon="double" ${g.double.on ? 'checked' : ''}>双击</label>
              <label class="inline-check" title="${recLongLocked ? '录音键长按固定为录音，不能绑定其它动作' : '按住约 0.7 秒触发长按动作'}">
                <input type="checkbox" data-gon="long" ${g.long.on ? 'checked' : ''} ${recLongLocked ? 'disabled' : ''}>长按</label>
            </span>
            <span class="esp-gest-break"></span>
            <button class="btn small esp-gest-config" type="button" data-gestcfg="${esc(button.id)}" title="配置双击 / 长按的具体动作">配置手势</button>
            <span class="esp-gest-sum" title="${esc(gestSummary)}">${esc(gestSummary)}</span>
          </div>
        </div></td>
        <td><div class="esp-ent-cell">${isRemote ? paramCell : isScene ? espSceneCell(button, sceneObj) : isSys ? '<span class="hint">无需参数</span>' : isRec || isMusic || isTalk || isTalkCode ? '<span class="hint">无需实体</span>' : `
          <input data-f="entity" value="${esc(button.entityId || '')}" placeholder="entity_id" autocomplete="off">
          <button class="btn small" type="button" data-pickbtn="${esc(button.id)}">选择</button>`}
        </div></td>
        <td class="ops-cell">
          <button class="move-btn" type="button" data-upbtn="${esc(button.id)}" title="上移" ${index === 0 ? 'disabled' : ''}>↑</button>
          <button class="move-btn" type="button" data-downbtn="${esc(button.id)}" title="下移" ${index >= total - 1 ? 'disabled' : ''}>↓</button>
          <button class="del-btn" type="button" data-delbtn="${esc(button.id)}" title="删除">×</button>
        </td>
      </tr>`;
    };

    /**
     * 手动控制按键的「实体」列：选一条场景，并在下面写出它会做什么。
     * 摘要很重要——按下按键前不用切回「智能」页确认这条场景到底改了哪些东西。
     */
    const espSceneCell = (button, scene) => {
      const manuals = (state.scenes || []).filter((item) => item.kind === 'manual');
      // 场景被删掉后必须留一个占位项：否则浏览器会自动选中第一条，
      // 界面上看着像绑了另一条，实际存的还是那个不存在的 id，按下去只会报错。
      const orphan = button.sceneId && !manuals.some((item) => item.id === button.sceneId);
      const head = orphan
        ? `<option value="${esc(button.sceneId)}" selected>（原场景已删除，请重选）</option>`
        : '';
      const list = manuals.length
        ? manuals.map((item) => `<option value="${esc(item.id)}" ${!orphan && item.id === button.sceneId ? 'selected' : ''}>${esc(item.name)}</option>`).join('')
        : (orphan ? '' : '<option value="">（还没有手动控制，先去「智能」页建一个）</option>');
      const opts = head + list;
      const cooldown = scene && Number(scene.cooldownSec) > 0 ? ` · 冷却 ${scene.cooldownSec} 秒` : '';
      const desc = scene
        ? `${(scene.actionTexts || []).join(' → ')}${cooldown}`
        : (button.sceneId ? '这条手动控制已被删除，请重新选择' : '请选择一条手动控制');
      return `<div class="esp-scene-cell">
        <select data-f="sceneId">${opts}</select>
        <span class="esp-scene-desc" title="${esc(desc)}（点击展开/收起）">${esc(desc)}</span>
      </div>`;
    };

    // 遥控按键各自选目标设备：下拉选项在所有中控/电视里列，供每个按键独立选择。
    // 列宽有限：名字里已经带「中控/电视」时不再重复加括号后缀。
    const remoteDevOptsFor = (current) => (state.espRemoteDevices || []).map((dev) => {
      const kindText = dev.kind === 'home' ? '中控' : '电视';
      const label = String(dev.name || '').includes(kindText) ? dev.name : `${dev.name}（${kindText}）`;
      return `<option value="${esc(dev.deviceId)}" ${dev.deviceId === current ? 'selected' : ''}>${esc(label)}${dev.online ? '' : ' · 离线'}</option>`;
    }).join('');

    const ringtoneOptions = (espDevDraft.musicTracks || []).map((t) =>
      `<option value="${esc(t.id)}" ${t.id === espDevDraft.ringtone ? 'selected' : ''}>${esc(t.name || t.id)}</option>`).join('');
    const ringtoneRow = `<div class="esp-field-row"><label>来电铃声</label>
      <select id="esp-ringtone">
        <option value="" ${!espDevDraft.ringtone ? 'selected' : ''}>本地提示音（未选音乐库曲目）</option>
        ${ringtoneOptions}
      </select>
    </div>`;
    const rowVis = espRowVisibility(page);
    host.innerHTML = `
      <div class="esp-section">
        <h4>① 页面属性</h4>
        ${page.special ? `<div class="esp-warn" style="margin-bottom:8px">${esc(ESP_SPECIAL_TIPS[page.special])}</div>` : ''}
        <div class="esp-field-row"><label>页面名称</label><input id="esp-page-name" maxlength="20" value="${esc(page.name)}"></div>
        <div class="esp-field-row"><label>屏幕行显示</label>
          <div class="esp-field-inline">
            <label class="inline-check"><input type="checkbox" id="esp-show-title" ${rowVis.showTitle ? 'checked' : ''}> 显示页面名称</label>
            <label class="inline-check"><input type="checkbox" id="esp-show-keys" ${rowVis.showKeys ? 'checked' : ''}> 显示按键提示</label>
          </div>
        </div>
        <p class="hint">四行统一字号、等距排列。隐藏「页面名称」或「按键提示」会让出一行内容位——下方「内容行3」随之开放编辑；两个都隐藏时再开放「内容行4」。这样你编辑的每一行都能在预览/真机上看到。</p>
        <p class="hint">按键动作可独立选「HA 动作 / 设备遥控 / 系统动作 / 手动控制」（动作组在「智能」页维护）——遥控按键各自选目标中控或电视，一页可控制多台，也能与 HA 按键混用。遥控设备的状态（当前页/频道/音量/定时）可在下方模板的「插入实体」弹窗里跨设备选择。</p>
      </div>
      <div class="esp-section">
        <h4>② 屏幕显示内容 <span class="tag">按页内模板生成</span></h4>
        <div class="esp-field-row tall"><label>主状态模板</label>
          <div class="esp-ent-cell">
            <textarea id="esp-tpl-main" rows="2" maxlength="800" placeholder="例：卧室{switch.bedroom} 走廊{switch.corridor}（可换行排版，换行直接拼接）">${esc(page.tplMain || '')}</textarea>
            <button class="btn small" type="button" data-tpl-pick="main">插入实体</button>
          </div>
        </div>
        <div class="esp-field-row tall"><label>副状态模板</label>
          <div class="esp-ent-cell">
            <textarea id="esp-tpl-sub" rows="2" maxlength="800" placeholder="例：厨房开关：{switch.kitchen}（可换行排版，换行直接拼接）">${esc(page.tplSub || '')}</textarea>
            <button class="btn small" type="button" data-tpl-pick="sub">插入实体</button>
          </div>
        </div>
        <div class="esp-field-row tall" data-line3-row><label>内容行3</label>
          <div class="esp-ent-cell">
            <textarea id="esp-tpl-line3" rows="2" maxlength="800" placeholder="隐藏页面名称或按键提示后可编辑" ${rowVis.line3 ? '' : 'disabled'}>${esc(page.tplLine3 || '')}</textarea>
            <button class="btn small" type="button" data-tpl-pick="line3" ${rowVis.line3 ? '' : 'disabled'}>插入实体</button>
          </div>
        </div>
        <div class="esp-field-row tall" data-line4-row><label>内容行4</label>
          <div class="esp-ent-cell">
            <textarea id="esp-tpl-line4" rows="2" maxlength="800" placeholder="页面名称与按键提示都隐藏后可编辑" ${rowVis.line4 ? '' : 'disabled'}>${esc(page.tplLine4 || '')}</textarea>
            <button class="btn small" type="button" data-tpl-pick="line4" ${rowVis.line4 ? '' : 'disabled'}>插入实体</button>
          </div>
        </div>
        <p class="hint" id="esp-line-lock-hint">${!rowVis.line3 ? '内容行3/4 未开放：先到「① 页面属性」隐藏「页面名称」或「按键提示」让出屏幕行。' : !rowVis.line4 ? '内容行4 未开放：再把剩下的「页面名称 / 按键提示」也隐藏，让出第 4 行。' : '四行内容位已全部开放，可编辑内容行3、内容行4。'}</p>
        <div class="esp-field-row"><label>值替换</label>
          <input id="esp-value-map" maxlength="300" value="${esc(String(page.valueMap || '').replace(/\n/g, '，'))}" placeholder="on=开启, off=关闭">
        </div>
        <div class="esp-field-row tall"><label>按实体替换</label>
          <div class="esp-ent-cell" style="align-items:start">
            <textarea id="esp-entity-value-map" rows="2" maxlength="2000" placeholder="switch.bedroom_light: on=有人, off=无人">${esc(page.entityValueMap || '')}</textarea>
            <button class="btn small" type="button" data-entmap-pick>插入实体</button>
          </div>
        </div>
        <p class="hint">模板就是屏幕上要显示的内容：<b>直接写实体 id</b>（如 <b>{switch.bedroom}</b>，可写多个），<b>{title}</b> 是页面名；文本框支持<b>多行排版</b>（每行上限 800 字符，换行直接拼接、不插空格，需要空格请在换行前或后自己输入），实体 id 虽长但<b>下发到屏幕的是替换后的当前值</b>，不是原始 id；也可点「插入实体」插入 <b>系统状态</b>变量（时间/农历/天气/有人 等），与实体同框混编。主状态模板显示在加粗大字行，副状态模板显示在下方小字行；留空的那行不显示。点「插入实体」可搜家庭/房间/设备；若上方绑了遥控设备，模板框下会直接显示一排<b>遥控状态标签按钮</b>（当前页/频道/音量/定时开关/定时剩余），点一下即插入到光标处。<br>「值替换」是页面级兜底（<b>on=开启, off=关闭</b>）；「按实体替换」一行一个实体（<b>entity_id: on=有人, off=无人</b>），遥控状态字段同样适用（<b>remote.android_xxx.sleep: 关闭=未启用, 开启=关闭剩余</b>），同一状态优先用实体自己的翻译。缺值的段会自动省略，不会留下 <b>--</b> 或 <b>·</b>。</p>
        <div class="esp-image-box">
          <div class="esp-field-row"><label>图片显示</label>
            <div class="esp-ent-cell">
              <label class="inline-check"><input type="checkbox" id="esp-image-enabled" ${imgEnabled ? 'checked' : ''} ${imgData ? '' : 'disabled'}> 显示图片</label>
              <button class="btn small" type="button" id="esp-pick-image">上传图片</button>
              <input type="file" id="esp-image-file" accept="image/*" style="display:none">
              <label class="inline-check"><input type="checkbox" id="esp-image-invert" ${page.image && page.image.invert ? 'checked' : ''}> 反色</label>
              <button class="btn small" type="button" id="esp-clear-image" ${imgData ? '' : 'disabled'}>清除</button>
            </div>
          </div>
          <div class="esp-image-lock" id="esp-image-lock" ${imgEnabled ? '' : 'hidden'}>正在使用图片显示，上方内容编辑已锁定；取消勾选后可继续编辑（原内容会保留）。</div>
          <p class="hint">图片转成 <b>128×64 黑白点阵</b>（无灰度）随配置下发，<b>不烧进固件</b>。上传后会自动勾选「显示图片」：整屏只显示这张图，页面名标题和文字都不再叠加。取消勾选则恢复按上面的模板显示，模板内容会保留。单图 ≤2KB。</p>
        </div>
      </div>
      <div class="esp-section">
        <h4>电台字幕页标题行 <span class="tag">按设备生效 · 整行模板</span></h4>
        <div class="esp-field-row tall"><label>标题行模板</label>
          <div class="esp-ent-cell">
            <input id="esp-radio-title-tpl" maxlength="120" placeholder="留空默认：{station} {time:HH:mm}" value="${esc(espDevDraft.radioTitleTpl || '')}">
            <button class="btn small" type="button" id="esp-radio-title-pick">插入占位符</button>
          </div>
        </div>
        <p class="hint" id="esp-radio-title-preview">标题行预览：—</p>
        <p class="hint">播放电台字幕时显示在第一行。普通文字直接写（如「直播中」），动态值用 <b>{station}</b>（电台名）与 <b>{time:格式}</b>（服务时区时间）：HH=24 小时、hh=12 小时、A=上午/下午、a=AM/PM、yyyy/MM/dd/mm/ss。留空回落全局默认 <b>{station} {time:HH:mm}</b>（不带「直播中」）。超宽自动跑马灯。</p>
      </div>
      <div class="esp-section">
        <h4>音乐歌词页标题行 <span class="tag">按设备生效 · 独立模板</span></h4>
        <div class="esp-field-row tall"><label>标题行模板</label>
          <div class="esp-ent-cell">
            <input id="esp-music-title-tpl" maxlength="120" placeholder="留空默认：{name}" value="${esc(espDevDraft.musicTitleTpl || '')}">
            <button class="btn small" type="button" id="esp-music-title-pick">插入占位符</button>
          </div>
        </div>
        <p class="hint" id="esp-music-title-preview">标题行预览：—</p>
        <p class="hint">播放音乐且有 LRC 歌词时显示在第一行，与上面的电台标题模板相互独立。动态值用 <b>{name}</b>（歌名）、<b>{artist}</b>（歌手）、<b>{album}</b>（专辑）与 <b>{time:格式}</b>（设备服务时区时间）：HH=24 小时、hh=12 小时、A=上午/下午、a=AM/PM、yyyy/MM/dd/mm/ss。留空回落默认 <b>{name}</b>。空字段连接符与空括号自动清理，超宽自动跑马灯。</p>
      </div>
      <div class="esp-section">
        <h4>②b 状态栏 <span class="tag">本页独立</span></h4>
        <div class="esp-field-row"><label>状态栏</label>
          <label class="inline-check"><input type="checkbox" id="esp-sb-enabled" ${sb.enabled ? 'checked' : ''}> 显示</label>
        </div>
        <div class="esp-sb-elements" id="esp-sb-elements">
          ${[
            ['showPage', '页码'],
            ['showTime', '时间'],
            ['showWifiIcon', 'WiFi 图标'],
            ['showRssi', '信号强度'],
            ['showIp', 'IP'],
            ['showBatt', '电量'],
            ['showVolt', '电压'],
          ].map(([k, label]) =>
            `<label class="inline-check"><input type="checkbox" data-sb="${k}" ${sb[k] ? 'checked' : ''} ${sb.enabled ? '' : 'disabled'}> ${label}</label>`).join('')}
        </div>
        <p class="hint">状态栏为本页独立配置：隐藏时正文上移占满顶部。128px 单行放不下全部元素，勾选过多会截断——预览里可实时核对。</p>
      </div>
      <div class="esp-section">
        <h4>③ 按键定义 <span class="tag">按页面切换</span></h4>
        <div class="esp-map-line">
          本机按键映射（设备上报）：<b>${esc(mappingText)}</b>
          <button class="btn small" type="button" id="esp-refresh-pins">刷新引脚</button>
        </div>
        <div class="esp-slotnames">
          <div class="esp-slotnames-label">槽位显示名（可选，屏幕提示用名字代替数字）</div>
          <div class="esp-slotnames-grid">${slotNameFields}</div>
        </div>
        ${missingSlots.length ? `<div class="esp-warn">槽位 ${missingSlots.join('、')} 在本机未启用：按下不会触发。请到设备设置页「物理按键槽位」添加或修改 GPIO，或把按键改到已映射的槽位。</div>` : ''}
        ${(() => {
          const recModes = (page.buttons || []).filter((b) => b.kind === 'rec' && b.enabled !== false)
            .map((b) => b.recMode || 'record');
          const navModes = new Set(['prev', 'next', 'play']);
          const rfRec = (page.buttons || []).filter((b) => b.kind === 'rec' && typeof b.slot === 'string'
            && ESP_REC_MODE_RF_DISABLED.has(b.recMode || 'record'));
          const notes = [];
          if (espDevDraft.role === 'slave' && recModes.length) {
            notes.push(`本设备是从机（电池供电 / 经主机中继），录音与语音留言不可用。当前已配 ${recModes.length} 个语音键，列表与播放会失败，请删除或改配其他动作。`);
          }
          if (rfRec.length) {
            notes.push(`有 ${rfRec.length} 个录音键绑在 433 遥控槽位：433 不支持录音，按键不会生效，请改绑物理槽位。`);
          }
          // 旧版通用切条键（prev/next/play）才依赖先打开列表；新版留言/录音各自的
          // inbox_*/list_* 动作自带打开列表，不触发此提示。存量配置给出迁移引导。
          const legacyNav = recModes.filter((m) => navModes.has(m));
          if (legacyNav.length) {
            notes.push(`检测到 ${legacyNav.length} 个旧版通用切条键（上一条/下一条/重播）：旧版需要先按一个列表键才有内容。新版已把留言、录音拆成各自独立的动作，请改用「收听留言」「收听录音」分组里的「留言/录音上一条、下一条、重播」——按键即出声，无需先打开列表。`);
          }
          return notes.map((t) => `<div class="esp-warn">${esc(t)}</div>`).join('');
        })()}
        <div class="esp-btn-table-wrap">
          <table class="esp-btn-table">
            <thead><tr><th>槽位</th><th>板上 GPIO</th><th>按键名称</th><th>行为</th><th>实体</th><th></th></tr></thead>
            <tbody id="esp-btn-rows">${(page.buttons || []).map(buttonRow).join('')}</tbody>
          </table>
        </div>
        <div class="dt-actions">
          <button class="btn small" type="button" id="esp-add-btn">＋ 添加按键</button>
          <button class="btn small" type="button" id="esp-voice-layout" title="一次配齐听新留言 + 下一条 + 录音 + 立即发送，按键从本页已映射的物理槽位里取">套用语音 4 键推荐布局</button>
        </div>
        <p class="hint">「板上 GPIO」来自设备心跳上报的实际槽位映射（后台只读）。显示「未映射」说明本机没启用该槽位，按下不会触发；名称直接用完整文案，屏幕底部提示行放不下会自动滚动。上方「槽位显示名」只影响屏幕提示（数字 → 蓝色按钮），不改槽位号和 GPIO。<br>槽位下拉里的「433 遥控」是设备级遥控键（编码和名字在右侧「433 遥控键」里维护）：选中后，按该遥控器就执行本页这个按键的动作，屏幕提示同样用遥控键的名字。</p>
      </div>
      <div class="esp-section">
        <h4>④ 翻页与安全</h4>
        <div class="esp-field-row"><label>循环翻页</label>
          <select id="esp-page-loop">
            <option value="1" ${page.loop !== false ? 'selected' : ''}>是（末页回到首页）</option>
            <option value="0" ${page.loop === false ? 'selected' : ''}>否（末页停住）</option>
          </select>
        </div>
        <div class="esp-field-row"><label>空闲返回</label>
          <select id="esp-page-idle">
            <option value="0" ${!page.idle ? 'selected' : ''}>不自动返回</option>
            <option value="60" ${Number(page.idle) === 60 ? 'selected' : ''}>60 秒无操作回首页</option>
            <option value="300" ${Number(page.idle) === 300 ? 'selected' : ''}>5 分钟无操作回首页</option>
          </select>
        </div>
        <div class="esp-field-row"><label>熄屏（人体感应）</label>
          <select id="esp-screen-on">
            <option value="0" ${!screenOnSec ? 'selected' : ''}>常亮（不熄屏）</option>
            <option value="30" ${screenOnSec === 30 ? 'selected' : ''}>人离开后 30 秒熄屏</option>
            <option value="60" ${screenOnSec === 60 ? 'selected' : ''}>人离开后 1 分钟熄屏</option>
            <option value="120" ${screenOnSec === 120 ? 'selected' : ''}>人离开后 2 分钟熄屏</option>
            <option value="300" ${screenOnSec === 300 ? 'selected' : ''}>人离开后 5 分钟熄屏</option>
          </select>
        </div>
        <div class="esp-field-row"><label>语音音量</label>
          <input type="range" id="esp-voice-vol" min="0" max="100" step="5" value="${voiceVol}" style="flex:1">
          <span class="hint" id="esp-voice-vol-val">${voiceVol}%${volNow !== null && volNow !== voiceVol ? ` · 设备实际 ${volNow}%` : ''}</span>
        </div>
        <div class="esp-field-row"><label>录音时长</label>
          <select id="esp-voice-recsec">
            <option value="10" ${recSecVal === 10 ? 'selected' : ''}>最长 10 秒</option>
            <option value="20" ${recSecVal === 20 ? 'selected' : ''}>最长 20 秒</option>
            <option value="30" ${recSecVal === 30 ? 'selected' : ''}>最长 30 秒</option>
          </select>
        </div>
        ${ringtoneRow}
        <div class="esp-field-row"><label>麦克风固定增益倍数</label>
          <input type="range" id="esp-audio-gain" min="1" max="32" step="0.5" value="${audioGainVal}" style="flex:1">
          <span class="hint" id="esp-audio-gain-val">${audioGainVal}×</span>
        </div>
        <div class="esp-field-row"><label>说完静音</label>
          <select id="esp-ai-silence">
            <option value="500" ${srSilenceVal === 500 ? 'selected' : ''}>0.5 秒自动提交</option>
            <option value="800" ${srSilenceVal === 800 ? 'selected' : ''}>0.8 秒自动提交</option>
            <option value="1000" ${srSilenceVal === 1000 ? 'selected' : ''}>1.0 秒自动提交</option>
            <option value="1200" ${srSilenceVal === 1200 ? 'selected' : ''}>1.2 秒自动提交</option>
            <option value="1500" ${srSilenceVal === 1500 ? 'selected' : ''}>1.5 秒自动提交</option>
            <option value="2000" ${srSilenceVal === 2000 ? 'selected' : ''}>2.0 秒自动提交</option>
            <option value="2500" ${srSilenceVal === 2500 ? 'selected' : ''}>2.5 秒自动提交</option>
            <option value="3000" ${srSilenceVal === 3000 ? 'selected' : ''}>3.0 秒自动提交</option>
          </select>
        </div>
        <div class="esp-field-row"><label>语音家长</label>
          <div class="esp-voice-parents">${voiceParentFields}</div>
        </div>
        ${localCitySelect}
        <p class="hint">来电铃声按设备独立设置：从「我的音乐」曲库选一首，来电 60 秒响铃期间循环播放；未选则使用固件本地提示音。曲目在「我的音乐」页维护。</p>
        <p class="hint">语音家长：勾选后，家长端「语音留言」会列出本设备，可按住说话发过来，也能试听本机录音。未勾选则互不可见。录音时长只影响新录音，已有录音不受影响。</p>
        <p class="hint">当地天气城市：智能应答时用户没点名城市（如「今天热不热」），就按这里的城市回答天气；点名了城市表里其它城市则以问题里的为准。城市表在「ESP 设备分类 → 天气城市表」维护。</p>
        <p class="hint">麦克风固定增益倍数：唤醒识别、智能提问、录音留言、训练采集共用这一档固定倍数（不再自动调节）。
        录下来的 wav 就是喂给唤醒模型的音频，可直接裁剪后上传 Edge Impulse 训练；
        电视声大、说话又远时可调到 8~32，近距离说话出现削波时应调小。
        说完静音：只影响「智能提问」的自动提交时间，调大可避免句中停顿被截断。</p>
        <p class="hint">说完很快就自动提交说明把电视声当成人声了，就把静音时间调长一点。改完下一次提问生效，不用刷机（设备日志里 <code>sr stop … clip=0 gain=…</code> 可核对实际参数）。</p>
        <p class="hint">翻页不需要额外硬件：把任意槽位的行为设为「下一页」即可。<br>
        熄屏需要设备本机设置页填「人体感应 OUT GPIO」：有人时亮屏，人持续在就一直亮，人离开后按这里选的秒数熄屏；熄屏期间只保心跳、不拉页面，唤醒时立刻刷新。</p>
      </div>
      <div class="dt-actions">
        <button class="btn primary small" type="button" id="esp-save">保存并下发</button>
        <span class="hint" style="align-self:center">保存后设备下次心跳自动生效</span>
      </div>`;

    $('esp-page-name').addEventListener('input', (event) => {
      page.name = event.target.value;
      $('espdev-title').textContent = `页面配置 · ${page.name || '未命名'}`;
      renderEspPages();
    });

    // 显示开关 → 逐位开放内容行3/4（与服务端 ROW 行、固件渲染同口径）。
    function applyRowVisibility() {
      const vis = espRowVisibility(page);
      const line3Input = $('esp-tpl-line3');
      const line4Input = $('esp-tpl-line4');
      const line3Pick = host.querySelector('[data-tpl-pick="line3"]');
      const line4Pick = host.querySelector('[data-tpl-pick="line4"]');
      const imgOn = !!(page.image && page.image.enabled && page.image.data);
      line3Input.disabled = !vis.line3 || imgOn;
      line4Input.disabled = !vis.line4 || imgOn;
      if (line3Pick) line3Pick.disabled = !vis.line3 || imgOn;
      if (line4Pick) line4Pick.disabled = !vis.line4 || imgOn;
      const hint = $('esp-line-lock-hint');
      if (hint) hint.textContent = !vis.line3
        ? '内容行3/4 未开放：先隐藏「页面名称」或「按键提示」让出屏幕行。'
        : !vis.line4
          ? '内容行4 未开放：再把剩下的「页面名称 / 按键提示」也隐藏，让出第 4 行。'
          : '四行内容位已全部开放，可编辑内容行3、内容行4。';
    }
    $('esp-show-title').addEventListener('change', (event) => {
      page.showTitle = event.target.checked;
      applyRowVisibility();
      drawEspPreview();
    });
    $('esp-show-keys').addEventListener('change', (event) => {
      page.showKeys = event.target.checked;
      applyRowVisibility();
      drawEspPreview();
    });
    $('esp-tpl-main').addEventListener('input', (event) => {
      page.tplMain = event.target.value;
      drawEspPreview();
    });
    $('esp-tpl-sub').addEventListener('input', (event) => {
      page.tplSub = event.target.value;
      drawEspPreview();
    });
    $('esp-tpl-line3').addEventListener('input', (event) => {
      page.tplLine3 = event.target.value;
      drawEspPreview();
    });
    $('esp-tpl-line4').addEventListener('input', (event) => {
      page.tplLine4 = event.target.value;
      drawEspPreview();
    });
    $('esp-value-map').addEventListener('input', (event) => {
      page.valueMap = event.target.value;
      drawEspPreview();
    });
    $('esp-entity-value-map').addEventListener('input', (event) => {
      page.entityValueMap = event.target.value;
      drawEspPreview();
    });
    // 电台字幕页标题行（设备级）：预览按服务时区与服务端同构渲染。
    const radioTitleInput = $('esp-radio-title-tpl');
    const refreshRadioTitlePreview = () => {
      const tpl = espDevDraft.radioTitleTpl || '';
      const rendered = espRenderRadioTitle(tpl, espDevDraft.espTimezone);
      $('esp-radio-title-preview').innerHTML = `标题行预览：<b style="white-space:pre-wrap">${esc(rendered)}</b>${tpl ? '' : '（当前使用全局默认）'}`;
    };
    radioTitleInput?.addEventListener('input', (event) => {
      espDevDraft.radioTitleTpl = event.target.value;
      refreshRadioTitlePreview();
    });
    $('esp-radio-title-pick')?.addEventListener('click', () => espPickRadioTitleToken(radioTitleInput));
    refreshRadioTitlePreview();
    // 音乐歌词页标题行（设备级、与电台独立）：预览用真实歌曲元数据与设备服务时区，与服务端同构渲染。
    const musicTitleInput = $('esp-music-title-tpl');
    const refreshMusicTitlePreview = () => {
      const tpl = espDevDraft.musicTitleTpl || '';
      const rendered = espRenderMusicTitle(tpl, espDevDraft.espTimezone);
      $('esp-music-title-preview').innerHTML = `标题行预览：<b style="white-space:pre-wrap">${esc(rendered)}</b>${tpl ? '' : '（当前使用全局默认）'}`;
    };
    musicTitleInput?.addEventListener('input', (event) => {
      espDevDraft.musicTitleTpl = event.target.value;
      refreshMusicTitlePreview();
    });
    $('esp-music-title-pick')?.addEventListener('click', () => espPickMusicTitleToken(musicTitleInput));
    refreshMusicTitlePreview();
    // 来电铃声（设备级）：按设备从音乐库选曲。
    $('esp-ringtone')?.addEventListener('change', (event) => {
      espDevDraft.ringtone = event.target.value;
    });
    // 状态栏：每页独立。关掉总开关时子项只读，隐藏后正文在预览里上移。
    if (!page.statusBar) page.statusBar = espStatusBarOf(null);
    $('esp-sb-enabled').addEventListener('change', (event) => {
      page.statusBar.enabled = event.target.checked;
      host.querySelectorAll('[data-sb]').forEach((box) => { box.disabled = !event.target.checked; });
      drawEspPreview();
    });
    host.querySelectorAll('[data-sb]').forEach((box) => {
      box.addEventListener('change', () => {
        page.statusBar[box.dataset.sb] = box.checked;
        drawEspPreview();
      });
    });
    // 图片：浏览器本地转 128×64 1-bit，base64 随页面配置下发，不进固件。
    if (!page.image) page.image = { data: '', invert: false, enabled: false };
    const imgFile = $('esp-image-file');
    const pickImgBtn = $('esp-pick-image');
    const clearImgBtn = $('esp-clear-image');
    const imgEnabledBox = $('esp-image-enabled');
    const imgLock = $('esp-image-lock');
    const contentFields = [$('esp-tpl-main'), $('esp-tpl-sub'), $('esp-tpl-line3'), $('esp-tpl-line4'),
      $('esp-value-map'), $('esp-entity-value-map')];
    const contentPickers = [...host.querySelectorAll('[data-tpl-pick], [data-entmap-pick]')];
    // 勾选「显示图片」后整页只出图：锁住上方四个内容框并给出明确提示，
    // 避免用户以为文字还会显示。取消勾选即解锁，已填内容原样保留。
    function applyImageLock() {
      const on = !!(page.image.enabled && page.image.data);
      imgEnabledBox.disabled = !page.image.data;
      contentFields.forEach((el) => { if (el) el.disabled = on; });
      contentPickers.forEach((el) => { el.disabled = on; });
      imgLock.hidden = !on;
      applyRowVisibility();
    }
    applyImageLock();
    imgEnabledBox.addEventListener('change', (event) => {
      page.image.enabled = event.target.checked;
      applyImageLock();
      drawEspPreview();
    });
    pickImgBtn.addEventListener('click', () => imgFile.click());
    imgFile.addEventListener('change', async () => {
      const file = imgFile.files && imgFile.files[0];
      if (!file) return;
      const restore = setBtnBusy(pickImgBtn, '转换中…');
      try {
        const data = await espImageToBits(file);
        page.image.data = data;
        // 上传即勾选「显示图片」，无需再在模板里写 {image}。
        page.image.enabled = true;
        imgEnabledBox.checked = true;
        clearImgBtn.disabled = false;
        applyImageLock();
        drawEspPreview();
        toast('图片已转成 128×64 黑白点阵并开启显示，记得点「保存并下发」', 'ok');
      } catch (error) {
        toast('图片转换失败：' + error.message, 'error');
      } finally {
        restore();
        imgFile.value = '';
      }
    });
    $('esp-image-invert').addEventListener('change', (event) => {
      page.image.invert = event.target.checked;
      drawEspPreview();
    });
    clearImgBtn.addEventListener('click', () => {
      page.image.data = '';
      page.image.enabled = false;
      imgEnabledBox.checked = false;
      clearImgBtn.disabled = true;
      applyImageLock();
      drawEspPreview();
    });
    // 槽位显示名（设备级）：立即影响预览底部提示，保存后随页面配置一起下发。
    host.querySelectorAll('[data-slotname]').forEach((el) => {
      el.addEventListener('input', () => {
        const key = el.dataset.slotname;
        if (!espDevDraft.slotNames) espDevDraft.slotNames = {};
        const value = el.value.trim();
        if (value) espDevDraft.slotNames[key] = value;
        else delete espDevDraft.slotNames[key];
        drawEspPreview();
      });
    });
    // 「插入实体」：在光标处插入 {entity_id}，绑定数量不够时可直接引用任意实体。
    host.querySelectorAll('[data-tpl-pick]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const which = btn.dataset.tplPick;
        const inputIds = {
          main: 'esp-tpl-main', sub: 'esp-tpl-sub',
          line3: 'esp-tpl-line3', line4: 'esp-tpl-line4',
        };
        const titles = {
          main: '插入实体到主状态模板', sub: '插入实体到副状态模板',
          line3: '插入实体到内容行3', line4: '插入实体到内容行4',
        };
        const keys = {
          main: 'tplMain', sub: 'tplSub', line3: 'tplLine3', line4: 'tplLine4',
        };
        const input = $(inputIds[which]);
        if (!input) return;
        // 封装按设备类型取、跟着设备筛选走；失败时空数组，原始实体列表照常可用。
        const wrappers = await buildWrapperPickerEntities(['state', 'attr']);
        openEntityPicker({
          title: titles[which] || '插入实体',
          quickTokens: espRemoteQuickTokens(page),
          // 系统状态/天气城市已从顶部固定块改为虚拟设备，进「设备」下拉筛选。
          extraEntities: espRemoteStatusEntities().concat(espSysVarVirtualEntities()),
          wrappers,
          // 温度、亮度这类值在 HA 里是实体的属性而不是独立实体，列表里选不到，
          // 所以这里允许选中实体后再挑一个属性，插入 `{domain.entity.attr}`。
          withAttributes: true,
          onPick: (entity) => {
            const token = wrapperTokenOf(entity) || (entity.attr ? `{${entity.id}.${entity.attr}}` : `{${entity.id}}`);
            const start = input.selectionStart == null ? input.value.length : input.selectionStart;
            const end = input.selectionEnd == null ? input.value.length : input.selectionEnd;
            input.value = input.value.slice(0, start) + token + input.value.slice(end);
            const pos = start + token.length;
            page[keys[which]] = input.value;
            input.focus();
            input.setSelectionRange(pos, pos);
            drawEspPreview();
          },
        });
      });
    });
    // 「按实体替换」的插入按钮：插入 `entity_id: `，再补 on=…, off=…
    const entMapBtn = host.querySelector('[data-entmap-pick]');
    if (entMapBtn) {
      entMapBtn.addEventListener('click', () => {
        const input = $('esp-entity-value-map');
        openEntityPicker({
          title: '选择要单独替换值的实体',
          onPick: (entity) => {
            const token = `${entity.id}: `;
            const start = input.selectionStart == null ? input.value.length : input.selectionStart;
            const end = input.selectionEnd == null ? input.value.length : input.selectionEnd;
            input.value = input.value.slice(0, start) + token + input.value.slice(end);
            const pos = start + token.length;
            page.entityValueMap = input.value;
            input.focus();
            input.setSelectionRange(pos, pos);
            drawEspPreview();
          },
        });
      });
    }
    $('esp-page-loop').addEventListener('change', (event) => {
      page.loop = event.target.value === '1';
    });
    $('esp-page-idle').addEventListener('change', (event) => {
      page.idle = Number(event.target.value) || 0;
    });
    $('esp-screen-on').addEventListener('change', (event) => {
      // 设备级：保存在 draft 上，随页面一起提交；不随切换页面丢失。
      espDevDraft.screen = { onSeconds: Number(event.target.value) || 0 };
    });
    const volInput = $('esp-voice-vol');
    if (volInput) {
      volInput.addEventListener('input', (event) => {
        espDevDraft.volume = Number(event.target.value) || 0;
        const label = $('esp-voice-vol-val');
        if (label) label.textContent = `${espDevDraft.volume}%`;
      });
    }
    const recSecInput = $('esp-voice-recsec');
    if (recSecInput) {
      recSecInput.addEventListener('change', (event) => {
        espDevDraft.recSec = Number(event.target.value) || 30;
      });
    }
    const aiGainInput = $('esp-audio-gain');
    if (aiGainInput) {
      aiGainInput.addEventListener('input', (event) => {
        espDevDraft.audioGain = Number(event.target.value) || 6;
        const label = $('esp-audio-gain-val');
        if (label) label.textContent = `${espDevDraft.audioGain}×`;
      });
    }
    const aiSilenceInput = $('esp-ai-silence');
    if (aiSilenceInput) {
      aiSilenceInput.addEventListener('change', (event) => {
        espDevDraft.srSilenceMs = Number(event.target.value) || 1200;
      });
    }
    const localCityInput = $('esp-local-weather-city');
    if (localCityInput) {
      localCityInput.addEventListener('change', (event) => {
        espDevDraft.localWeatherCity = String(event.target.value || '');
      });
    }
    host.querySelectorAll('[data-voice-parent]').forEach((el) => {
      el.addEventListener('change', () => {
        const name = el.dataset.voiceParent;
        const set = new Set(Array.isArray(espDevDraft.voiceParents) ? espDevDraft.voiceParents : []);
        if (el.checked) set.add(name); else set.delete(name);
        espDevDraft.voiceParents = [...set];
      });
    });
    document.querySelectorAll('[data-music-edit]').forEach(el => el.addEventListener('click', () => {
      const button = page.buttons.find(b => b.id === el.dataset.musicEdit);
      if (button) editMusicAction(button, renderEspPageEditor);
    }));
    $('esp-add-btn').addEventListener('click', () => {
      page.buttons.push({
        id: espUid('b'), name: '', label: '',
        kind: 'ha', action: 'toggle', param: '',
        entityId: '', slot: 0, enabled: true,
      });
      renderEspPageEditor();
    });
    const layoutBtn = $('esp-voice-layout');
    if (layoutBtn) layoutBtn.addEventListener('click', () => {
      // 从机不承载录音/播放：只在后台提示，不阻止其它配置。
      if (espDevDraft.role === 'slave') {
        toast('本设备是从机，语音留言不可用；请在主机上配置', 'error');
        return;
      }
      // 取本页已映射的物理槽位作推荐布局，避免占用未启用的脚。
      const mapped = [...pinMap.entries()].sort((a, b) => a[0] - b[0]).map(([slot]) => slot);
      const usedElsewhere = new Set((page.buttons || [])
        .filter((b) => b.kind !== 'rec').map((b) => Number(b.slot)).filter((n) => n >= 1));
      const free = mapped.filter((s) => !usedElsewhere.has(s));
      if (free.length < ESP_VOICE_LAYOUT.length) {
        toast(`本机已启用 ${mapped.length} 个物理槽位，空闲 ${free.length} 个；4 键布局需要至少 4 个空闲槽位，请先在设备设置页添加 GPIO`, 'error');
        return;
      }
      // 清掉本页现有语音键，再按推荐布局落 4 个槽位；其它按键不动。
      page.buttons = (page.buttons || []).filter((b) => b.kind !== 'rec');
      ESP_VOICE_LAYOUT.forEach(([mode, label], i) => {
        page.buttons.push({
          id: espUid('b'), name: label, label,
          kind: 'rec', recMode: mode, action: mode,
          param: '', entityId: '', slot: free[i], enabled: true,
        });
      });
      renderEspPageEditor();
      toast('已套用语音 4 键布局，点「保存」生效', 'success');
    });
    $('esp-refresh-pins').addEventListener('click', refreshEspPins);
    $('esp-save').addEventListener('click', saveEspPages);

    host.querySelectorAll('tr[data-btn]').forEach((tr) => {
      const button = page.buttons.find((item) => item.id === tr.dataset.btn);
      if (!button) return;
      tr.querySelectorAll('[data-f]').forEach((el) => {
        const field = el.dataset.f;
        const commit = () => {
          // 数字 = 物理槽位；rfN = 设备级 433 遥控键 id，原样保留字符串。
          if (field === 'slot') button.slot = /^\d+$/.test(el.value) ? (Number(el.value) || 0) : el.value;
          else if (field === 'name') button.name = el.value;
          else if (field === 'remoteTarget') {
            button.remoteTarget = el.value;
            // 换设备后能力表变了：重选第一条命令，参数也跟着重置。
            const dev = espRemoteDeviceOf(button.remoteTarget);
            const cap = dev && (dev.capabilities || [])[0];
            button.action = cap ? cap.cmd : '';
            button.param = espDefaultRemoteParam(cap);
            if (!button.name && cap) button.name = cap.label;
          } else if (field === 'sceneId') {
            button.sceneId = el.value;
            button.action = 'run';
            const scene = espSceneOf(button.sceneId);
            if (!button.name && scene) button.name = scene.name;
          } else if (field === 'entity') {
            button.entityId = el.value.trim();
            // 名称留空时，选中已知实体就用它的人类可读名称自动补上。
            if (!button.name && button.entityId) {
              const entity = espEntityIndex().get(button.entityId);
              if (entity && entity.name) {
                button.name = String(entity.name).slice(0, 40);
                renderEspPageEditor();
                return;
              }
            }
          } else if (field === 'kind') {
            const kind = el.value === 'sys' ? 'sys' : el.value === 'remote' ? 'remote'
              : el.value === 'scene' ? 'scene' : el.value === 'rec' ? 'rec' : el.value === 'music' ? 'music'
                : el.value === 'talkcode' ? 'talkcode' : el.value === 'talk' ? 'talk' : 'ha';
            button.kind = kind;
            button.param = '';
            button.entityId = '';
            if (kind === 'music') {
              button.action = 'music'; button.param = JSON.stringify({ op: 'stop' });
              if (!button.name) button.name = '音乐';
            } else if (kind === 'rec') {
              // 语音键：不绑实体/参数，长按/松开/列表由固件本地处理。
              button.recMode = button.recMode || 'record';
              button.action = button.recMode;
              if (!button.name || button.name === '切换') button.name = '录音';
            } else if (kind === 'scene') {
              // 默认选第一条手动控制，省掉「切了类型还要再选一次」的空状态。
              const first = (state.scenes || []).find((item) => item.kind === 'manual');
              button.sceneId = button.sceneId || (first ? first.id : '');
              button.action = 'run';
              if (!button.name) button.name = first ? first.name : '手动控制';
            } else if (kind === 'sys') {
              button.action = 'next_page';
              if (!button.name) button.name = '下一页';
            } else if (kind === 'talkcode') {
              button.action = 'talkcode';
              if (!button.name) button.name = '语音配对';
            } else if (kind === 'talk') {
              button.action = 'answer';
              if (!button.name || button.name === '切换') button.name = '接听';
            } else if (kind === 'remote') {
              const dev = espRemoteDeviceOf(button.remoteTarget || page.remoteTarget || '');
              const cap = dev && (dev.capabilities || [])[0];
              button.action = cap ? cap.cmd : '';
              button.param = espDefaultRemoteParam(cap);
              if (!button.name && cap) button.name = cap.label;
            } else {
              button.action = 'toggle';
              if (!button.name) button.name = '切换';
            }
          } else if (field === 'action') {
            const value = el.value;
            if (button.kind === 'remote') {
              const dev = espRemoteDeviceOf(button.remoteTarget || page.remoteTarget || '');
              const cap = dev && (dev.capabilities || []).find((item) => item.cmd === value);
              button.action = value;
              button.param = espDefaultRemoteParam(cap);
              if (!button.name && cap) button.name = cap.label;
            } else {
              const isSys = ESP_SYS_VALUES.has(value);
              const m = value.match(/^([a-z_]+)(?:\(([^)]*)\))?$/i);
              button.kind = isSys ? 'sys' : 'ha';
              button.action = m ? m[1] : value;
              button.param = !isSys && m && m[2] != null ? m[2] : '';
              if (isSys) button.entityId = '';
              if (!button.name && el.selectedIndex >= 0) button.name = el.options[el.selectedIndex].text;
            }
          } else if (field === 'talkAction') {
            button.kind = 'talk';
            button.action = el.value;
            button.param = '';
            button.entityId = '';
            button.name = /^\d$/.test(el.value) ? el.value : (ESP_TALK_NAME[el.value] || button.name);
          } else if (field === 'recMode') {
            button.recMode = el.value;
            button.action = el.value;
            const labelPair = ESP_REC_MODE_LABELS.find(([value]) => value === el.value);
            if (!button.name && labelPair) button.name = labelPair[1];
          } else if (field === 'param') {
            button.param = el.value;
          }
          drawEspPreview();
          // 换目标设备后命令表变了，必须重绘整行：否则命令下拉还停在选设备前的空态，
          // 看着像「没拉到数据」，其实 button.action 已经被设成第一条命令了。
          if (field === 'kind' || field === 'action' || field === 'talkAction' || field === 'sceneId' || field === 'remoteTarget' || field === 'recMode') renderEspPageEditor();
        };
        el.addEventListener('change', commit);
        if (field === 'name' || field === 'entity' || field === 'param') el.addEventListener('input', commit);
      });
      const pick = tr.querySelector('[data-pickbtn]');
      if (pick) {
        pick.addEventListener('click', async () => {
          const wrappers = typeof buildWrapperPickerEntities === 'function'
            ? await buildWrapperPickerEntities(['action']) : [];
          openEntityPicker({
            title: `选择按键实体${button.name ? ` · ${button.name}` : ''}`,
            value: button.entityId || '',
            actionableOnly: true,
            wrappers,
            onPick: (entity) => {
              // 封装在这里只用来定位真实实体；动作仍走本页「行为」下拉，
              // 避免在 ESP 页塞入它不认识的动作串。
              const wrapped = entity.__wrapper && typeof wrapperActionOf === 'function'
                ? wrapperActionOf(entity) : null;
              if (entity.__wrapper && !wrapped) return;
              button.entityId = wrapped ? wrapped.entityId : entity.id;
              if (!button.name) button.name = String((wrapped ? wrapped.entityName : entity.name) || '').slice(0, 40);
              renderEspPageEditor();
            },
          });
        });
      }
      // 三手势勾选：单击固定开启；双击 / 长按首次开启直接弹窗配动作。
      tr.querySelectorAll('[data-gon]').forEach((el) => {
        el.addEventListener('change', () => {
          const key = el.dataset.gon;
          const g = espEnsureGestures(button);
          if (el.checked) {
            // 首次开启双击会让单击变慢，先明确确认（小米式提示），再进配置。
            if (!g[key].on && key === 'double'
                && !window.confirm('开启双击后，单击需要等待约 500ms 判断是否有第二下，按键响应会变慢。确定要开启吗？')) {
              el.checked = false;
              return;
            }
            if (!g[key].on && key === 'long'
                && !window.confirm('开启长按后，按住约 0.7 秒会触发长按动作；短按仍按单击处理。确定要开启吗？')) {
              el.checked = false;
              return;
            }
            // 先不写回：在弹窗里选好动作、点保存才真正开通；取消则保持原样。
            el.checked = false;
            espOpenGestureDialog(button.id, key);
          } else {
            g[key].on = false;
            renderEspPageEditor();
          }
        });
      });
      const gestCfg = tr.querySelector('[data-gestcfg]');
      if (gestCfg) gestCfg.addEventListener('click', () => espOpenGestureDialog(button.id));
      // 行为说明默认收起，点一下展开全文；不改配置、不触发重绘。
      tr.querySelectorAll('.esp-rec-hint, .esp-scene-desc').forEach((hint) => {
        hint.addEventListener('click', () => hint.classList.toggle('expanded'));
      });
      const del = tr.querySelector('[data-delbtn]');
      if (del) {
        del.addEventListener('click', () => {
          page.buttons = page.buttons.filter((item) => item.id !== button.id);
          renderEspPageEditor();
        });
      }
      // 上移 / 下移：直接交换数组顺序，不用删掉重填。
      const move = (offset) => {
        const from = page.buttons.indexOf(button);
        const to = from + offset;
        if (from < 0 || to < 0 || to >= page.buttons.length) return;
        page.buttons.splice(from, 1);
        page.buttons.splice(to, 0, button);
        renderEspPageEditor();
      };
      const up = tr.querySelector('[data-upbtn]');
      if (up) up.addEventListener('click', () => move(-1));
      const down = tr.querySelector('[data-downbtn]');
      if (down) down.addEventListener('click', () => move(1));
    });

    drawEspPreview();
  }

  /** 只刷新设备上报的槽位→GPIO，不丢当前页未保存的编辑。 */
  async function refreshEspPins() {
    if (!espDevDraft) return;
    try {
      const cfg = await api(`/api/admin/machines/${encodeURIComponent(espDevDraft.id)}/pages`);
      espDevDraft.buttons = Array.isArray(cfg.buttons) ? cfg.buttons : [];
      renderEspPageEditor();
      toast('已刷新本机引脚映射', 'success');
    } catch (error) {
      toast('刷新失败：' + error.message, 'error');
    }
  }

  /**
   * 设备最近录音：录音键在设备上松开后上传，这里按时间倒序列出并直接试听。
   * 音频走同源会话 cookie 鉴权，<audio src> 不需要额外带 token。
   */
  async function loadEspAudio(deviceId) {
    const box = $('espdev-audio');
    if (!box) return;
    const id = deviceId || (espDevDraft && espDevDraft.id);
    if (!id) {
      box.innerHTML = '<span class="hint">请选择左侧设备</span>';
      return;
    }
    box.innerHTML = '<span class="hint">加载中…</span>';
    const count = $('espdev-audio-count');
    if (count) count.textContent = '';
    try {
      const cfg = await api(`/api/admin/machines/${encodeURIComponent(id)}/esp/audio`);
      const files = (cfg && cfg.files) || [];
      if (count) count.textContent = files.length ? `${files.length} 条` : '';
      if (!files.length) {
        box.innerHTML = '<span class="hint">还没有录音。在设备上长按「录音」键，松手后会自动上传。</span>';
        return;
      }
      const slotNames = (espDevDraft && espDevDraft.slotNames) || {};
      const pad = (n) => String(n).padStart(2, '0');
      box.innerHTML = files.map((file) => {
        const at = new Date(Number(file.ts) || 0);
        const when = `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
        const slotName = slotNames[String(file.slot)] || '';
        const slotText = file.slot
          ? `槽位 ${file.slot}${slotName ? ` · ${slotName}` : ''}`
          : '未绑定槽位';
        const kb = Math.max(1, Math.round((Number(file.size) || 0) / 1024));
        const ms = Number(file.ms) || 0;
        const durText = ms ? `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} 秒` : '';
        return `<div class="esp-audio-item">
          <div class="esp-audio-meta"><b>${esc(when)}</b><span>${esc(slotText)}${durText ? ` · ${durText}` : ''} · ${kb} KB</span></div>
          <audio controls preload="none" src="${esc(file.url)}"></audio>
          <button class="btn small" type="button" data-kws-audio="${esc(file.name)}">归类到 EI</button>
          <button class="btn small" type="button" data-speech="${esc(file.name)}">设备播放</button>
          <button class="btn small danger" type="button" data-delaudio="${esc(file.name)}">删除</button>
        </div>`;
      }).join('');
      box.querySelectorAll('[data-speech]').forEach((btn) => {
        btn.onclick = () => queueEspSpeech(id, btn.getAttribute('data-speech'), btn);
      });
      box.querySelectorAll('[data-kws-audio]').forEach((btn) => {
        btn.onclick = async () => {
          const words = (state.kwsWords || []).map((w) => w.id).filter(Boolean);
          const fallback = ['wake', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'noise', 'unknown'];
          const options = words.length ? words : fallback;
          const label = window.prompt(`输入 EI 标签：${options.join(' / ')}`, options[0]);
          if (!label) return;
          btn.disabled = true;
          try {
            await api(`/api/admin/machines/${encodeURIComponent(id)}/esp/audio-to-kws`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: btn.getAttribute('data-kws-audio'), label: label.trim().toLowerCase() }),
            });
            toast(`已归类到 EI：${label.trim().toLowerCase()}`, 'success');
          } catch (error) {
            toast('归类失败：' + error.message, 'error');
          } finally { btn.disabled = false; }
        };
      });
      box.querySelectorAll('[data-delaudio]').forEach((btn) => {
        btn.onclick = () => deleteEspAudio(id, btn.getAttribute('data-delaudio'));
      });
    } catch (error) {
      box.innerHTML = `<span class="hint">加载失败：${esc(error.message)}</span>`;
    }
  }

  /**
   * 后台「最近留言 20 条」：家长语音留言 + 后台上传音频共用一个收件箱。
   * 列表可试听、重新推给设备播放、删除。
   */
  async function loadEspInbox(deviceId) {
    const box = $('espdev-inbox');
    if (!box) return;
    const id = deviceId || (espDevDraft && espDevDraft.id);
    if (!id) {
      box.innerHTML = '<span class="hint">请选择左侧设备</span>';
      return;
    }
    box.innerHTML = '<span class="hint">加载中…</span>';
    const count = $('espdev-inbox-count');
    if (count) count.textContent = '';
    try {
      const cfg = await api(`/api/admin/machines/${encodeURIComponent(id)}/esp/inbox`);
      const items = (cfg && cfg.items) || [];
      const unread = Number(cfg && cfg.unread) || 0;
      if (count) count.textContent = items.length ? `${items.length} 条${unread ? ` · ${unread} 未读` : ''}` : '';
      if (!items.length) {
        box.innerHTML = '<span class="hint">还没有留言。上传音频或家长端发语音后会出现在这里。</span>';
        return;
      }
      const pad = (n) => String(n).padStart(2, '0');
      box.innerHTML = items.map((item) => {
        const at = new Date(Number(item.ts) || 0);
        const when = `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
        const kb = Math.max(1, Math.round((Number(item.size) || 0) / 1024));
        const ms = Number(item.ms) || 0;
        const durText = ms ? `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} 秒` : '';
        const who = item.name || item.from || '语音留言';
        const state = item.read ? '已读' : '未读';
        return `<div class="esp-audio-item">
          <div class="esp-audio-meta"><b>${esc(when)} · ${esc(who)}</b><span>${esc(state)}${durText ? ` · ${durText}` : ''} · ${kb} KB</span></div>
          <audio controls preload="none" src="${esc(item.url)}"></audio>
          <button class="btn small" type="button" data-replay-inbox="${esc(item.id)}">设备播放</button>
          <button class="btn small danger" type="button" data-del-inbox="${esc(item.id)}">删除</button>
        </div>`;
      }).join('');
      box.querySelectorAll('[data-replay-inbox]').forEach((btn) => {
        btn.onclick = () => replayEspInbox(id, btn.getAttribute('data-replay-inbox'), btn);
      });
      box.querySelectorAll('[data-del-inbox]').forEach((btn) => {
        btn.onclick = () => deleteEspInbox(id, btn.getAttribute('data-del-inbox'));
      });
    } catch (error) {
      box.innerHTML = `<span class="hint">加载失败：${esc(error.message)}</span>`;
    }
  }

  /** 加载设备事件日志（7.60+ 固件上报的开播/结束/断流/录音总账）。 */
  async function loadEspLog(deviceId) {
    const box = $('espdev-log');
    if (!box) return;
    const id = deviceId || (espDevDraft && espDevDraft.id);
    if (!id) {
      box.innerHTML = '<span class="hint">请选择左侧设备</span>';
      return;
    }
    box.innerHTML = '<span class="hint">加载中…</span>';
    const count = $('espdev-log-count');
    if (count) count.textContent = '';
    try {
      const q = ($('espdev-log-q') && $('espdev-log-q').value || '').trim();
      const qs = new URLSearchParams({ deviceId: id, limit: '150' });
      if (q) qs.set('q', q);
      const cfg = await api(`/api/admin/esp/log?${qs.toString()}`);
      const items = (cfg && cfg.items) || [];
      if (count) count.textContent = items.length ? `${items.length} 条` : '';
      if (!items.length) {
        box.innerHTML = '<span class="hint">还没有事件日志。固件 7.60+ 会在播放/录音时上报；老固件无此功能。</span>';
        return;
      }
      const pad = (n) => String(n).padStart(2, '0');
      box.innerHTML = items.map((item) => {
        const at = new Date(Number(item.serverAt) || 0);
        const when = `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
        const t = Number(item.t) || 0;
        const s = String(item.s || '');
        const cls = s.indexOf('[play] end') >= 0 ? 'log-end' : (s.indexOf('stalled') >= 0 || s.indexOf('failed') >= 0 ? 'log-warn' : '');
        return `<div class="esp-log-line ${cls}"><span class="esp-log-time">${esc(when)} +${(t / 1000).toFixed(1)}s</span> ${esc(s)}</div>`;
      }).join('');
    } catch (error) {
      box.innerHTML = `<span class="hint">加载失败：${esc(error.message)}</span>`;
    }
  }

  /** 把一条留言重新排进即时播放队列（设备几秒内播放，不改动留言本身）。 */
  async function replayEspInbox(deviceId, msgId, btn) {
    const id = deviceId || (espDevDraft && espDevDraft.id);
    if (!id || !msgId) return;
    if (btn) { btn.disabled = true; btn.textContent = '已排队'; }
    try {
      await api(`/api/admin/machines/${encodeURIComponent(id)}/esp/speech?inbox=${encodeURIComponent(msgId)}`, { method: 'POST' });
      toast('已加入播放队列，设备在线时几秒内播放', 'success');
      refreshEspSpeechStatus(id);
    } catch (error) {
      toast('重播失败：' + error.message, 'error');
    } finally {
      if (btn) setTimeout(() => { btn.disabled = false; btn.textContent = '设备播放'; }, 3000);
    }
  }

  async function deleteEspInbox(deviceId, msgId) {
    const id = deviceId || (espDevDraft && espDevDraft.id);
    if (!id || !msgId) return;
    if (!window.confirm('删除这条留言？设备将不再收到它。')) return;
    try {
      await api(`/api/admin/machines/${encodeURIComponent(id)}/esp/inbox/${encodeURIComponent(msgId)}`, { method: 'DELETE' });
      toast('已删除', 'success');
      loadEspInbox(id);
    } catch (error) {
      toast('删除失败：' + error.message, 'error');
    }
  }

  /** 删除一条录音（软删除）：后台列表、设备列表、家长端都不再显示。 */
  async function deleteEspAudio(deviceId, name) {
    const id = deviceId || (espDevDraft && espDevDraft.id);
    if (!id || !name) return;
    if (!window.confirm('删除这条录音？设备与家长端将不再显示。')) return;
    try {
      await api(`/api/admin/machines/${encodeURIComponent(id)}/esp/audio/${encodeURIComponent(name)}`, { method: 'DELETE' });
      toast('已删除', 'success');
      loadEspAudio(id);
    } catch (error) {
      toast('删除失败：' + error.message, 'error');
    }
  }

  /**
   * 把一段音频排进设备的播放队列：上传文件直接 POST 原始字节，
   * 服务端按 rate 自动转成 PCM16 WAV（mp3/m4a/flac/ogg/MIDI 均可），并写成一条新留言。
   * 列表里的录音传文件名让服务端直接复用，不用浏览器再读一遍。
   */
  async function queueEspSpeech(deviceId, recName, btn) {
    const id = deviceId || (espDevDraft && espDevDraft.id);
    if (!id) return;
    const path = `/api/admin/machines/${encodeURIComponent(id)}/esp/speech`
      + (recName ? `?rec=${encodeURIComponent(recName)}` : '');
    if (btn) { btn.disabled = true; btn.textContent = '已排队'; }
    try {
      await api(path, { method: 'POST' });
      toast('已加入播放队列，设备在线时几秒内播放', 'success');
      if (btn) setTimeout(() => { btn.disabled = false; btn.textContent = '设备播放'; }, 3000);
      refreshEspSpeechStatus(id);
    } catch (error) {
      toast('发送失败：' + error.message, 'error');
      if (btn) { btn.disabled = false; btn.textContent = '设备播放'; }
    }
  }

  /** 发一段服务端合成的测试音，用来排查功放接线（不依赖录音/上传）。 */
  async function queueEspTone(deviceId) {
    const id = deviceId || (espDevDraft && espDevDraft.id);
    if (!id) return;
    try {
      await api(`/api/admin/machines/${encodeURIComponent(id)}/esp/speech?tone=1`, { method: 'POST' });
      toast('已发送测试音，设备几秒内播放', 'success');
      refreshEspSpeechStatus(id);
    } catch (error) {
      toast('发送失败：' + error.message, 'error');
    }
  }

  /** 上传阶段≤60% 用 XHR 真实字节进度；转码阶段 60~100% 用后端任务阶段。 */
  function showEspUploadProgress(pct, text) {
    const box = $('espdev-upload-progress');
    if (!box) return;
    box.hidden = false;
    const fill = $('espdev-upload-fill');
    if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
    const label = $('espdev-upload-text');
    if (label) label.textContent = text;
  }
  function hideEspUploadProgress() {
    const box = $('espdev-upload-progress');
    if (box) box.hidden = true;
  }

  /** 轮询上传转码任务，完成后刷新留言列表。 */
  async function pollEspUploadTask(deviceId, taskId) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      let task;
      try {
        task = await api(`/api/admin/machines/${encodeURIComponent(deviceId)}/esp/upload/${encodeURIComponent(taskId)}`);
      } catch (error) {
        // 任务表在内存，服务重启后会失效：明确提示，不让用户一直等。
        hideEspUploadProgress();
        toast('进度查询失败（服务可能已重启）：' + error.message, 'error');
        return;
      }
      if (task.state === 'done') {
        showEspUploadProgress(100, '完成');
        const r = task.result || {};
        const info = r.rate ? `${Number(r.rate) / 1000}kHz · ` : '';
        toast(`已作为新留言发送（${info}设备心跳后播放）`, 'success');
        loadEspInbox(deviceId);
        refreshEspSpeechStatus(deviceId);
        setTimeout(hideEspUploadProgress, 1200);
        return;
      }
      if (task.state === 'failed') {
        hideEspUploadProgress();
        toast('转码失败：' + (task.error || '未知错误'), 'error');
        return;
      }
      // 转码阶段映射到 60~95%：阶段文字比假的百分比更诚实。
      const base = Number(task.progress) || 0;
      showEspUploadProgress(60 + Math.round(base * 0.35), task.phase || '处理中…');
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    hideEspUploadProgress();
    toast('转码超时，请到「最近留言」确认是否成功', 'error');
  }

  /** XHR 上传：真实上传百分比 + 后台转码阶段轮询。 */
  function uploadEspSpeech(deviceId, file) {
    const id = deviceId || (espDevDraft && espDevDraft.id);
    if (!id || !file) return;
    const rateEl = $('espdev-speech-rate');
    const rate = rateEl ? rateEl.value : '44100';
    const uploadBtn = $('espdev-speech-upload');
    if (uploadBtn) uploadBtn.disabled = true;
    showEspUploadProgress(0, '正在上传 0%');

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/admin/machines/${encodeURIComponent(id)}/esp/upload`
      + `?name=${encodeURIComponent(file.name)}&rate=${encodeURIComponent(rate)}&ch=1`, true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      const pct = Math.round(event.loaded / event.total * 60);
      showEspUploadProgress(pct, `正在上传 ${Math.round(event.loaded / event.total * 100)}%`);
    };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (_) { /* 非 JSON */ }
      if (xhr.status === 401) {
        hideEspUploadProgress();
        if (typeof showLogin === 'function') showLogin();
        return;
      }
      if (xhr.status !== 200 || !data || data.code !== 0) {
        hideEspUploadProgress();
        toast('上传失败：' + ((data && data.msg) || `HTTP ${xhr.status}`), 'error');
        return;
      }
      const taskId = data.data && data.data.taskId;
      if (!taskId) {
        hideEspUploadProgress();
        toast('上传失败：服务端未返回任务 id', 'error');
        return;
      }
      showEspUploadProgress(62, '已上传，等待转码…');
      pollEspUploadTask(id, taskId);
    };
    xhr.onerror = () => {
      hideEspUploadProgress();
      toast('上传失败：网络错误', 'error');
    };
    xhr.send(file);
    // 按钮在任务结束（成功/失败/超时）后恢复；上传阶段先保持禁用，避免重复提交。
    const restore = setInterval(() => {
      const box = $('espdev-upload-progress');
      if (!box || box.hidden) {
        if (uploadBtn) uploadBtn.disabled = false;
        clearInterval(restore);
      }
    }, 500);
  }

  // 播放状态轮询：面板打开期间每 2 秒问一次，播完自动刷新录音列表。
  let espSpeechTimer = 0;
  let espSpeechLastState = '';

  async function refreshEspSpeechStatus(deviceId) {
    const box = $('espdev-speech-status');
    if (!box) {
      if (espSpeechTimer) { clearInterval(espSpeechTimer); espSpeechTimer = 0; }
      return;
    }
    let data;
    try {
      data = await api(`/api/admin/machines/${encodeURIComponent(deviceId)}/esp/speech`);
    } catch (_) {
      return;
    }
    const job = data && data.job;
    if (!job) {
      if (espSpeechLastState) {
        espSpeechLastState = '';
        loadEspAudio(deviceId);
      }
      box.hidden = true;
      box.textContent = '';
      return;
    }
    espSpeechLastState = job.state || 'queued';
    const text = espSpeechLastState === 'playing' ? '播放中'
      : espSpeechLastState === 'fetching' ? '下载中' : '排队中';
    box.hidden = false;
    box.textContent = `${text}：${job.name || '语音'}`;
  }

  function startEspSpeechWatch(deviceId) {
    if (espSpeechTimer) clearInterval(espSpeechTimer);
    espSpeechLastState = '';
    refreshEspSpeechStatus(deviceId);
    espSpeechTimer = setInterval(() => refreshEspSpeechStatus(deviceId), 2000);
  }

  // ------------------------------------------------------------ 433 遥控键
  //
  // 遥控键属于设备本身（和物理槽位一样），这里只维护「编码 + 显示名」。
  // 每个页面再在「③ 按键定义」里把某个槽位选成遥控键并配置动作。
  // 一个遥控键可以带多个编码：同一个物理按键常会上报按下/松开两个编码，
  // 「补学编码」把它们并进同一个键，任意一个命中都触发同一动作。
  let espRfLearnTimer = 0;
  let espRfEditId = '';

  const espRfKeys = () => (espDevDraft && espDevDraft.rfKeys) || [];

  const espRfCodesOf = (item) => (Array.isArray(item.codes) ? item.codes : (item.code ? [item.code] : []));

  function espRfRowHtml(item, index) {
    const used = (espDevDraft.pages || []).filter((page) =>
      (page.buttons || []).some((button) => button.enabled !== false && button.slot === item.id));
    const usedText = used.length
      ? `已用于：${used.map((page) => page.name || '未命名').join('、')}`
      : '未绑定到任何页面';
    const chips = espRfCodesOf(item)
      .map((code) => `<span class="esp-rf-chip">0x${esc(code)}</span>`).join('');
    return `<div class="esp-rf-row" data-i="${index}">
      <div class="esp-rf-codes">${chips}</div>
      <input class="esp-rf-name" value="${esc(item.name || '')}" maxlength="20" placeholder="名称（屏幕提示用）">
      <span class="esp-rf-used hint">${esc(usedText)}</span>
      <button class="btn small" type="button" data-rf-learn="${index}">补学编码</button>
      <button class="btn small" type="button" data-rf-del="${index}">删除</button>
    </div>`;
  }

  function renderEspRf() {
    const box = $('espdev-rf-list');
    if (!box) return;
    const list = espRfKeys();
    const count = $('espdev-rf-count');
    if (count) count.textContent = list.length ? `· ${list.length} 个` : '';
    if (!list.length) {
      box.innerHTML = '<span class="hint">还没有遥控键，点「学习」按一下遥控器</span>';
      return;
    }
    box.innerHTML = list.map(espRfRowHtml).join('');
    box.querySelectorAll('.esp-rf-row').forEach((row) => {
      const i = Number(row.dataset.i);
      const item = list[i];
      if (!item) return;
      row.querySelector('.esp-rf-name').oninput = (event) => {
        item.name = event.target.value;
        // 名字会出现在按键提示里：边改边刷新预览。
        drawEspPreview();
      };
      row.querySelector('[data-rf-learn]').onclick = () => learnEspRf('append', i);
      row.querySelector('[data-rf-del]').onclick = () => {
        if (!confirm(`删除遥控键「${item.name || item.id}」？各页面里绑定它的按键会变成未绑定。`)) return;
        list.splice(i, 1);
        renderEspRf();
        renderEspPageEditor();
      };
    });
  }

  function nextEspRfId() {
    const used = new Set(espRfKeys().map((item) => item.id));
    for (let i = 1; i <= 64; i += 1) if (!used.has(`rf${i}`)) return `rf${i}`;
    return `rf${espRfKeys().length + 1}`;
  }

  /**
   * 学习：轮询最近捕获的编码。
   * - mode='new'：新建一个遥控键；
   * - mode='append'：把下一个编码并进指定遥控键（按下/松开两个编码合并成一个键）。
   */
  function learnEspRf(mode = 'new', index = -1) {
    const hint = $('espdev-rf-hint');
    const id = espRfEditId;
    if (!id) return;
    const deadline = Date.now() + 30000;
    const startAt = Date.now() - 500;
    clearInterval(espRfLearnTimer);
    const target = mode === 'append' ? espRfKeys()[index] : null;
    if (hint) {
      hint.textContent = mode === 'append'
        ? `请再按一次「${(target && target.name) || '该遥控键'}」，把第二个编码并进来（30 秒内）…`
        : '请按一下遥控器（30 秒内）…';
    }
    espRfLearnTimer = setInterval(async () => {
      if (Date.now() > deadline) {
        clearInterval(espRfLearnTimer);
        if (hint) hint.textContent = '没有收到编码：确认接收板已切到串口模式、D0 接 GPIO21';
        return;
      }
      let data;
      try {
        data = await api(`/api/admin/machines/${encodeURIComponent(id)}/esp/rf`);
      } catch (_) {
        return;
      }
      const list = espRfKeys();
      // 只认真按之后捕获的编码，避免把旧记录当成新按键。
      const fresh = (data.recent || []).filter((entry) => Number(entry.at) >= startAt);
      if (!fresh.length) return;

      if (mode === 'append') {
        const current = list[index];
        if (!current) {
          clearInterval(espRfLearnTimer);
          return;
        }
        const hit = fresh.find((entry) => !espRfCodesOf(current).includes(entry.code));
        if (!hit) return;
        clearInterval(espRfLearnTimer);
        const codes = espRfCodesOf(current);
        if (codes.length >= 8) {
          if (hint) hint.textContent = '单个遥控键最多 8 个编码，删掉多余的再补学';
          return;
        }
        // 同一编码如果原来属于另一个键，直接摘过去，实现「合并成一个键」。
        const owner = list.find((key) => key !== current && espRfCodesOf(key).includes(hit.code));
        // 被并掉的键在页面里可能配过动作：它们会变成「未绑定」，提示用户复查。
        const affected = owner
          ? (espDevDraft.pages || []).filter((page) =>
            (page.buttons || []).some((button) => button.slot === owner.id)).length
          : 0;
        if (owner) {
          owner.codes = espRfCodesOf(owner).filter((code) => code !== hit.code);
          if (!owner.codes.length) {
            const oi = list.indexOf(owner);
            if (oi >= 0) list.splice(oi, 1);
          }
        }
        current.codes = espRfCodesOf(current).concat(hit.code);
        renderEspRf();
        renderEspPageEditor();
        if (hint) {
          hint.textContent = owner
            ? `已把 0x${hit.code} 并入「${current.name}」，重复键已移除；${affected ? `${affected} 个页面用到过它，请重新选动作` : '页面绑定未受影响'}`
            : `已把 0x${hit.code} 并入「${current.name}」，现在任一编码都会触发同一动作`;
        }
        return;
      }

      const known = new Set(list.flatMap(espRfCodesOf));
      const hit = fresh.find((entry) => !known.has(entry.code));
      if (!hit) {
        // 按到的编码已经登记过：给出合并提示并结束本次学习。
        const owner = list.find((key) => espRfCodesOf(key).includes(fresh[0].code));
        if (owner) {
          clearInterval(espRfLearnTimer);
          if (hint) hint.textContent = `这个编码已属于「${owner.name}」；要合并请点它那一行的「补学编码」`;
        }
        return;
      }
      clearInterval(espRfLearnTimer);
      espDevDraft.rfKeys.push({
        id: nextEspRfId(),
        name: `遥控 ${espRfKeys().length + 1}`,
        codes: [hit.code],
      });
      renderEspRf();
      // 新键要立刻出现在当前页的槽位下拉里。
      renderEspPageEditor();
      if (hint) hint.textContent = `已捕获 0x${hit.code}，命名后到「③ 按键定义」选它配动作，最后点「保存并下发」`;
    }, 1500);
  }

  async function saveEspRf(id) {
    const keys = espRfKeys().map((item) => ({
      id: item.id, name: item.name || '', codes: espRfCodesOf(item),
    }));
    try {
      const data = await api(`/api/admin/machines/${encodeURIComponent(id)}/esp/rf`, {
        method: 'PUT',
        body: JSON.stringify({ keys }),
      });
      espDevDraft.rfKeys = Array.isArray(data && data.keys) ? data.keys.slice() : [];
      renderEspRf();
      renderEspPageEditor();
      toast('433 遥控键已保存', 'success');
    } catch (error) {
      toast('保存失败：' + error.message, 'error');
    }
  }

  async function openEspDevEditor(id) {
    const host = $('espdev-editor');
    host.innerHTML = '<div class="empty">加载中…</div>';
    $('espdev-pages').innerHTML = '';
    $('espdev-pagecount').textContent = '';
    // 实体目录只影响下拉候选；没加载成功也能手填 entity_id。
    if (!state.haEntities) {
      try { await loadHaEntities(); } catch (_) { /* 忽略 */ }
    }
    // 遥控设备目录（中控/电视）同理：加载失败时不显示遥控选项，不影响 HA 配置。
    try { await loadEspRemoteDevices(true); } catch (_) { /* 忽略 */ }
    // 音乐库曲目（来电铃声按设备从曲库选）：加载失败不影响页面配置。
    let musicTracks = [];
    try {
      const lib = await api('/api/admin/music');
      musicTracks = Array.isArray(lib && lib.tracks) ? lib.tracks : [];
    } catch (_) { /* 忽略 */ }
    let cfg;
    try {
      cfg = await api(`/api/admin/machines/${encodeURIComponent(id)}/pages`);
    } catch (error) {
      host.innerHTML = `<div class="empty">加载失败：${esc(error.message)}</div>`;
      return;
    }
    state.espTypes = cfg.types || state.deviceTypes || [];
    const dev = state.espDevices.find((d) => d.id === id) || {};
    const pages = (cfg.pages || []).map((page) => ({
      id: page.id,
      name: page.name,
      icon: page.icon || '',
      special: page.special === 'incoming' || page.special === 'dial' ? page.special : '',
      deviceType: page.deviceType || '',
      bindings: Object.assign({ main: '', s1: '', s2: '' }, page.bindings || {}),
      tplMain: page.tplMain || '',
      tplSub: page.tplSub || '',
      tplLine3: page.tplLine3 || '',
      tplLine4: page.tplLine4 || '',
      showTitle: page.showTitle !== false,
      showKeys: page.showKeys !== false,
      valueMap: page.valueMap || '',
      entityValueMap: page.entityValueMap || '',
      remoteTarget: page.remoteTarget || '',
      // 旧配置迁移：遥控按键没有自己的目标设备时，用页面级 remoteTarget 回填，
      // 这样用户保存一次后，每个按键就独立记住自己的目标设备了。
      buttons: (page.buttons || []).map((button) => ({
        ...button,
        remoteTarget: button.remoteTarget || (button.kind === 'remote' ? (page.remoteTarget || '') : ''),
      })),
      loop: page.loop !== false,
      idle: Number(page.idle) || 0,
      statusBar: espStatusBarOf(page),
      image: {
        data: String((page.image && page.image.data) || ''),
        invert: !!(page.image && page.image.invert),
        enabled: !!(page.image && page.image.enabled && page.image.data),
      },
    }));
    if (!pages.length) pages.push(newEspPage(0));
    espDevDraft = {
      id,
      name: dev.name || id,
      // 角色决定能否用语音功能：从机（电池/中继）不承载录音与留言播放。
      role: dev.role === 'slave' ? 'slave' : 'master',
      pages,
      activePageId: pages[0].id,
      // 设备本机上报的槽位→GPIO（read-only），用于在后台显示实际引脚。
      buttons: Array.isArray(cfg.buttons) ? cfg.buttons : [],
      // 槽位显示名（设备级）：屏幕底部提示用「蓝色按钮:空调开关」。
      slotNames: Object.assign({}, cfg.slotNames || {}),
      // 433 遥控键（设备级）：{id, name, codes}，页面槽位下拉直接引用 id。
      rfKeys: (cfg.rfKeys || []).map((item) => ({
        id: item.id,
        name: item.name || '',
        codes: Array.isArray(item.codes) ? item.codes.slice() : (item.code ? [item.code] : []),
      })),
      // 熄屏秒数（设备级）：0 = 常亮。
      screen: Object.assign({ onSeconds: 0 }, cfg.screen || {}),
      // 电台字幕页标题行模板（设备级覆盖；空串 = 全局兜底）与设备服务时区（预览用）。
      radioTitleTpl: String(cfg.radioTitleTpl || ''),
      // 音乐歌词页标题行模板（设备级覆盖；空串 = 全局兜底 {name}，与电台独立）。
      musicTitleTpl: String(cfg.musicTitleTpl || ''),
      // 来电铃声（设备级）：音乐库曲目 id；空串 = 固件本地提示音。
      ringtone: String(cfg.ringtone || ''),
      musicTracks,
      espTimezone: cfg.espTimezone,
      // 语音播放音量（设备级）：0~100，随心跳下发。
      volume: Number.isFinite(Number(cfg.volume)) ? Number(cfg.volume) : 70,
      // 设备上次心跳上报的实际音量（0=静音）：和配置值不同就说明设备本地调过。
      volNow: Number.isFinite(Number(cfg.volNow)) ? Number(cfg.volNow) : null,
      // 单条录音上限（设备级）：10/20/30 秒。
      recSec: [10, 20, 30].includes(Number(cfg.recSec)) ? Number(cfg.recSec) : 30,
      // 提问 VAD 调参（设备级）：输入增益 / 说完静音判定。
      srGain: Number.isFinite(Number(cfg.srGain)) ? Math.max(1, Math.min(32, Number(cfg.srGain))) : 6,
      srSilenceMs: Number.isFinite(Number(cfg.srSilenceMs))
        ? Math.max(500, Math.min(3000, Number(cfg.srSilenceMs))) : 1200,
      // 统一麦克风固定增益倍数；兼容旧配置 recGain/srGain。
      audioGain: Number.isFinite(Number(cfg.audioGain))
        ? Math.max(1, Math.min(32, Number(cfg.audioGain)))
        : (Number.isFinite(Number(cfg.recGain))
          ? Math.max(1, Math.min(32, Number(cfg.recGain)))
          : (Number.isFinite(Number(cfg.srGain)) ? Math.max(1, Math.min(32, Number(cfg.srGain))) : 6)),
      // 语音家长（设备级）：家长端语音留言的可见范围。
      voiceParents: Array.isArray(cfg.voiceParents) ? cfg.voiceParents.slice() : [],
      // 智能应答「当地天气城市」：问题里没点名城市时的默认城市。
      localWeatherCity: String(cfg.localWeatherCity || ''),
      weatherCities: Array.isArray(cfg.weatherCities) ? cfg.weatherCities : [],
    };

    // 从「HA 实体库 → 绑定到 ESP」跳过来：预填成当前页的一个按键。
    const preset = state.espPreset;
    if (preset && preset.deviceId === id) {
      pages[0].buttons.push({
        id: espUid('b'),
        name: preset.name || '',
        label: preset.name || '',
        kind: 'ha',
        action: 'toggle',
        param: '',
        entityId: preset.entityId,
        slot: 0,
        enabled: true,
      });
      state.espPreset = null;
    }

    $('espdev-title').textContent = `页面配置 · ${espDevDraft.name}`;
    renderEspPages();
    renderEspPageEditor();
    renderEspRf();
    const audioRefresh = $('espdev-audio-refresh');
    if (audioRefresh) audioRefresh.onclick = () => loadEspAudio(id);
    const inboxRefresh = $('espdev-inbox-refresh');
    if (inboxRefresh) inboxRefresh.onclick = () => loadEspInbox(id);
    const logRefresh = $('espdev-log-refresh');
    if (logRefresh) logRefresh.onclick = () => loadEspLog(id);
    const logQ = $('espdev-log-q');
    if (logQ) logQ.onkeydown = (e) => { if (e.key === 'Enter') loadEspLog(id); };
    const speechUpload = $('espdev-speech-upload');
    const speechFile = $('espdev-speech-file');
    const speechTone = $('espdev-speech-tone');
    if (speechTone) speechTone.onclick = () => queueEspTone(id);
    if (speechUpload && speechFile) {
      speechUpload.onclick = () => speechFile.click();
      speechFile.onchange = () => {
        const file = speechFile.files && speechFile.files[0];
        speechFile.value = '';
        if (file) uploadEspSpeech(id, file);
      };
    }
    loadEspAudio(id);
    loadEspInbox(id);
    loadEspLog(id);
    startEspSpeechWatch(id);
    espRfEditId = id;
    const rfLearn = $('espdev-rf-learn');
    if (rfLearn) rfLearn.onclick = () => learnEspRf('new');
    const rfSave = $('espdev-rf-save');
    if (rfSave) rfSave.onclick = () => saveEspRf(id);
  }

  /**
   * 双击 / 长按动作编辑弹窗。
   *
   * 单击动作仍在上面的行内编辑；这里只编辑另外两个手势，避免表格被三个
   * 动作编辑器撑得无法阅读。录音键的长按自 7.57 起同样开放配置。
   */
  function espOpenGestureDialog(buttonId, initialKey) {
    const page = espActivePage();
    const button = page && (page.buttons || []).find((item) => item.id === buttonId);
    if (!button) return;
    espEnsureGestures(button);
    // 先编辑副本，点保存才写回，避免取消后留下半套配置。
    const draft = { double: { ...button.gestures.double }, long: { ...button.gestures.long } };
    const longLocked = espRecLongLocked(button);
    // 从行内勾选双击/长按进来时，先把该手势在副本里打开；取消不会写回。
    if ((initialKey === 'double' || initialKey === 'long')
        && !(initialKey === 'long' && longLocked)) {
      draft[initialKey].on = true;
    }

    const root = $('dialog-root');
    if (!root) return;
    const layer = document.createElement('div');
    layer.className = 'ent-pick-layer esp-gest-layer';
    root.appendChild(layer);

    const close = () => layer.remove();
    const remoteDevices = () => state.espRemoteDevices || [];
    const firstManualScene = () => (state.scenes || []).find((item) => item.kind === 'manual');

    const resetAction = (spec, kind) => {
      spec.kind = kind;
      spec.param = '';
      spec.entityId = '';
      if (kind === 'ha') { spec.action = 'toggle'; }
      else if (kind === 'sys') { spec.action = 'next_page'; }
      else if (kind === 'scene') { spec.action = 'run'; spec.sceneId = (firstManualScene() || {}).id || ''; }
      else if (kind === 'rec') { spec.action = 'record'; spec.recMode = 'record'; }
      else if (kind === 'talkcode') { spec.action = 'talkcode'; }
      else if (kind === 'talk') { spec.action = 'answer'; }
      else if (kind === 'music') { spec.action = 'music'; spec.param = JSON.stringify({ op: 'stop' }); }
      else if (kind === 'remote') {
        const dev = remoteDevices()[0];
        const cap = dev && (dev.capabilities || [])[0];
        spec.remoteTarget = dev ? dev.deviceId : '';
        spec.action = cap ? cap.cmd : '';
        spec.param = espDefaultRemoteParam(cap);
      }
    };

    const render = () => {
      layer.innerHTML = `<div class="overlay">
        <div class="card dialog wide esp-gest-dialog" role="dialog" aria-modal="true">
          <div class="dialog-head">
            <h3>手势动作 · ${esc(button.name || button.label || '按键')}</h3>
            <button class="icon-btn" type="button" data-g-close>×</button>
          </div>
          <div class="dialog-body">
            <p class="hint">单击固定生效；双击 / 长按可各自开关，未勾选即不执行（即使已填了动作）。勾了「双击」后，单击需要等约 500ms 确认没有第二下，响应会变慢。</p>
            ${ESP_GESTURE_KEYS.filter((key) => key !== 'single').map((key) => {
              const spec = draft[key];
              const locked = key === 'long' && longLocked;
              return `<div class="esp-gest-editor" data-gkey="${key}">
                <div class="esp-gest-editor-head">
                  <label class="inline-check"><input type="checkbox" data-g-on="${key}" ${spec.on ? 'checked' : ''} ${locked ? 'disabled' : ''}>${esc(ESP_GESTURE_LABELS[key])}动作</label>
                  ${locked ? '<span class="hint">录音键长按固定为录音，不能绑定其它动作</span>' : ''}
                </div>
                ${renderGestureFields(key, spec)}
              </div>`;
            }).join('')}
          </div>
          <div class="dialog-foot">
            <span class="hint">动作保存后随页面下发，设备下次心跳生效。</span>
            <button class="btn" type="button" data-g-close>取消</button>
            <button class="btn primary" type="button" data-g-save>保存手势</button>
          </div>
        </div>
      </div>`;
      bind();
    };

    const renderGestureFields = (key, spec) => {
      const kind = spec.kind || 'ha';
      const isRec = kind === 'rec';
      const isSys = kind === 'sys';
      const isScene = kind === 'scene';
      const isRemote = kind === 'remote';
      const isTalkCode = kind === 'talkcode';
      const isTalk = kind === 'talk';
      const remoteDev = isRemote ? espRemoteDeviceOf(spec.remoteTarget || '') : null;
      const remoteSpec = isRemote && remoteDev
        ? (remoteDev.capabilities || []).find((item) => item.cmd === spec.action) : null;
      const remoteArg = remoteSpec && remoteSpec.args && remoteSpec.args[0];
      const kindSel = `<select data-g-kind="${key}">
        <option value="ha" ${kind === 'ha' ? 'selected' : ''}>HA 动作</option>
        <option value="remote" ${isRemote ? 'selected' : ''}>设备遥控</option>
        <option value="sys" ${isSys ? 'selected' : ''}>系统动作</option>
        <option value="scene" ${isScene ? 'selected' : ''}>手动控制</option>
        <option value="rec" ${isRec ? 'selected' : ''}>录音 / 语音</option>
        <option value="music" ${kind === 'music' ? 'selected' : ''}>音乐播放</option>
        <option value="talkcode" ${isTalkCode ? 'selected' : ''}>语音配对码</option>
        <option value="talk" ${isTalk ? 'selected' : ''}>语音通话</option>
      </select>`;
      if (kind === 'music') return `<div class="esp-gest-fields">${kindSel}<button class="btn small" type="button" data-g-music="${key}">${esc(musicActionSummary(spec.param))}</button></div>`;
      if (isRec) {
        return `<div class="esp-gest-fields">${kindSel}
          <select data-g-rec="${key}">${ESP_REC_MODE_GROUPS.map(([group, values]) =>
            `<optgroup label="${esc(group)}">${values.map((value) => {
              const pair = ESP_REC_MODE_LABELS.find(([v]) => v === value) || [value, value];
              const rfOff = typeof button.slot === 'string' && ESP_REC_MODE_RF_DISABLED.has(value);
              return `<option value="${value}" ${(spec.recMode || 'record') === value ? 'selected' : ''}${rfOff ? ' disabled' : ''}>${pair[1]}${rfOff ? '（433 不支持）' : ''}</option>`;
            }).join('')}</optgroup>`).join('')}</select>
          <span class="hint">录音类手势由固件本地执行；433 遥控槽位也可点按录音（需固件 oled-7.42+）。</span>
        </div>`;
      }
      if (isScene) {
        const manuals = (state.scenes || []).filter((item) => item.kind === 'manual');
        const opts = manuals.map((item) => `<option value="${esc(item.id)}" ${item.id === spec.sceneId ? 'selected' : ''}>${esc(item.name)}</option>`).join('');
        return `<div class="esp-gest-fields">${kindSel}
          <select data-g-scene="${key}"><option value="">选择手动控制…</option>${opts}</select>
        </div>`;
      }
      if (isSys) {
        const opts = ESP_SYS_ACTION_LABELS.map(([value, label]) =>
          `<option value="${esc(value)}" ${value === spec.action ? 'selected' : ''}>${esc(label)}</option>`).join('');
        return `<div class="esp-gest-fields">${kindSel}<select data-g-action="${key}">${opts}</select></div>`;
      }
      if (isTalkCode) {
        return `<div class="esp-gest-fields">${kindSel}<span class="hint">按下后屏幕显示 8 位配对码，手机在 /pair 页面输入即可配对。</span></div>`;
      }
      if (isTalk) {
        return `<div class="esp-gest-fields">${kindSel}<select data-g-action="${key}">${ESP_TALK_ACTIONS.map(([value, label]) =>
          `<option value="${esc(value)}" ${spec.action === value ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select></div>`;
      }
      if (isRemote) {
        const devOpts = remoteDevices().map((dev) => {
          const label = `${dev.name || ''}${dev.online === false ? ' · 离线' : ''}`;
          return `<option value="${esc(dev.deviceId)}" ${dev.deviceId === spec.remoteTarget ? 'selected' : ''}>${esc(label)}</option>`;
        }).join('');
        const cmdOpts = remoteDev
          ? (remoteDev.capabilities || []).map((item) => `<option value="${esc(item.cmd)}" ${item.cmd === spec.action ? 'selected' : ''}>${esc(item.label)}</option>`).join('')
          : '';
        let argField = '';
        if (remoteArg) {
          if (remoteArg.type === 'enum') {
            argField = `<select data-g-param="${key}">${(remoteArg.options || []).map((opt) =>
              `<option value="${esc(opt.value)}" ${opt.value === spec.param ? 'selected' : ''}>${esc(opt.label)}</option>`).join('')}</select>`;
          } else if (remoteArg.type === 'number') {
            argField = `<input data-g-param="${key}" type="number" value="${esc(spec.param || '')}" placeholder="${esc(remoteArg.label || '参数')}">`;
          } else {
            argField = `<input data-g-param="${key}" type="text" value="${esc(spec.param || '')}" maxlength="40" placeholder="${esc(remoteArg.label || '参数')}">`;
          }
        }
        return `<div class="esp-gest-fields">${kindSel}
          <select data-g-target="${key}"><option value="">选择目标设备…</option>${devOpts}</select>
          <select data-g-action="${key}" ${remoteDev ? '' : 'disabled'}>${cmdOpts || '<option value="">先选目标设备</option>'}</select>
          ${argField}
        </div>`;
      }
      // HA 动作：动作下拉 + 参数 + 实体 + 选择器。
      const actionValue = `${spec.action || ''}${spec.param ? `(${spec.param})` : ''}`;
      let actionOpts = ESP_HA_ACTIONS.map(([value, label]) =>
        `<option value="${esc(value)}" ${value === actionValue ? 'selected' : ''}>${esc(label)}</option>`).join('');
      if (!ESP_HA_ACTIONS.some(([value]) => value === actionValue)) {
        actionOpts = `<option value="${esc(actionValue)}" selected>${esc(actionValue || '未选择')}</option>${actionOpts}`;
      }
      return `<div class="esp-gest-fields">${kindSel}
        <select data-g-action="${key}">${actionOpts}</select>
        <input data-g-param="${key}" value="${esc(spec.param || '')}" maxlength="40" placeholder="参数（可选，如 +0.5）">
        <input data-g-entity="${key}" value="${esc(spec.entityId || '')}" placeholder="entity_id" autocomplete="off">
        <button class="btn small" type="button" data-g-pick="${key}">选择实体</button>
      </div>`;
    };

    const bind = () => {
      layer.querySelectorAll('[data-g-close]').forEach((el) => el.addEventListener('click', close));
      const overlay = layer.querySelector('.overlay');
      if (overlay) {
        // 拖选文字划出浮层到遮罩上松开时 click 会在 overlay 上派发；只认 mousedown
        // 也落在遮罩上的才算点遮罩关闭，避免选个文字就把手势配置关掉。
        let pressOnOverlay = false;
        overlay.addEventListener('mousedown', (event) => { pressOnOverlay = event.target === overlay; });
        overlay.addEventListener('click', (event) => {
          if (event.target === overlay && pressOnOverlay) close();
          pressOnOverlay = false;
        });
      }

      layer.querySelectorAll('[data-g-on]').forEach((el) => el.addEventListener('change', () => {
        const key = el.dataset.gOn;
        const spec = draft[key];
        if (!spec) return;
        if (el.checked && !spec.on && key === 'double'
            && !window.confirm('开启双击后，单击需要等待约 500ms 判断是否有第二下，按键响应会变慢。确定要开启吗？')) {
          render();
          return;
        }
        spec.on = el.checked;
        render();
      }));
      layer.querySelectorAll('[data-g-music]').forEach(el => el.addEventListener('click', () => editMusicAction(draft[el.dataset.gMusic], render)));
      layer.querySelectorAll('[data-g-kind]').forEach((el) => el.addEventListener('change', () => {
        const key = el.dataset.gKind;
        const spec = draft[key];
        if (!spec) return;
        resetAction(spec, el.value);
        spec.on = true;
        render();
      }));
      layer.querySelectorAll('[data-g-target]').forEach((el) => el.addEventListener('change', () => {
        const key = el.dataset.gTarget;
        const spec = draft[key];
        const dev = espRemoteDeviceOf(el.value);
        const cap = dev && (dev.capabilities || [])[0];
        spec.remoteTarget = el.value;
        spec.action = cap ? cap.cmd : '';
        spec.param = espDefaultRemoteParam(cap);
        render();
      }));
      layer.querySelectorAll('[data-g-action]').forEach((el) => el.addEventListener('change', () => {
        const key = el.dataset.gAction;
        const spec = draft[key];
        if (spec.kind === 'remote') {
          const dev = espRemoteDeviceOf(spec.remoteTarget || '');
          const cap = dev && (dev.capabilities || []).find((item) => item.cmd === el.value);
          spec.action = el.value;
          spec.param = espDefaultRemoteParam(cap);
        } else if (spec.kind === 'ha') {
          const m = el.value.match(/^([a-z_]+)(?:\(([^)]*)\))?$/i);
          spec.action = m ? m[1] : el.value;
          spec.param = m && m[2] != null ? m[2] : '';
        } else {
          spec.action = el.value;
        }
        render();
      }));
      layer.querySelectorAll('[data-g-rec]').forEach((el) => el.addEventListener('change', () => {
        const spec = draft[el.dataset.gRec];
        spec.recMode = el.value;
        spec.action = el.value;
        render();
      }));
      layer.querySelectorAll('[data-g-scene]').forEach((el) => el.addEventListener('change', () => {
        draft[el.dataset.gScene].sceneId = el.value;
        render();
      }));
      layer.querySelectorAll('[data-g-param]').forEach((el) => {
        const commit = () => { draft[el.dataset.gParam].param = el.value; };
        el.addEventListener('input', commit);
        el.addEventListener('change', commit);
      });
      layer.querySelectorAll('[data-g-entity]').forEach((el) => {
        el.addEventListener('input', () => { draft[el.dataset.gEntity].entityId = el.value.trim(); });
      });
      layer.querySelectorAll('[data-g-pick]').forEach((el) => el.addEventListener('click', () => {
        const key = el.dataset.gPick;
        openEntityPicker({
          title: `选择${ESP_GESTURE_LABELS[key]}动作实体${button.name ? ` · ${button.name}` : ''}`,
          value: draft[key].entityId || '',
          actionableOnly: true,
          onPick: (entity) => {
            draft[key].entityId = entity.id;
            draft[key].on = true;
            render();
          },
        });
      }));
      const save = layer.querySelector('[data-g-save]');
      if (save) save.addEventListener('click', () => {
        // 勾了开关却没配好动作 = 未开通；保存前拦一下，避免回显时又变回未勾选。
        for (const key of ['double', 'long']) {
          const spec = draft[key];
          if (!spec.on) continue;
          if (spec.kind === 'ha' && !String(spec.entityId || '').trim()) {
            toast(`${ESP_GESTURE_LABELS[key]}动作还没选实体`, 'error');
            return;
          }
          if (spec.kind === 'scene' && !String(spec.sceneId || '').trim()) {
            toast(`${ESP_GESTURE_LABELS[key]}动作还没选手动控制`, 'error');
            return;
          }
          if (spec.kind === 'remote' && (!String(spec.remoteTarget || '').trim() || !String(spec.action || '').trim())) {
            toast(`${ESP_GESTURE_LABELS[key]}动作还没选遥控设备/命令`, 'error');
            return;
          }
        }
        button.gestures.double = { ...draft.double };
        button.gestures.long = longLocked
          ? { ...espEmptyGesture(), on: false }
          : { ...draft.long };
        renderEspPageEditor();
        toast('手势动作已更新，点「保存」后生效', 'success');
        close();
      });
    };

    render();
  }

  async function saveEspPages() {
    if (!espDevDraft) return;
    const activeId = espDevDraft.activePageId;
    const payload = {
      // 槽位显示名是设备级配置，和页面一起保存。
      slotNames: espDevDraft.slotNames || {},
      // 433 遥控键（设备级）：刚学习还没单独保存的键也能被页面立即引用。
      rfKeys: espRfKeys().map((item) => ({
        id: item.id, name: item.name || '', codes: espRfCodesOf(item),
      })),
      // 熄屏秒数（设备级）：0 = 常亮。
      screen: { onSeconds: Number((espDevDraft.screen || {}).onSeconds) || 0 },
      // 电台字幕页标题行模板（设备级覆盖；空串 = 全局默认）。
      radioTitleTpl: String(espDevDraft.radioTitleTpl || ''),
      // 音乐歌词页标题行模板（设备级覆盖；空串 = 全局默认，与电台独立）。
      musicTitleTpl: String(espDevDraft.musicTitleTpl || ''),
      // 来电铃声（设备级）：音乐库曲目 id；空串 = 本地提示音。
      ringtone: String(espDevDraft.ringtone || ''),
      // 语音音量（设备级）：随心跳下发。
      volume: Number.isFinite(Number(espDevDraft.volume)) ? Number(espDevDraft.volume) : 70,
      // 单条录音上限（设备级）：10/20/30 秒。
      recSec: [10, 20, 30].includes(Number(espDevDraft.recSec)) ? Number(espDevDraft.recSec) : 30,
      // 统一麦克风固定增益倍数：随心跳下发，下一次采集生效。
      audioGain: Number.isFinite(Number(espDevDraft.audioGain)) ? Number(espDevDraft.audioGain) : 6,
      srSilenceMs: Number.isFinite(Number(espDevDraft.srSilenceMs)) ? Number(espDevDraft.srSilenceMs) : 1200,
      // 语音家长（设备级）：家长端「语音留言」只显示勾选了当前账号的设备。
      voiceParents: Array.isArray(espDevDraft.voiceParents) ? espDevDraft.voiceParents.slice() : [],
      // 智能应答当地天气城市（设备级）。
      localWeatherCity: String(espDevDraft.localWeatherCity || ''),
      pages: espDevDraft.pages.map((page) => ({
        id: page.id,
        name: page.name,
        icon: page.icon,
        special: page.special || '',
        deviceType: page.deviceType,
        bindings: page.bindings,
        tplMain: page.tplMain || '',
        tplSub: page.tplSub || '',
        tplLine3: page.tplLine3 || '',
        tplLine4: page.tplLine4 || '',
        showTitle: page.showTitle !== false,
        showKeys: page.showKeys !== false,
        valueMap: page.valueMap || '',
        entityValueMap: page.entityValueMap || '',
        remoteTarget: page.remoteTarget || '',
        loop: page.loop !== false,
        idle: Number(page.idle) || 0,
        statusBar: espStatusBarOf(page),
        image: {
          data: String((page.image && page.image.data) || ''),
          invert: !!(page.image && page.image.invert),
          enabled: !!(page.image && page.image.enabled && page.image.data),
        },
        buttons: (page.buttons || []).map((button) => ({
          id: button.id,
          name: button.name || '',
          // label 仅保留给旧固件协议，值与完整名称一致，不再截短。
          label: button.name || button.label || '',
          kind: button.kind === 'sys' ? 'sys' : button.kind === 'remote' ? 'remote'
            : button.kind === 'scene' ? 'scene' : button.kind === 'rec' ? 'rec' : button.kind === 'music' ? 'music'
              : button.kind === 'talkcode' ? 'talkcode' : button.kind === 'talk' ? 'talk' : 'ha',
          sceneId: button.kind === 'scene' ? (button.sceneId || '') : '',
          remoteTarget: button.kind === 'remote' ? (button.remoteTarget || '') : '',
          action: button.kind === 'music' ? 'music' : button.kind === 'rec' ? (button.recMode || 'record')
            : button.kind === 'remote' ? button.action
              : button.kind === 'sys' ? button.action
                : button.kind === 'scene' ? 'run'
                  : button.kind === 'talkcode' ? 'talkcode'
                    : button.kind === 'talk' ? button.action
                      : `${button.action}${button.param ? `(${button.param})` : ''}`,
          recMode: button.kind === 'rec' ? (button.recMode || 'record') : '',
          param: button.param || '',
          entityId: button.kind === 'ha' ? (button.entityId || '') : '',
          slot: typeof button.slot === 'string' ? button.slot : (Number(button.slot) || 0),
          enabled: button.enabled !== false,
          // 三手势：单击固定 on，双击 / 长按按勾选下发，未开通即执行 0。
          gestures: (() => {
            const g = espEnsureGestures(button);
            return {
              single: espGesturePayload({ ...espGestureSpec(button, 'single'), on: true }),
              double: espGesturePayload(g.double),
              long: espGesturePayload(g.long),
            };
          })(),
        })),
      })),
    };
    const id = espDevDraft.id;
    try {
      await api(`/api/admin/machines/${encodeURIComponent(id)}/pages`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      // 误配提醒：不阻止保存（用户要求「提示即可」），只把风险讲清楚。
      const allRec = payload.pages.flatMap((p) => p.buttons.filter((b) => b.kind === 'rec'));
      if (espDevDraft.role === 'slave' && allRec.length) {
        toast(`已保存，但从机不支持语音：本配置含 ${allRec.length} 个语音键，设备端无法录音/播放`, 'error');
      } else if (allRec.some((b) => typeof b.slot === 'string' && ESP_REC_MODE_RF_DISABLED.has(b.recMode))) {
        toast('已保存，但 433 遥控槽位的录音键不会生效，请改绑物理槽位', 'error');
      } else {
        toast('页面配置已保存，设备下次心跳自动生效', 'success');
      }
      await loadEspDevices(true);
      await openEspDevEditor(id);
      // 回到保存前选中的页，避免保存后跳回第 1 页。
      if (espDevDraft && espDevDraft.pages.some((page) => page.id === activeId)) {
        espDevDraft.activePageId = activeId;
        renderEspPages();
        renderEspPageEditor();
      }
    } catch (error) {
      toast('保存失败：' + error.message, 'error');
    }
  }

  if ($('espdev-theme')) $('espdev-theme').addEventListener('change', drawEspPreview);

  // ESP 设备分类的刷新按钮
  if ($('espdev-reload')) $('espdev-reload').addEventListener('click', () => {
    Promise.all([loadDeviceTypes(true), loadHaEntities().catch(() => {}), loadEspDevices(true)])
      .then(() => { if (state.espDevEditId) return openEspDevEditor(state.espDevEditId); })
      .catch((error) => toast('刷新失败：' + error.message, 'error'));
  });

  // ------------------------------------------------------------ 天气城市映射表

  async function loadWeatherCities(force = false) {
    if (state.weatherCities && !force) return state.weatherCities;
    const data = await api('/api/admin/weather/cities');
    state.weatherCities = data.cities || [];
    state.weatherRefCounts = data.refCounts || {};
    state.weatherCache = data.cache || null;
    state.weatherSeedNames = data.seedNames || [];
    return state.weatherCities;
  }

  function espCopyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).catch(() => {});
      return;
    }
    // admin 常跑在局域网 http 上，Clipboard API 不可用，退回 execCommand。
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (error) { /* 复制失败不打断主流程 */ }
    ta.remove();
  }

  /**
   * 城市表只在这里维护；home/tv 运行时不读这份配置。
   * id 由服务端按「首字母 → 全拼 → 序号」生成，落库后不可改，改名不影响缓存 key。
   */
  async function openWeatherCitiesDialog() {
    let data;
    try {
      data = await api('/api/admin/weather/cities');
    } catch (error) {
      toast('城市表加载失败：' + error.message, 'error');
      return;
    }
    state.weatherCities = data.cities || [];
    state.weatherRefCounts = data.refCounts || {};
    state.weatherCache = data.cache || null;
    state.weatherSeedNames = data.seedNames || [];

    const layer = document.createElement('div');
    layer.className = 'ent-pick-layer weather-city-layer';
    layer.innerHTML = `
      <div class="overlay">
        <div class="card dialog wide" role="dialog" aria-modal="true">
          <div class="dialog-head">
            <h3>天气城市映射表</h3>
            <button class="icon-btn" type="button" data-wc-close>×</button>
          </div>
          <div class="dialog-body">
            <p class="hint">模板里写 <code>{sys.weather.gz}</code> 就会显示对应城市天气；一页可以写多个城市。<b>auto</b> 是固定项，取服务端出口 IP 定位，失败回退到默认城市。<br>
            id 由城市名自动生成（首字母冲突时改全拼，再冲突加序号），<b>创建后不可修改</b>；改名只影响显示，不影响缓存。表内改动与 home/tv 无关。</p>
            <div class="wc-add">
              <label>城市名 <input type="text" id="wc-new-name" maxlength="20" placeholder="例：镇江"></label>
              <label>查询地点（可空） <input type="text" id="wc-new-location" maxlength="40" placeholder="默认同城市名"></label>
              <button class="btn small primary" type="button" id="wc-add-btn">＋ 新增城市</button>
            </div>
            <div class="wc-table-wrap">
              <table class="wc-table">
                <thead><tr><th>id（不可改）</th><th>城市名</th><th>查询地点</th><th>引用</th><th>操作</th></tr></thead>
                <tbody id="wc-rows"></tbody>
              </table>
            </div>
            <div class="wc-foot">
              <span class="wc-cache" id="wc-cache"></span>
              <button class="btn small" type="button" id="wc-reseed">从种子文件补入</button>
              <button class="btn small primary" type="button" id="wc-save">保存修改</button>
            </div>
          </div>
          <div class="dialog-foot">
            <span class="hint">被引用的城市不能直接删，先把模板里的 <code>{sys.weather.id}</code> 换掉。</span>
            <button class="btn" type="button" data-wc-close>关闭</button>
          </div>
        </div>
      </div>`;
    $('dialog-root').appendChild(layer);
    const close = () => { layer.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (event) => { if (event.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    layer.querySelectorAll('[data-wc-close]').forEach((btn) => btn.addEventListener('click', close));
    layer.querySelector('.overlay').addEventListener('click', (event) => {
      if (event.target === layer.querySelector('.overlay')) close();
    });

    const rowsEl = layer.querySelector('#wc-rows');
    const cacheEl = layer.querySelector('#wc-cache');
    const renderRows = () => {
      const refCounts = state.weatherRefCounts || {};
      rowsEl.innerHTML = (state.weatherCities || []).map((c) => {
        const fixed = c.id === 'auto';
        const refs = Number(refCounts[c.id]) || 0;
        return `<tr data-city="${esc(c.id)}">
          <td><code>{sys.weather.${esc(c.id)}}</code><button class="wc-copy" type="button" data-copy="${esc(c.id)}" title="复制变量">复制</button></td>
          <td><input type="text" data-field="name" maxlength="20" value="${esc(c.name)}" ${fixed ? 'disabled' : ''}></td>
          <td><input type="text" data-field="location" maxlength="40" value="${esc(c.location || '')}" ${fixed ? 'disabled' : ''}></td>
          <td>${fixed ? '固定' : (refs ? `<b class="wc-used">${refs} 处</b>` : '—')}</td>
          <td><button class="btn small" type="button" data-del="${esc(c.id)}" ${fixed || refs ? 'disabled' : ''}>删除</button></td>
        </tr>`;
      }).join('');
      const cache = state.weatherCache || {};
      const items = cache.items || [];
      const seeds = Array.from(new Set(state.weatherSeedNames || []));
      const names = new Set((state.weatherCities || []).filter((c) => c.id !== 'auto').map((c) => c.name));
      const seedDiff = seeds.length
        ? ` · 种子 weather_cities.txt ${seeds.length} 项 · 多 ${seeds.filter((n) => !names.has(n)).length} / 少 ${[...names].filter((n) => !seeds.includes(n)).length}`
        : ' · 种子文件不存在（可用下方按钮补入）';
      cacheEl.innerHTML = `${cache.hasKey ? '天气接口已配置' : '<b class="wc-warn">未配置天气 API Key，天气变量会留空</b>'}
        · 默认城市 ${esc(cache.defaultCity || '—')} · 缓存 ${items.length} 项${esc(seedDiff)}`
        + (items.length ? `<br><span class="muted">${items.map((hit) => `${esc(hit.id)}:${esc(hit.source || '')}`).join(' · ')}</span>` : '');
      rowsEl.querySelectorAll('[data-copy]').forEach((btn) => btn.addEventListener('click', () => {
        espCopyText(`{sys.weather.${btn.dataset.copy}}`);
        toast('变量已复制，粘到主状态/副状态模板即可', 'ok');
      }));
      rowsEl.querySelectorAll('[data-del]').forEach((btn) => btn.addEventListener('click', async () => {
        if (!confirm(`删除城市「${btn.dataset.del}」？`)) return;
        const restore = setBtnBusy(btn, '删除中…');
        try {
          const result = await api(`/api/admin/weather/cities/${encodeURIComponent(btn.dataset.del)}`, { method: 'DELETE' });
          state.weatherCities = result.cities || [];
          await loadWeatherCities(true);
          renderRows();
          drawEspPreview();
          toast('城市已删除', 'ok');
        } catch (error) { toast('删除失败：' + error.message, 'error'); restore(); }
      }));
    };
    renderRows();

    layer.querySelector('#wc-add-btn').addEventListener('click', async (event) => {
      const nameInput = layer.querySelector('#wc-new-name');
      const locInput = layer.querySelector('#wc-new-location');
      const name = nameInput.value.trim();
      if (!name) { toast('请填城市名', 'error'); return; }
      const restore = setBtnBusy(event.currentTarget, '新增中…');
      try {
        const result = await api('/api/admin/weather/cities', {
          method: 'POST',
          body: JSON.stringify({ name, location: locInput.value.trim() }),
        });
        await loadWeatherCities(true);
        renderRows();
        drawEspPreview();
        nameInput.value = '';
        locInput.value = '';
        toast(`已新增 ${result.city.name} → ${result.city.id}${result.note ? `（${result.note}）` : ''}`, 'ok');
      } catch (error) { toast('新增失败：' + error.message, 'error'); }
      finally { restore(); }
    });

    layer.querySelector('#wc-save').addEventListener('click', async (event) => {
      const restore = setBtnBusy(event.currentTarget, '保存中…');
      try {
        let changed = 0;
        for (const tr of rowsEl.querySelectorAll('tr[data-city]')) {
          const id = tr.dataset.city;
          if (id === 'auto') continue;
          const original = (state.weatherCities || []).find((c) => c.id === id);
          if (!original) continue;
          const name = tr.querySelector('[data-field="name"]').value.trim();
          const location = tr.querySelector('[data-field="location"]').value.trim();
          if (name === original.name && location === (original.location || '')) continue;
          await api(`/api/admin/weather/cities/${encodeURIComponent(id)}`, {
            method: 'PUT',
            body: JSON.stringify({ name, location }),
          });
          changed += 1;
        }
        await loadWeatherCities(true);
        renderRows();
        drawEspPreview();
        toast(changed ? `已保存 ${changed} 个城市` : '没有需要保存的改动', 'ok');
      } catch (error) { toast('保存失败：' + error.message, 'error'); }
      finally { restore(); }
    });

    layer.querySelector('#wc-reseed').addEventListener('click', async (event) => {
      const restore = setBtnBusy(event.currentTarget, '补入中…');
      try {
        const result = await api('/api/admin/weather/cities/reseed', { method: 'POST' });
        await loadWeatherCities(true);
        renderRows();
        drawEspPreview();
        toast(result.msg || `已补入 ${(result.added || []).length} 个城市`, 'ok');
      } catch (error) { toast('补入失败：' + error.message, 'error'); }
      finally { restore(); }
    });
  }

  if ($('esp-weather-cities')) $('esp-weather-cities').addEventListener('click', openWeatherCitiesDialog);

  // ------------------------------------------------------------ 远程设备配置

  // 唤醒间隔候选：与设备设置页保持一致。
  const ESP_CFG_INTERVALS = [
    [300, '5 分钟'], [600, '10 分钟'], [1800, '30 分钟'],
    [3600, '1 小时'], [7200, '2 小时'], [10800, '3 小时'], [21600, '6 小时'],
  ];

  /**
   * 设备深睡后连不上它自己的设置页，所以在服务端存一份「期望配置」，
   * 带版本号随心跳下发；设备醒来发现版本变了就拉取并写入 NVS。
   * 设备当前实际值回显在输入框的占位提示里，便于对照。
   */
  async function editDeviceCfg(machine) {
    let data;
    try {
      data = await api(`/api/admin/machines/${encodeURIComponent(machine.id)}/devicecfg`);
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    const cfg = data.cfg || {};
    const now = data.now || null;
    const cfgPins = Array.isArray(cfg.pins) ? cfg.pins : [];
    const nowPins = now && Array.isArray(now.pins) ? now.pins : [];
    const pinRows = Array.from({ length: 8 }, (_, i) => {
      const value = Number.isInteger(cfgPins[i]) && cfgPins[i] >= 0 ? cfgPins[i] : '';
      const actual = Number.isInteger(nowPins[i]) && nowPins[i] >= 0 ? nowPins[i] : null;
      return `<div class="esp-field-row"><label>槽位 ${i + 1} 引脚</label>
        <input data-pin="${i + 1}" type="number" min="0" max="48" value="${value}" placeholder="空=不启用${actual !== null ? `（实际 GPIO${actual}）` : ''}"></div>`;
    }).join('');
    const intervalOptions = ESP_CFG_INTERVALS.map(([sec, label]) =>
      `<option value="${sec}" ${Number(cfg.otaCheckSec) === sec ? 'selected' : ''}>${label}</option>`).join('');
    const host = document.createElement('div');
    host.innerHTML = `
      <p class="hint">保存的是「期望配置」，设备下次心跳或唤醒时自动应用；涉及引脚/角色的改动会让设备重启一次。输入框占位提示是设备上报的实际值。</p>
      <div class="esp-field-row"><label>角色</label>
        <select data-field="role">
          <option value="master" ${cfg.role !== 'slave' ? 'selected' : ''}>主机（常电）</option>
          <option value="slave" ${cfg.role === 'slave' ? 'selected' : ''}>从机（电池休眠）</option>
        </select></div>
      <div class="esp-field-row"><label>主机 MAC</label>
        <input data-field="masterMac" value="${esc(cfg.masterMac || '')}" placeholder="AA:BB:CC:DD:EE:FF${now && now.master ? `（实际 ${esc(now.master)}）` : ''}"></div>
      <div class="esp-field-row"><label>空闲休眠（秒）</label>
        <input data-field="idleSleep" type="number" min="0" max="3600" value="${Number(cfg.idleSleep) || 0}" placeholder="0=不休眠${now ? `（实际 ${Number(now.sleep) || 0}）` : ''}"></div>
      <div class="esp-field-row"><label>唤醒间隔</label>
        <select data-field="otaCheckSec">${intervalOptions}</select></div>
      <label class="inline-check"><input data-field="autoUpdate" type="checkbox" ${cfg.autoUpdate !== false ? 'checked' : ''}> 自动更新</label>
      <label class="inline-check" title="播报/等待应答/试听期间关闭麦克风识别，避免喇叭回声被当成唤醒词而打断播放"><input data-field="kwsQuietOnPlay" type="checkbox" ${cfg.kwsQuietOnPlay !== false ? 'checked' : ''}> 播报时暂停语音识别</label>
      <label class="inline-check"><input data-field="kwsDiagnostic" type="checkbox" ${cfg.kwsDiagnostic === true ? 'checked' : ''}> 命中录音诊断（默认关闭）</label>
      <p class="hint">开启后保存命中的一秒模型输入，可能含家庭对话；仅管理员可试听，保留7天，每设备每日最多1000条，至少间隔10秒。音频任务优先，样本可能跳过；不改变播报识别设置，不自动加入训练集。在「关键词训练」命中分析区查看。</p>
      <label class="inline-check" title="开启后音乐播放期间一直显示音乐屏；关闭（默认）只在开始/暂停/继续/切歌时短暂提示后返回主屏"><input data-field="musicKeepScreen" type="checkbox" ${cfg.musicKeepScreen === true ? 'checked' : ''}> 音乐播放时保持音乐屏常驻</label>
      <div class="esp-field-row"><label>人体感应引脚</label>
        <input data-field="pirPin" type="number" min="-1" max="48" value="${Number(cfg.pirPin)}" placeholder="-1=未接${now ? `（实际 ${Number(now.pir)}）` : ''}"></div>
      <div class="esp-field-row"><label>联网键槽位</label>
        <input data-field="netSlot" type="number" min="0" max="8" value="${Number(cfg.netSlot) || 0}" placeholder="0=不启用${now ? `（实际 ${Number(now.net) || 0}）` : ''}"></div>
      <div class="esp-field-row"><label>电池引脚 / 分压</label>
        <input data-field="batPin" type="number" min="-1" max="48" value="${Number(cfg.batPin)}" placeholder="-1=未接${now ? `（实际 ${Number(now.batpin)}）` : ''}">
        <input data-field="batDiv" type="number" min="1" max="10" value="${Number(cfg.batDiv) || 2}" placeholder="分压比"></div>
      <h4 style="margin:14px 0 6px">按键引脚（槽位 → GPIO）</h4>
      ${pinRows}`;
    openDialog({
      title: `远程配置 · ${machine.name || machine.id}`,
      content: host,
      wide: true,
      onSave: async () => {
        const field = (name) => host.querySelector(`[data-field="${name}"]`);
        const payload = {
          role: field('role').value,
          masterMac: field('masterMac').value,
          idleSleep: Number(field('idleSleep').value) || 0,
          autoUpdate: field('autoUpdate').checked,
          kwsQuietOnPlay: field('kwsQuietOnPlay').checked,
          kwsDiagnostic: field('kwsDiagnostic').checked,
          musicKeepScreen: field('musicKeepScreen').checked,
          otaCheckSec: Number(field('otaCheckSec').value) || 21600,
          pirPin: Number(field('pirPin').value),
          netSlot: Number(field('netSlot').value) || 0,
          batPin: Number(field('batPin').value),
          batDiv: Number(field('batDiv').value) || 2,
          pins: Array.from(host.querySelectorAll('[data-pin]'))
            .map((el) => (el.value === '' ? -1 : Number(el.value))),
        };
        await api(`/api/admin/machines/${encodeURIComponent(machine.id)}/devicecfg`, { method: 'PUT', body: JSON.stringify(payload) });
      },
    });
  }

  // ------------------------------------------------------------ Tab

