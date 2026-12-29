'use strict';
// 文本大模型路由单测：DeepSeek / Qwen / 腾讯混元 Hy4.1 flash（TokenHub 按量）。
// 运行：node test/hy_provider_test.js（在 pscreen_server 目录下）；纯函数，不联网。
const assert = require('assert');
const { DEFAULT_CONFIG, llmProviderInfo } = require('../server/ai_reply');

const base = DEFAULT_CONFIG();
assert.strictEqual(base.hyUrl, 'https://tokenhub.tencentmaas.com/v1/chat/completions');
assert.strictEqual(base.hyModel, 'hy4-flash');
assert.strictEqual(base.hyReasoningEffort, 'no_think');
assert.strictEqual(base.hyKey, '');
assert.strictEqual(base.qwenModel, 'qwen-flash');

// 默认 DeepSeek 不被新配置覆盖
const ds = llmProviderInfo(Object.assign({}, base, { deepseekKey: 'sk-ds' }));
assert.strictEqual(ds.provider, 'deepseek');
assert.strictEqual(ds.name, 'DeepSeek');
assert.strictEqual(ds.key, 'sk-ds');
assert.strictEqual(ds.url, 'https://api.deepseek.com/chat/completions');
assert.strictEqual(ds.model, 'deepseek-chat');

// Qwen 仍复用百炼凭据与兼容模式地址，默认模型为 qwen-flash
const qwen = llmProviderInfo(Object.assign({}, base, {
  llmProvider: 'qwen', bailianKey: 'sk-bailian', bailianWorkspaceId: 'ws123',
}));
assert.strictEqual(qwen.provider, 'qwen');
assert.strictEqual(qwen.name, 'Qwen');
assert.strictEqual(qwen.key, 'sk-bailian');
assert.strictEqual(qwen.url, 'https://ws123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
assert.strictEqual(qwen.model, 'qwen-flash');

// 腾讯混元 Hy4.1 flash：TokenHub /v1 按量地址，独立于 DeepSeek/百炼凭据
const hy = llmProviderInfo(Object.assign({}, base, {
  llmProvider: 'hy', hyKey: 'sk-hy',
}));
assert.strictEqual(hy.provider, 'hy');
assert.strictEqual(hy.name, '腾讯混元');
assert.strictEqual(hy.key, 'sk-hy');
assert.strictEqual(hy.url, 'https://tokenhub.tencentmaas.com/v1/chat/completions');
assert.ok(!hy.url.includes('/plan/v3'), '应用后端不得使用订阅地址 /plan/v3');
assert.strictEqual(hy.model, 'hy4-flash');

// 自定义 URL / 模型生效（便于代理或换模型）
const hyCustom = llmProviderInfo(Object.assign({}, base, {
  llmProvider: 'hy', hyKey: 'sk-hy', hyUrl: 'https://proxy.example.com/v1/chat/completions', hyModel: 'hy4',
}));
assert.strictEqual(hyCustom.url, 'https://proxy.example.com/v1/chat/completions');
assert.strictEqual(hyCustom.model, 'hy4');

// 旧默认域名（多了 cloud）自动纠正，自定义代理不受影响
const hyLegacy = llmProviderInfo(Object.assign({}, base, {
  llmProvider: 'hy', hyKey: 'sk-hy', hyUrl: 'https://tokenhub.tencentcloudmaas.com/v1/chat/completions',
}));
assert.strictEqual(hyLegacy.url, 'https://tokenhub.tencentmaas.com/v1/chat/completions');

// 未知 provider 安全回退 DeepSeek，旧配置不受影响
const unknown = llmProviderInfo(Object.assign({}, base, { llmProvider: 'other', deepseekKey: 'sk-ds' }));
assert.strictEqual(unknown.provider, 'deepseek');
assert.strictEqual(unknown.key, 'sk-ds');

console.log('OK  文本模型路由（DeepSeek / Qwen / 腾讯混元 Hy4.1 flash）共 6 组断言');
