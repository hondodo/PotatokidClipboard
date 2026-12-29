'use strict';
// 电台字幕页标题行：整行模板 + 服务时区时间格式化 + 设备覆盖。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    DEFAULT_RADIO_TITLE_TPL,
    MAX_RADIO_TITLE_BYTES,
    normalizeRadioTitleTemplate,
    formatEspTime,
    espTimeDate,
    renderRadioTitle,
} = require('../server/esp_radio_title');

// 2026-12-29 14:30:05 UTC（东八区即 22:30:05，用来同时验证服务时区口径）
const UTC = Date.UTC(2026, 11, 29, 14, 30, 5);

test('全局兜底模板：{station} {time:HH:mm}，不含「直播中」', () => {
    assert.equal(DEFAULT_RADIO_TITLE_TPL, '{station} {time:HH:mm}');
    const out = renderRadioTitle('', { station: '交通广播', date: espTimeDate(480, UTC) });
    assert.equal(out, '交通广播 22:30');
    assert(!out.includes('直播中'));
});

test('标准时间格式符：yyyy/MM/dd/HH/hh/mm/ss/A/a', () => {
    const d = espTimeDate(480, UTC);   // 22:30:05，下午
    assert.equal(formatEspTime(d, 'yyyy年MM月dd日 HH:mm'), '2026年12月29日 22:30');
    assert.equal(formatEspTime(d, 'yyyy-MM-dd hh:mm:ss'), '2026-12-29 10:30:05');
    assert.equal(formatEspTime(d, 'A hh:mm a'), '下午 10:30 PM');
    assert.equal(formatEspTime(d, 'HH:mm'), '22:30');
    // 未识别字符原样输出
    assert.equal(formatEspTime(d, 'HH时mm分'), '22时30分');
});

test('12/24 小时边界：00:00 上午 12、12:00 下午 12、23:59 下午 11', () => {
    const cases = [
        [Date.UTC(2026, 11, 29, 0, 0, 0), '上午 12:00 AM', '00:00'],
        [Date.UTC(2026, 11, 29, 12, 0, 0), '下午 12:00 PM', '12:00'],
        [Date.UTC(2026, 11, 29, 23, 59, 0), '下午 11:59 PM', '23:59'],
        [Date.UTC(2026, 11, 29, 11, 59, 0), '上午 11:59 AM', '11:59'],
    ];
    for (const [ms, h12, h24] of cases) {
        const d = espTimeDate(0, ms);
        assert.equal(formatEspTime(d, 'A hh:mm a'), h12);
        assert.equal(formatEspTime(d, 'HH:mm'), h24);
    }
});

test('时间按服务时区算（espTimezone 分钟偏移，缺省东八区）', () => {
    const base = Date.UTC(2026, 11, 29, 14, 30, 0);
    assert.equal(renderRadioTitle('{station} {time:HH:mm}', {
        station: '新闻', date: espTimeDate(480, base),
    }), '新闻 22:30');
    assert.equal(renderRadioTitle('{station} {time:HH:mm}', {
        station: '新闻', date: espTimeDate(0, base),
    }), '新闻 14:30');
    // 未显式传 date 时按 tzMin 现场取时；tzMin 缺省按东八区
    assert.equal(formatEspTime(espTimeDate(undefined, base), 'HH:mm'), '22:30');
    assert.equal(formatEspTime(espTimeDate(0, base), 'HH:mm'), '14:30');
});

test('整行模板：普通文字直写，无需 liveTag 标签', () => {
    const d = espTimeDate(480, UTC);
    assert.equal(
        renderRadioTitle('{station} {time:yyyy年MM月dd日 A hh:mm} 直播中', { station: '音乐台', date: d }),
        '音乐台 2026年12月29日 下午 10:30 直播中',
    );
    assert.equal(
        renderRadioTitle('正在收听：{station}（{time:hh:mm a}）', { station: '音乐台', date: d }),
        '正在收听：音乐台（10:30 PM）',
    );
    // {time} 不带格式时按 HH:mm 处理
    assert.equal(renderRadioTitle('{station} {time}', { station: '音乐台', date: d }), '音乐台 22:30');
});

