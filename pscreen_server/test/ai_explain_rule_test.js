'use strict';
// 讲解类放开「简短」限制的规则回归测试。No TTS/network calls.
// Run: node pscreen_server/test/ai_explain_rule_test.js
const fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict');
const src = fs.readFileSync(path.join(__dirname, '../server/ai_reply.js'), 'utf8');
const m = require('../server/ai_reply.js');

(async () => {
    const rule = m.EXPLAIN_LENGTH_RULE;

    // 1. 规则存在且导出，内容非空。
    assert.equal(typeof rule, 'string');
    assert(rule.length > 100, '规则内容不应为空');

    // 2. 覆盖讲解类触发词：赏析/解析/讲意思/分析/解释。
    for (const kw of ['赏析', '解析', '讲讲意思', '分析一下', '讲解']) {
        assert(rule.includes(kw), '规则应覆盖讲解触发词: ' + kw);
    }

    // 3. 明确放开「简短」限制（这是修复的核心）。
    assert(/不受.{0,4}简短/.test(rule), '规则必须显式声明不受简短限制');
    assert(rule.includes('可以写长一些'), '规则必须允许展开回答');

    // 4. 原文照搬/全文默写不在放开范围，仍要走版权/安全婉拒。
    assert(/照搬|默写/.test(rule), '规则必须把原文照搬排除在放开之外');
    assert(/版权/.test(rule), '规则必须保留版权兜底说明');

    // 5. 仍守住格式：不用列表编号/特殊符号（与 systemPrompt 一致）。
    assert(/不要用列表编号/.test(rule), '规则不得破坏无列表格式约束');

    // 6. 位置铁律：拼在 formatRule 之后、webBlock 之前。
    //    - 在「简短」措辞之后，才能盖过 cmdMode 的「say 要简短」；
    //    - 在 webBlock 之前，联网资料仍留最末（位置效应）。
    const joinLine = src.split('\n').find(l => l.includes('EXPLAIN_LENGTH_RULE + webBlock'));
    assert(joinLine, 'systemContent 必须拼接 EXPLAIN_LENGTH_RULE');
    assert(/formatRule \+ EXPLAIN_LENGTH_RULE/.test(joinLine), '规则必须紧跟 formatRule 之后');

    // 7. 固定注入：不进家长维护的 cfg.systemPrompt / CFG_KEYS。
    assert(!Object.prototype.hasOwnProperty.call(m.DEFAULT_CONFIG(), 'explainRule')
        && !src.includes('explainRule:'), '规则不应成为家长可覆盖的配置项');
    assert(m.DEFAULT_CONFIG().systemPrompt.includes('简短'), '家长 systemPrompt 保持原样，本次不改它');

    // 8. 与现有拒答剥离规则共存，不重复定义。
    assert.equal(typeof m.stripRefusalEcho, 'function', 'stripRefusalEcho 仍正常导出');
    assert(src.includes('SOURCE_PRIORITY_RULE') && src.includes('FRESHNESS_RULE'), '既有固定注入规则未被移除');

    console.log('ai_explain_rule_test: 8 checks PASS');
})().catch(e => { console.error(e); process.exit(1); });
