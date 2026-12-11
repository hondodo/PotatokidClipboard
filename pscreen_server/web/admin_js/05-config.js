'use strict';

  const ESP_ACTION_LABELS = [
    ['toggle', '切换'],
    ['turn_on', '开'],
    ['turn_off', '关'],
    ['run', '执行（script/scene）'],
  ];

  // 系统动作：不调用 HA，设备本地执行（翻页/回首页/音量）。
  const ESP_SYS_ACTION_LABELS = [
    ['next_page', '下一页'],
    ['prev_page', '上一页'],
    ['home_page', '回首页'],
    ['vol_up', '音量 +'],
    ['vol_down', '音量 -'],
    ['mute', '静音（再按恢复）'],
  ];
  const ESP_SYS_VALUES = new Set(ESP_SYS_ACTION_LABELS.map(([value]) => value));

  function editHaConfig() {
    const wrap = document.createElement('div');
    wrap.style.display = 'grid';
    wrap.style.gap = '12px';

    const baseLabel = document.createElement('label');
    baseLabel.textContent = 'Home Assistant 地址';
    const baseInput = document.createElement('input');
    baseInput.placeholder = 'http://192.168.1.10:8123';
    baseInput.maxLength = 200;
    baseLabel.appendChild(baseInput);

    const tokenLabel = document.createElement('label');
    tokenLabel.textContent = '长期访问令牌';
    const tokenInput = document.createElement('input');
    tokenInput.type = 'password';
    tokenInput.placeholder = '已设置则留空表示不修改';
    tokenLabel.appendChild(tokenInput);

    const clearLabel = document.createElement('label');
    clearLabel.className = 'inline-check';
    const clearBox = document.createElement('input');
    clearBox.type = 'checkbox';
    clearLabel.appendChild(clearBox);
    clearLabel.appendChild(document.createTextNode('清除已保存的令牌'));

    const note = document.createElement('p');
    note.className = 'field-note';
    note.textContent = '令牌在 HA「用户资料 → 长期访问令牌」里创建。设备按键时由服务端代为调用 HA，令牌不会下发到 ESP。';

    wrap.append(baseLabel, tokenLabel, clearLabel, note);

    api('/api/admin/ha').then((data) => {
      if (!data) return;
      baseInput.value = data.baseUrl || '';
      // 令牌不回显：已保存时用 placeholder 提示，避免误以为被清空
      tokenInput.placeholder = data.hasToken ? '已保存，留空表示不修改' : '粘贴长期访问令牌';
      note.textContent = data.configured
        ? '当前已配置完整，可直接保存。令牌不会下发到 ESP。'
        : `尚未配置完整：地址${data.baseUrl ? '已填' : '为空'}、令牌${data.hasToken ? '已填' : '为空'}。设备按键会失败。`;
    }).catch(() => {});

    openDialog({
      title: 'HA 连接',
      content: wrap,
      onSave: () => api('/api/admin/ha', {
        method: 'PUT',
        body: JSON.stringify({
          baseUrl: baseInput.value.trim(),
          token: tokenInput.value.trim(),
          clearToken: clearBox.checked,
        }),
      }),
    });
  }

  document.getElementById('ha-config-btn').addEventListener('click', editHaConfig);

  // ------------------------------------------------------------ ESP 固件升级（OTA）

  /**
   * 上传编译产物 .bin 并发布版本号。
   *
   * 设备每次心跳会比对这里发布的版本；不一致就在屏幕提示，用户在设备本地
   * 设置页点「立即升级」。上传接口是 multipart，不能复用 api()。
   */
  function editFirmware() {
    const wrap = document.createElement('div');
    wrap.style.display = 'grid';
    wrap.style.gap = '12px';

    const targetLabel = document.createElement('label');
    targetLabel.textContent = '芯片型号（两条独立的 OTA 轨）';
    const targetSelect = document.createElement('select');
    targetSelect.innerHTML = '<option value="esp32s3">ESP32-S3</option><option value="esp32c6">ESP32-C6</option>';
    targetLabel.appendChild(targetSelect);

    const status = document.createElement('div');
    status.className = 'field-note';
    status.textContent = '读取当前发布版本…';

    const fileLabel = document.createElement('label');
    fileLabel.textContent = '固件文件（.bin，应用分区镜像）';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.bin';
    fileLabel.appendChild(fileInput);

    const versionLabel = document.createElement('label');
    versionLabel.textContent = '版本号（需与固件内 APP_VER 一致才不会再提示）';
    const versionInput = document.createElement('input');
    versionInput.placeholder = 'oled-5.0';
    versionInput.maxLength = 32;
    versionLabel.appendChild(versionInput);

    const notesLabel = document.createElement('label');
    notesLabel.textContent = '更新说明（可选，显示在设备设置页）';
    const notesInput = document.createElement('input');
    notesInput.maxLength = 200;
    notesInput.placeholder = '例如：修复按键无响应';
    notesLabel.appendChild(notesInput);

    // oled-7.76：去掉发布灰度（家里/园里的屏没法逐台点「远程更新」）。
    // 改成服务端「同一芯片同时只放一台下载」，设备查到别人在升级就等下次心跳。
    const hint = document.createElement('div');
    hint.className = 'muted';
    hint.textContent = '发布后所有在线设备都会检测到；同一芯片同时只允许一台下载，其余等下次心跳自动补上。';
    hint.style.fontSize = '12px';
    hint.style.marginTop = '4px';

    const revoke = document.createElement('button');
    revoke.className = 'btn small danger';
    revoke.type = 'button';
    revoke.textContent = '撤回发布';
    revoke.addEventListener('click', async () => {
      const target = targetSelect.value;
      if (!confirm(`撤回 ${target} 的发布后该芯片设备不再提示更新，确定？`)) return;
      try {
        await api(`/api/admin/firmware?target=${encodeURIComponent(target)}`, { method: 'DELETE' });
        status.textContent = '当前没有已发布的固件';
        toast('已撤回', 'ok');
      } catch (error) {
        toast(error.message, 'error');
      }
    });

    wrap.append(targetLabel, status, fileLabel, versionLabel, notesLabel, hint, revoke);

    function refreshStatus() {
      const target = targetSelect.value;
      status.textContent = '读取当前发布版本…';
      api('/api/admin/firmware').then((data) => {
        const item = (data && data.targets && data.targets[target]) || null;
        if (!item || !item.published) {
          status.textContent = `${target}：当前没有已发布的固件。选择 .bin 并填写版本号后上传即可。`;
          versionInput.value = '';
          return;
        }
        status.textContent = `${target}：当前发布 v${item.version} · ${(item.size / 1024).toFixed(0)}KB · sha256 ${String(item.sha256 || '').slice(0, 12)}…${item.notes ? ` · ${item.notes}` : ''}`;
        versionInput.value = item.version || '';
      }).catch(() => { status.textContent = '读取发布状态失败'; });
    }
    targetSelect.addEventListener('change', refreshStatus);
    refreshStatus();

    openDialog({
      title: 'ESP 固件升级',
      content: wrap,
      saveLabel: '上传并发布',
      onSave: async () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) throw new Error('请选择 .bin 文件');
        const version = versionInput.value.trim();
        if (!version) throw new Error('请填写版本号');
        const form = new FormData();
        form.append('target', targetSelect.value);
        form.append('version', version);
        form.append('notes', notesInput.value.trim());
        form.append('file', file);
        const res = await fetch('/api/admin/firmware', {
          method: 'POST',
          credentials: 'same-origin',
          body: form,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || data.code !== 0) {
          throw new Error((data && data.msg) || `上传失败（HTTP ${res.status}）`);
        }
      },
    });
  }

  document.getElementById('firmware-btn').addEventListener('click', editFirmware);

  // ------------------------------------------------------------ 儿童模式（阶段 3）

  // 禁看时段条目格式（与服务端 normalizeParental / Flutter 端 QuietHour.tryParse 同口径）。