test('模板归一化与渲染安全：去协议分隔符、限长、UTF-8 不切半个汉字', () => {
    assert.equal(normalizeRadioTitleTemplate('  {station}|{time:HH:mm}\r\n '), '{station} {time:HH:mm}');
    assert.equal(normalizeRadioTitleTemplate(null), '');
    assert.equal(normalizeRadioTitleTemplate('x'.repeat(500)).length, 120);
    // 中间的空格是排版手段：按后台输入原样保留，只去首尾
    assert.equal(normalizeRadioTitleTemplate('{station}    {time:HH:mm}'), '{station}    {time:HH:mm}');
    assert.equal(
        renderRadioTitle('{station}    {time:HH:mm}', { station: '交通广播', date: espTimeDate(480, UTC) }),
        '交通广播    22:30',
    );
    const long = renderRadioTitle('{station} {time:HH:mm}', {
        station: '这是一个非常非常非常长的电台名称用来验证标题行按字节安全截断不出现乱码字符哦',
        date: espTimeDate(480, UTC),
    });
    assert(Buffer.byteLength(long, 'utf8') <= MAX_RADIO_TITLE_BYTES);
    assert(!/[|\r\n]/.test(long));
    assert.equal(renderRadioTitle('{station} {time:HH:mm}', { station: '', date: espTimeDate(480, UTC) }), '电台 22:30');
});

test('服务端接线：设备级字段进白名单，music/pending 按 head=1 搭车下发', () => {
    const root = path.join(__dirname, '..');
    const admin = fs.readFileSync(path.join(root, 'server', 'admin.js'), 'utf8');
    const music = fs.readFileSync(path.join(root, 'server', 'music.js'), 'utf8');
    assert(/espRadioTitleTpl: espRadioTitle\.normalizeRadioTitleTemplate\(machine\.espRadioTitleTpl\)/.test(admin),
        '设备级模板字段必须进 normalizeMachine 白名单，否则心跳写回时丢失');
    assert(/radioTitleHead: \(id, stationName\)/.test(admin), 'admin.js 向 music 注入标题渲染回调');
    assert(/radioTitleTpl: espRadioTitle\.normalizeRadioTitleTemplate\(machine\.espRadioTitleTpl\)/.test(admin),
        'GET /api/admin/machines/:id/pages 返回设备模板');
    assert(/machines\[id\]\.espRadioTitleTpl = espRadioTitle\.normalizeRadioTitleTemplate\(body\.radioTitleTpl\)/.test(admin),
        'PUT /api/admin/machines/:id/pages 保存设备模板');
    assert(/req\.query\.head === '1'/.test(music), '只有带 head=1 的新固件才追加标题行');
    assert(/'head\|' \+ head/.test(music), '协议行格式 head|<渲染后的标题>');
    assert(/Buffer\.byteLength\(body\) \+ 1 \+ Buffer\.byteLength\(line\) <= 500/.test(music), '标题行同样受 500 字节上限保护');
    const html = fs.readFileSync(path.join(root, 'web', 'admin.html'), 'utf8');
    assert(/11-esp\.js\?v=20261229radiotitlespace/.test(html), 'admin.html 必须升 11-esp.js 缓存版本');
});

test('后台按设备配置与预览：同构格式表、三段式弹窗、随页面配置一起保存', () => {
    const js = fs.readFileSync(path.join(__dirname, '..', 'web', 'admin_js', '11-esp.js'), 'utf8');
    assert(/id="esp-radio-title-tpl"/.test(js), '后台有标题行模板输入框');
    assert(/id="esp-radio-title-pick"/.test(js), '后台有插入占位符按钮');
    assert(/id="esp-radio-title-preview"/.test(js), '后台有实时预览');
    assert(/dialog-head[\s\S]{0,200}dialog-body[\s\S]{0,600}dialog-foot/.test(js), '弹窗必须三段式');
    assert(/\$\('dialog-root'\)/.test(js), '浮层挂 dialog-root（body 下 fixed 层）');
    assert(/ESP_RADIO_TITLE_DEFAULT = '\{station\} \{time:HH:mm\}'/.test(js), '前台兜底与服务端一致');
    assert(/A: h24 < 12 \? '上午' : '下午'/.test(js) && /a: h24 < 12 \? 'AM' : 'PM'/.test(js), 'A/a 语义与服务端同构');
    assert(/radioTitleTpl: String\(espDevDraft\.radioTitleTpl \|\| ''\)/.test(js), 'PUT 随页面配置提交设备级模板');
    assert(/espTimezone: cfg\.espTimezone/.test(js), '预览取设备服务时区');
    assert(/white-space:pre-wrap/.test(js), '预览保留连续空格，所见即真机');
});
