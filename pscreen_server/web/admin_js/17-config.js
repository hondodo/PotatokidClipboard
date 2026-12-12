'use strict';

// 配置页：HA 连接 + 天气服务（心知 V3）+ 文件转发（yuntu）。
// 密钥字段铁律：value 恒空，打码值只放 placeholder；留空=不修改，绝不把打码串当真值提交。

let cfgSettings = null;

function cfgSetVal(id, value) {
  const el = $(id);
  if (el) el.value = value == null ? '' : String(value);
}
function cfgSetPlaceholder(id, text) {
  const el = $(id);
  if (el) el.placeholder = text || '';
}

async function loadSettings() {
  try {
    const data = await api('/api/admin/settings');
    cfgSettings = data || {};
    const w = cfgSettings.weather || {};
    const f = cfgSettings.forward || {};

    cfgSetPlaceholder('cfg-weather-key', w.hasKey ? (w.key + '（留空不修改）') : '未设置');
    cfgSetVal('cfg-weather-key', ''); // 密钥 value 恒空
    cfgSetVal('cfg-weather-host', w.host || '');
    cfgSetVal('cfg-weather-city', w.defaultCity || '');
    cfgSetVal('cfg-weather-geo1', w.ipGeoHost || '');
    cfgSetVal('cfg-weather-geo2', w.ipGeoHostB || '');
    const wStatus = $('cfg-weather-status');
    if (wStatus) {
      wStatus.textContent = w.hasKey
        ? (w.host ? `已配置 key，接口 ${w.host}，默认城市 ${w.defaultCity || '—'}` : '已配置 key')
        : '未配置 key：天气变量降级为空，屏显与智能应答不提供天气';
    }

    const enabled = $('cfg-fwd-enabled'); if (enabled) enabled.checked = f.enabled !== false;
    const audio = $('cfg-fwd-audio'); if (audio) audio.checked = f.espAudioEnabled !== false;
    cfgSetVal('cfg-fwd-base', f.baseUrl || '');
    cfgSetPlaceholder('cfg-fwd-token', f.hasServiceToken ? (f.serviceToken + '（留空不修改）') : '未设置');
    cfgSetVal('cfg-fwd-token', ''); // 令牌 value 恒空
    cfgSetVal('cfg-fwd-timeout', f.timeoutMs || 30000);
    cfgSetVal('cfg-fwd-retries', f.retries != null ? f.retries : 2);
    const fStatus = $('cfg-fwd-status');
    if (fStatus) {
      fStatus.textContent = `转发 ${f.enabled !== false ? '已启用' : '已停用'}` +
        ` · 录音镜像 ${f.espAudioEnabled !== false ? '开启' : '关闭'}` +
        ` · 令牌 ${f.hasServiceToken ? '已设置' : '未设置'}` +
        (f.originServer ? ` · 来源 ${f.originServer}` : '');
    }
    await loadHaConfig();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function loadHaConfig() {
  try {
    const data = await api('/api/admin/ha') || {};
    cfgSetVal('cfg-ha-base', data.baseUrl || '');
    // 令牌不回显：已保存时只改 placeholder，value 恒空，留空=不修改。
    cfgSetPlaceholder('cfg-ha-token', data.hasToken ? '已保存，留空表示不修改' : '未设置');
    cfgSetVal('cfg-ha-token', '');
    const status = $('cfg-ha-status');
    if (status) {
      status.textContent = data.configured
        ? `已配置完整：${data.baseUrl} · 令牌已保存（不下发到 ESP）`
        : `尚未配置完整：地址${data.baseUrl ? '已填' : '为空'}、令牌${data.hasToken ? '已填' : '为空'}。设备按键会失败。`;
    }
  } catch (error) {
    toast('读取 HA 连接失败：' + error.message, 'error');
  }
}

async function saveHaConfig() {
  const payload = {
    baseUrl: cfgVal('cfg-ha-base'),
    token: cfgVal('cfg-ha-token'), // 空=不修改
  };
  if (!payload.baseUrl) {
    toast('HA 服务地址不能为空', 'error');
    return;
  }
  try {
    await api('/api/admin/ha', { method: 'PUT', body: JSON.stringify(payload) });
    toast('HA 连接已保存', 'ok');
    await loadHaConfig();
  } catch (error) {
    toast(error.message, 'error');
  }
}

function clearHaToken() {
  // 第一道：原生二次确认。第二道：弹窗输入当前管理员密码，由服务端校验。
  const ok = window.confirm('确定要清除已保存的 HA 令牌吗？\n\n清除后 ESP 设备按键调用 HA 会失败，必须重新填入令牌。');
  if (!ok) return;

  const wrap = document.createElement('div');
  wrap.style.display = 'grid';
  wrap.style.gap = '14px';
  const warn = document.createElement('p');
  warn.className = 'hint';
  warn.textContent = '高危操作：服务地址会保留，令牌立即失效。请输入当前登录管理员的密码确认。';
  const label = document.createElement('label');
  label.textContent = '管理员密码';
  const input = document.createElement('input');
  input.type = 'password';
  input.autocomplete = 'current-password';
  input.placeholder = '请输入当前管理员密码';
  label.appendChild(input);
  wrap.append(warn, label);

  openDialog({
    title: '清除 HA 令牌',
    content: wrap,
    saveLabel: '确认清除',
    saveToast: 'HA 令牌已清除',
    onSave: async () => {
      const password = input.value.trim();
      if (!password) throw new Error('请输入管理员密码');
      await api('/api/admin/ha/clear-token', { method: 'POST', body: JSON.stringify({ password }) });
      input.value = '';
      await loadHaConfig();
    },
  });
  setTimeout(() => input.focus(), 0);
}

function cfgVal(id) {
  const el = $(id);
  return el ? el.value.trim() : '';
}
function cfgChecked(id) {
  const el = $(id);
  return el ? el.checked : false;
}

async function saveWeatherSettings() {
  const payload = {
    key: cfgVal('cfg-weather-key'), // 空=不修改
    host: cfgVal('cfg-weather-host'),
    defaultCity: cfgVal('cfg-weather-city'),
    ipGeoHost: cfgVal('cfg-weather-geo1'),
    ipGeoHostB: cfgVal('cfg-weather-geo2'),
  };
  // host / 城市 / 定位源若被清空，回落默认值，避免存进空串把链路弄断。
  if (!payload.host) payload.host = 'https://api.seniverse.com/v3';
  if (!payload.defaultCity) payload.defaultCity = '湛江';
  if (!payload.ipGeoHost) payload.ipGeoHost = 'https://ipwho.is/';
  if (!payload.ipGeoHostB) payload.ipGeoHostB = 'https://ipapi.co/json/';
  try {
    await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ weather: payload }) });
    toast('天气配置已保存，立即生效', 'ok');
    await loadSettings();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function testWeatherSettings() {
  const btn = $('cfg-weather-test');
  if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
  try {
    const data = await api('/api/admin/settings/weather/test', { method: 'POST', body: JSON.stringify({}) });
    toast(data && data.msg ? data.msg : '取数成功', 'ok');
  } catch (error) {
    toast('测试失败：' + error.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '测试取数'; }
  }
}

