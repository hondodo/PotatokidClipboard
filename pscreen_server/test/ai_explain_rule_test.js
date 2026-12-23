'use strict';
// 讲解类放开「简短」限制的归属回归测试。No TTS/network calls.
// Run: node pscreen_server/test/ai_explain_rule_test.js
// 规则真源 = 家长后台 systemPrompt（线上 datas/admin/ai_reply/config.json），
// 由后台页面可见可改。本测试守住"代码里不再重复固定注入"这条边界。
const fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict');
const src = fs.readFileSync(path.join(__dirname, '../server/ai_reply.js'), 'utf8');
const m = require('../server/ai_reply.js');

(async () => {
    // 1. 代码里不得再出现讲解规则的固定注入常量——真源唯一在后台 systemPrompt。
    assert(!/EXPLAIN_LENGTH_RULE/.test(src), '代码不应再固定注入讲解规则（避免与后台 systemPrompt 双重注入）');
    assert(!/讲解类可以展开/.test(src), '规则文本不应硬编码在服务端源码中');

    // 2. systemContent 顺序：静态块在前、易变块在后、webBlock 仍最末。
    //    前缀缓存要求静态目录排在 envCtx（日期到分钟）之前，顺序倒退会按全价计费。
    assert(src.includes('formatRule + followupRule + freshness'), 'systemContent 静态块应连续排在易变块之前');
    assert(src.includes('envCtx.text + langRule + webBlock'), 'envCtx/langRule 应在静态块之后，webBlock 保持最末');

    // 3. 默认 systemPrompt（新部署兜底文本）不含该规则，保持家长可维护。
    assert(m.DEFAULT_CONFIG().systemPrompt.includes('简短'), '默认 systemPrompt 保持原样');
    assert(!/讲解类可以展开|赏析/.test(m.DEFAULT_CONFIG().systemPrompt), '讲解规则不应写进代码默认 systemPrompt');

    // 4. 家长配置项里没有独立的 explainRule 开关。
    assert(!src.includes('explainRule:'), '不应新增独立配置项，规则随 systemPrompt 由家长整体维护');

    // 5. 既有固定注入规则与其他导出未受影响。
    assert(typeof m.stripRefusalEcho === 'function', 'stripRefusalEcho 仍正常导出');
    assert(m.FRESHNESS_RULE && m.FRESHNESS_RULE.includes('资料与时效'), 'FRESHNESS_RULE 未被移除');

    console.log('ai_explain_rule_test: 5 checks PASS (规则真源=后台 systemPrompt)');
})().catch(e => { console.error(e); process.exit(1); });
