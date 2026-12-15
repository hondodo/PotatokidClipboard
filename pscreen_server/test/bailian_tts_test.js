'use strict';
// 百炼 TTS 请求构造单测（纯函数，不联网）。node test/bailian_tts_test.js
const assert = require('assert');
const { DEFAULT_CONFIG, buildBailianTtsBody, bailianVoiceFor, bailianTtsUrl, speakVoiceFor } = require('../server/ai_reply');

const cfg = Object.assign(DEFAULT_CONFIG(), {
  bailianWorkspaceId: 'abc12345',
  bailianKey: 'sk-test',
});

// 普通话：不传 language_hints，mp3 + 24k，音色来自 bailianVoice
const mn = buildBailianTtsBody('你好，欢迎使用。', cfg, bailianVoiceFor('zh-CN', cfg), 'zh-CN');
assert.strictEqual(mn.model, 'qwen-audio-3.1-tts-flash');
assert.strictEqual(mn.input.voice, 'longanhuan_v3.1');
assert.strictEqual(mn.input.format, 'mp3');
assert.strictEqual(mn.input.sample_rate, 24000);
assert.ok(!('language_hints' in mn.input), '普通话不应带 language_hints');

// 粤语：带 zh-yue，音色仍可 longanhuan_v3.1（方言音色）
const yue = buildBailianTtsBody('你好呀，今日天气点样？', cfg, bailianVoiceFor('zh-HK', cfg), 'zh-HK');
assert.deepStrictEqual(yue.input.language_hints, ['zh-yue'], '粤语应带 zh-yue');

// 自定义方言代号生效
const cfg2 = Object.assign({}, cfg, { bailianYueHint: 'zh-sh' });
const sh = buildBailianTtsBody('依好', cfg2, bailianVoiceFor('zh-HK', cfg2), 'zh-HK');
assert.deepStrictEqual(sh.input.language_hints, ['zh-sh'], '自定义方言代号应生效');

// 域名拼接
assert.strictEqual(bailianTtsUrl(cfg),
  'https://abc12345.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer');
const cfg3 = Object.assign({}, cfg, { bailianRegion: 'ap-southeast-1' });
assert.ok(bailianTtsUrl(cfg3).includes('abc12345.ap-southeast-1.maas.aliyuncs.com'));

// 非法 WorkspaceId 拒绝
assert.throws(() => bailianTtsUrl(Object.assign({}, cfg, { bailianWorkspaceId: '' })), /WorkspaceId/);
assert.throws(() => bailianTtsUrl(Object.assign({}, cfg, { bailianWorkspaceId: 'bad id!@#' })), /格式/);

// 回归：speak()/提醒模块必须按引擎选音色。百炼引擎下若误传 Azure 音色名
// （zh-CN-YunyangNeural），百炼 cosyvoice 返回 400/411，提醒完全播不出来。
const bjCfg = Object.assign({}, cfg, { ttsEngine: 'bailian' });
assert.strictEqual(speakVoiceFor(bjCfg, 'zh-CN'), 'longanhuan_v3.1');
assert.strictEqual(speakVoiceFor(bjCfg, 'zh-HK'), 'longanhuan_v3.1');
assert.notStrictEqual(speakVoiceFor(bjCfg, 'zh-CN'), bjCfg.ttsVoice,
  '百炼引擎不得选用 Azure 音色名');
const azCfg = Object.assign({}, cfg, { ttsEngine: 'azure' });
assert.strictEqual(speakVoiceFor(azCfg, 'zh-CN'), azCfg.ttsVoice);
assert.strictEqual(speakVoiceFor(azCfg, 'zh-HK'), azCfg.ttsVoiceYue);

console.log('bailian_tts_test: 11 assertions OK');