async function saveForwardSettings() {
  const payload = {
    enabled: cfgChecked('cfg-fwd-enabled'),
    espAudioEnabled: cfgChecked('cfg-fwd-audio'),
    baseUrl: cfgVal('cfg-fwd-base'),
    serviceToken: cfgVal('cfg-fwd-token'), // 空=不修改
    timeoutMs: Number(cfgVal('cfg-fwd-timeout')) || 30000,
    retries: Number(cfgVal('cfg-fwd-retries')) || 0,
  };
  if (!payload.baseUrl) {
    toast('服务地址不能为空', 'error');
    return;
  }
  try {
    await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ forward: payload }) });
    toast('转发配置已保存，立即生效', 'ok');
    await loadSettings();
  } catch (error) {
    toast(error.message, 'error');
  }
}

function bindConfigOnce() {
  if (window.__cfgBound) return;
  window.__cfgBound = true;
  const reload = $('cfg-reload-btn');
  if (reload) reload.addEventListener('click', () => loadSettings());
  const wSave = $('cfg-weather-save');
  if (wSave) wSave.addEventListener('click', saveWeatherSettings);
  const wTest = $('cfg-weather-test');
  if (wTest) wTest.addEventListener('click', testWeatherSettings);
  const fSave = $('cfg-fwd-save');
  if (fSave) fSave.addEventListener('click', saveForwardSettings);
  const haSave = $('cfg-ha-save');
  if (haSave) haSave.addEventListener('click', saveHaConfig);
  const haClear = $('cfg-ha-clear-token');
  if (haClear) haClear.addEventListener('click', clearHaToken);
}

// 脚本在 body 末尾加载，DOM 已就绪；直接绑定，同时保留 DOMContentLoaded 兜底。
if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', bindConfigOnce);
} else {
  bindConfigOnce();
}
