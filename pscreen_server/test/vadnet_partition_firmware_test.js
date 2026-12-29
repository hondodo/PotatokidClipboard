'use strict';
// 静态守卫 + 契约测试：oled-9.69 恢复 VADNet、删除本地 RMS VAD、S3 主机分区表不可再删 model。
// 运行：node test/vadnet_partition_firmware_test.js（在 pscreen_server 目录下）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const repo = path.join(__dirname, '..', '..');
const fwDir = path.join(repo, 'esp_devices', 'firmware', 'potatokid_esp');
const ino = fs.readFileSync(path.join(fwDir, 'potatokid_esp.ino'), 'utf8');
const partsCsv = fs.readFileSync(path.join(fwDir, 'partitions_s3.csv'), 'utf8');
const docs = fs.readFileSync(path.join(repo, 'docs', 'esp32s3-host-partitions.md'), 'utf8');
const adminSrc = fs.readFileSync(path.join(repo, 'pscreen_server', 'server', 'admin.js'), 'utf8');
const machinesUi = fs.readFileSync(path.join(repo, 'pscreen_server', 'web', 'admin_js', '02-machines.js'), 'utf8');
const { normalizeVad } = require('../server/admin.js');

/** 解析 partitions_s3.csv 的条目（跳过注释与空行）。 */
function parseParts(text) {
    return text.split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
        .map((line) => {
            const cols = line.split(',').map((s) => s.trim());
            const [name, type, subtype, offset, size] = cols;
            return { name, type, subtype, offset: Number(offset), size: Number(size) };
        });
}

test('S3 分区表：nvs 不动、4MB 双 app 槽、model 分区必须存在（0x810000/0x3E0000）', () => {
    const parts = parseParts(partsCsv);
    const byName = Object.fromEntries(parts.map((p) => [p.name, p]));
    assert.deepEqual(byName.nvs, { name: 'nvs', type: 'data', subtype: 'nvs', offset: 0x9000, size: 0x5000 });
    assert.deepEqual(byName.otadata, { name: 'otadata', type: 'data', subtype: 'ota', offset: 0xE000, size: 0x2000 });
    assert.deepEqual(byName.app0, { name: 'app0', type: 'app', subtype: 'ota_0', offset: 0x10000, size: 0x400000 });
    assert.deepEqual(byName.app1, { name: 'app1', type: 'app', subtype: 'ota_1', offset: 0x410000, size: 0x400000 });
    assert.deepEqual(byName.model, { name: 'model', type: 'data', subtype: 'spiffs', offset: 0x810000, size: 0x3E0000 });
    assert.deepEqual(byName.coredump, { name: 'coredump', type: 'data', subtype: 'coredump', offset: 0xBF0000, size: 0x10000 });
    assert.deepEqual(byName.storage, { name: 'storage', type: 'data', subtype: 'spiffs', offset: 0xC00000, size: 0x400000 });
    assert(byName.model.size >= 3340296, 'model 分区必须容得下 srmodels.bin（3340296B）');
    // 各段按偏移排序后不重叠、不越界 16MB
    const sorted = [...parts].sort((a, b) => a.offset - b.offset);
    let end = 0;
    for (const p of sorted) {
        assert(p.offset >= end, `${p.name} 与上一分区重叠`);
        end = p.offset + p.size;
    }
    assert(end <= 0x1000000, '分区表总长不得超过 16MB Flash');
});

test('S3 分区表头注释与契约文档：明确不得删 model、禁用 merged.bin、C6 不套用', () => {
    assert(/model\s+0x810000\s+0x3E0000/.test(partsCsv), 'CSV 头部用途注释必须列出 model 分区');
    assert(/严禁.*删.*model|不得.*删.*model|model.*不可删|不得.*删改分区/.test(partsCsv), '注释必须写明 model 分区不可删');
    assert(/merged\.bin/.test(partsCsv), '注释必须写明禁用 merged.bin 整片刷');
    for (const needle of ['0x810000', '0x3E0000', '0x400000', '3340296', 'PartitionScheme=custom',
        'PartitionScheme=no_fs', 'merged.bin', 'srmodels.bin', '不得自行删除', '0x1F0000']) {
        assert(docs.includes(needle), `docs/esp32s3-host-partitions.md 缺少关键内容：${needle}`);
    }
    // 文档里的 CSV 必须与 partitions_s3.csv 一致
    const docRows = parseParts(docs.slice(docs.indexOf('```csv') + 6, docs.indexOf('```', docs.indexOf('```csv') + 6)));
    const fileRows = parseParts(partsCsv);
    assert.deepEqual(docRows, fileRows, '文档内嵌 CSV 必须与 partitions_s3.csv 完全一致');
});

