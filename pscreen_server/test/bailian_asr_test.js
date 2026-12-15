'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '../server/ai_reply.js'), 'utf8');
const code = source.slice(source.indexOf('    async function stt(wav, cfg) {'), source.indexOf('    async function llm(messages, cfg) {'));
(async () => {
    let response = { status: 200, body: Buffer.from(JSON.stringify({ output: { text: '开灯' } })) };
    let sent;
    const box = { Buffer, URL, STT_TIMEOUT_MS: 30000, parsePcm16Wav: () => ({ rate: 16000 }),
        bailianTtsUrl: () => 'https://test.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
        httpsPost: async (url, headers, body) => { sent = { url, headers, body: JSON.parse(body) }; return response; },
        sttAzure: () => { throw Error('unexpected fallback'); } };
    vm.createContext(box); vm.runInContext(code, box);
    const cfg = { sttEngine: 'bailian', bailianKey: 'test-key' };
    const result = await box.stt(Buffer.from('wav'), cfg);
    assert.equal(result.text, '开灯'); assert.equal(result.engine, 'bailian-asr'); assert.equal(result.lang, '');
    assert.equal(sent.body.model, 'qwen-audio-3.1-asr-flash');
    assert.equal(sent.body.parameters.sample_rate, '16000');
    assert.equal(sent.body.parameters.keep_dialect, true);
    assert.equal(sent.body.input.messages[0].content[0].input_audio.data, 'data:audio/wav;base64,d2F2');
    assert.ok(sent.url.endsWith('/multimodal-generation/generation'));
    response = { status: 429, body: Buffer.from('{"code":"Throttling"}') };
    await assert.rejects(box.stt(Buffer.from('wav'), cfg), /429/);
    response = { status: 200, body: Buffer.from('{"output":{"text":""}}') };
    await assert.rejects(box.stt(Buffer.from('wav'), cfg), /未识别/);
    await assert.rejects(box.stt(Buffer.from('wav'), { sttEngine: 'bailian' }), /API Key/);
    console.log('bailian_asr_test: request, parsing, language fallback, empty, limits and missing key OK');
})().catch(e => { console.error(e); process.exitCode = 1; });