test('固件：只用 VADNet，本地 RMS VAD 已彻底删除（无常量/无噪声底/无 fallback 日志）', () => {
    const banned = [
        'AI_VAD_MIN_RMS', 'AI_VAD_HARD_MAX_RMS', 'AI_VAD_HOLD_RMS', 'AI_VAD_NOISE_MULT', 'AI_VAD_MAX_RMS',
        'AI_VAD_OPEN_HITS', 'AI_VAD_OPEN_WINDOW', 'AI_VAD_SILENCE_MS', 'AI_VAD_HP_HZ', 'AI_VAD_STAT_MS',
        'aiVadSpeech', 'aiVadHitAt', 'aiVadHitHead', 'aiVadHitCount', 'aiVadSpeechMs', 'aiVadSilentSince',
        'aiVadKeepPeak', 'aiVadStatAt', 'aiVadAccN', 'aiVadAccSq', 'aiVadNoise', 'aiVadHpY', 'aiVadHpX',
        'aiVadHpInit', 'aiVadHitMark', 'aiVadHitLive', 'srModelFail',
    ];
    for (const sym of banned) {
        assert(!new RegExp(`\\b${sym}\\b`).test(ino.replace(/\/\/[^\n]*/g, '')), `本地 RMS VAD 残留符号：${sym}`);
    }
    // 日志样式的旧 VAD 行为不再出现（注释里的历史说明不算，只看字符串字面量）
    assert(!/fallback rms/.test(ino), '不得残留 fallback rms 降级路径');
    assert(!/\\"\[vad\] stat/.test(ino) && !/\[vad\] stat wall=/.test(ino), '不得残留旧 RMS 的 [vad] stat 日志');
    assert(!/\\"\[vad\] auto-stop silence/.test(ino), '不得残留旧 RMS 自动收尾日志');
    assert(!/\\"\[vad\] no-speech/.test(ino), '不得残留旧 RMS 无语音日志');
});

test('固件：VADNet 唯一路径 + 显式报错三处（开机自检 / 心跳 vad / 触发时拒绝）', () => {
    // 唯一路径：aiVadFeed 在 srReady=false 时直接取消提问，不回落
    assert(/static bool aiVadFeed\(const int16_t \*pcm, size_t n\) \{\s*if \(!srReady\) \{ aiStopReason = 2; return true; \}\s*return srVadFeed\(pcm, n\);\s*\}/.test(ino),
        'aiVadFeed 必须只有 srVadFeed 一条路径，srReady=false 直接取消');
    // C6 空实现：HAVE_ESP_SR 由芯片宏决定，esp-sr 头文件只在非 C6 包含
    assert(/#if !defined\(CONFIG_IDF_TARGET_ESP32C6\)[\s\S]{0,200}#define HAVE_ESP_SR 1[\s\S]{0,200}esp_vadn_iface\.h[\s\S]{0,200}model_path\.h/.test(ino),
        'esp-sr 头文件必须用 CONFIG_IDF_TARGET_ESP32C6 守卫');
    assert(/#define HAVE_ESP_SR 0/.test(ino), 'C6 分支必须置 HAVE_ESP_SR 0');
    for (const sym of ['srVadProbe', 'srVadSelfCheck', 'srVadJson']) {
        assert(new RegExp(`static \\w+ ${sym}\\(`).test(ino), `${sym} 必须存在`);
    }
    // 三处显式报错
    assert(/srVadSelfCheck\(\);/.test(ino.slice(ino.indexOf('sceneAnnounce();'))), 'setup() 必须在 sceneAnnounce 后做开机自检');
    assert(/"\[vad\] sr FAIL err=%s \(model partition missing\?\)"/.test(ino), '自检失败必须打醒目日志');
    assert(/body \+= ",\\"vad\\":" \+ srVadJson\(\);/.test(ino), '心跳必须携带 vad 字段');
    assert(/if \(wantVad && !srReady\) \{[\s\S]{0,600}oledToast\("提问", "VADNet 不可用", "模型分区缺失", 3000\);/.test(ino),
        '采集启动时 VADNet 不可用必须中止并屏幕提示');
    assert(/if \(autoSilence && !srVadSelfCheck\(\)\) \{[\s\S]{0,400}oledToast\("提问", "VADNet 不可用", "模型分区缺失", 3000\);/.test(ino),
        'aiTalkToggle 自动静音模式前必须预检并提示');
    // 心跳 JSON 的 C6 分支
    assert(/static String srVadJson\(\) \{ return String\("\{\\"ok\\":0,\\"e\\":\\"n\/a\\"\}"\); \}/.test(ino), 'C6 的 srVadJson 必须返回 n/a');
    assert(/APP_VER\s*=\s*"oled-9\.(?:69|7\d)"/.test(ino), 'APP_VER 必须为 oled-9.69 及以上');
});

test('服务端：FW_APP_SLOT esp32s3=0x400000（4MB 槽）、c6=0x1F0000；心跳 vad 字段入白名单', () => {
    assert(/FW_APP_SLOT = \{ esp32s3: 0x400000, esp32c6: 0x1F0000 \}/.test(adminSrc), 'FW_APP_SLOT 必须与分区表一致');
    assert(/vad: normalizeVad\(machine\.vad\)/.test(adminSrc), 'normalizeMachine 必须保留 vad');
    assert(/'mem', 'vad',/.test(adminSrc), 'vad 必须列在 MACHINES_VOLATILE_KEYS（心跳字段不触发备份）');
    assert(/if \(body\.vad && typeof body\.vad === 'object'\) \{[\s\S]{0,200}normalizeVad\(body\.vad\)/.test(adminSrc),
        '心跳解析必须写入 machine.vad');
    assert(/module\.exports\s*=\s*\{[\s\S]*normalizeVad/.test(adminSrc), 'normalizeVad 必须导出供测试');
});

test('normalizeVad 归一：ok=1/0、字段截断、脏值返回 null', () => {
    assert.equal(normalizeVad(null), null);
    assert.equal(normalizeVad('x'), null);
    const ok = normalizeVad({ ok: 1, m: 'vadnet1_medium' });
    assert.equal(ok.ok, 1);
    assert.equal(ok.m, 'vadnet1_medium');
    const bad = normalizeVad({ ok: 0, e: 'no-model' });
    assert.equal(bad.ok, 0);
    assert.equal(bad.e, 'no-model');
    const long = normalizeVad({ ok: '1', m: 'x'.repeat(100), e: 'y'.repeat(100) });
    assert.equal(long.ok, 1);
    assert.equal(long.m.length, 32);
    assert.equal(long.e.length, 16);
    const c6 = normalizeVad({ ok: 0, e: 'n/a' });
    assert.equal(c6.e, 'n/a');
});

test('后台设备卡片：VADNet 不可用红标、C6 n/a 不报警、可用弱化显示', () => {
    assert(/function vadNote\(machine\)/.test(machinesUi), '02-machines.js 必须有 vadNote');
    assert(/vadNote\(machine\)/.test(machinesUi.slice(machinesUi.indexOf('function machineCells'))), 'machineCells 必须渲染 vadNote');
    assert(/err === 'n\/a'\) return ''/.test(machinesUi), 'C6 的 n/a 不得报警');
    assert(/VADNet 不可用（\$\{esc\(err\)\}）/.test(machinesUi), '不可用必须显示错误原因');
    assert(/esp-mode-warn esp-vad-warn/.test(machinesUi), '红标复用 esp-mode-warn 样式');
    const html = fs.readFileSync(path.join(repo, 'pscreen_server', 'web', 'admin.html'), 'utf8');
    assert(/02-machines\.js\?v=20261228vad/.test(html), 'admin.html 必须升 02-machines.js?v=');
    assert(/admin\.css\?v=20261229savebar/.test(html), 'admin.html 必须升 admin.css?v=');
});

test('编译脚本 build_s3_fw.sh：复制 partitions.csv、PartitionScheme=custom、校验 model、编完删除', () => {
    const sh = fs.readFileSync(path.join(repo, 'esp_devices', 'tools', 'build_s3_fw.sh'), 'utf8');
    assert(/cp "\$SRC_PARTS" "\$DST_PARTS"/.test(sh), '必须复制 partitions_s3.csv → partitions.csv');
    assert(/PartitionScheme=custom/.test(sh), 'FQBN 必须用 PartitionScheme=custom');
    assert(/trap cleanup EXIT/.test(sh), '必须用 trap 保证退出时删除临时 partitions.csv');
    assert(/model,data,spiffs,0x810000,3968K/.test(sh), '编译后必须校验 model 分区存在');
    assert(/grep -a -q "\$VER" "\$BIN"/.test(sh), '必须校验 bin 内含 APP_VER');
    assert(!/merged\.bin.*write_flash|write_flash[\s\S]*merged\.bin/.test(sh), '脚本不得推荐 merged.bin 线刷');
});
