'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const espMusicTitle = require('../server/esp_music_title');
const espRadioTitle = require('../server/esp_radio_title');

const track = { name: '一千零一个愿望', artist: '4 In Love', album: 'First Love' };

test('音乐标题模板归一化：清洗协议分隔符、截断长度、空串回落默认', () => {
    assert.equal(espMusicTitle.normalizeMusicTitleTemplate(' {name} · {artist}|直播\r\n '), '{name} · {artist} 直播');
    assert.equal(espMusicTitle.normalizeMusicTitleTemplate('x'.repeat(200)).length, 120);
    assert.equal(espMusicTitle.normalizeMusicTitleTemplate(null), '');
    assert.equal(espMusicTitle.renderMusicTitle('', track), '一千零一个愿望');
    assert.equal(espMusicTitle.DEFAULT_MUSIC_TITLE_TPL, '{name}');
});

test('音乐标题渲染：歌名/歌手/专辑占位符，空字段自动清理多余连接符', () => {
    assert.equal(espMusicTitle.renderMusicTitle('{name} · {artist}', track), '一千零一个愿望 · 4 In Love');
    assert.equal(espMusicTitle.renderMusicTitle('{name} - {artist} ({album})', track), '一千零一个愿望 - 4 In Love (First Love)');
    assert.equal(espMusicTitle.renderMusicTitle('{name} · {artist}', { name: '渴望', artist: '' }), '渴望');
    assert.equal(espMusicTitle.renderMusicTitle('{artist} · {name}', { name: '渴望', artist: '' }), '渴望');
    assert.equal(espMusicTitle.renderMusicTitle('{name}（{album}）', { name: '渴望', album: '' }), '渴望');
    assert.equal(espMusicTitle.renderMusicTitle('正在播放：{name}', { name: '渴望' }), '正在播放：渴望');
});

test('音乐标题与电台标题模板完全独立：歌曲/电台专属占位符互不解释', () => {
    const date = espRadioTitle.espTimeDate(480, 0); // 1970-01-01 08:00 +08
    assert.equal(espMusicTitle.renderMusicTitle('{station} · {name}', track, { date }), '{station} · 一千零一个愿望');
    assert.equal(espRadioTitle.renderRadioTitle('{name} · {artist} {time:HH:mm}', { station: '交通广播', date }), '{name} · {artist} 08:00');
});

test('音乐标题支持 {time:格式} 并按设备时区渲染', () => {
    // UTC 02:51 → 东八区 10:51 / 西五区前一天 21:51（date 须与电台同口径，先按 tzMin 偏移）
    const now = Date.UTC(2026, 11, 30, 2, 51, 0);
    const east = espRadioTitle.espTimeDate(480, now);
    const west = espRadioTitle.espTimeDate(-300, now);
    assert.equal(
        espMusicTitle.renderMusicTitle('{name} {time:yyyy年MM月dd日 A hh:mm}', track, { date: east }),
        '一千零一个愿望 2026年12月30日 上午 10:51',
    );
    assert.equal(espMusicTitle.renderMusicTitle('{name} {time:HH:mm}', track, { date: west }), '一千零一个愿望 21:51');
    assert.equal(espMusicTitle.renderMusicTitle('{name} {time}', track, { date: east }), '一千零一个愿望 10:51');
    // 歌曲名里若字面含 {time:...}，不被二次解释
    assert.equal(
        espMusicTitle.renderMusicTitle('{name} {time:HH:mm}', { name: '字面{time:HH:mm}' }, { date: east }),
        '字面{time:HH:mm} 10:51',
    );
});

test('音乐标题按 96B UTF-8 上限截断，不切半个多字节字符', () => {
    const out = espMusicTitle.renderMusicTitle('{name} {artist}', {
        name: '一'.repeat(60), artist: '二'.repeat(60),
    });
    assert.ok(Buffer.byteLength(out, 'utf8') <= 96);
    assert.equal(espMusicTitle.renderMusicTitle('{name}', { name: '一'.repeat(60) }), '一'.repeat(32));
});

test('服务端接线：设备级模板字段、装配与音乐 head 行渲染', () => {
    const dir = path.join(__dirname, '..', 'server');
    const admin = fs.readFileSync(path.join(dir, 'admin.js'), 'utf8');
    const music = fs.readFileSync(path.join(dir, 'music.js'), 'utf8');
    assert.ok(/espMusicTitleTpl: espMusicTitle\.normalizeMusicTitleTemplate\(machine\.espMusicTitleTpl\)/.test(admin));
    assert.ok(/musicTitleHead: \(id, track\) =>/.test(admin));
    assert.ok(/machines\[id\]\.espMusicTitleTpl = espMusicTitle\.normalizeMusicTitleTemplate\(body\.musicTitleTpl\)/.test(admin));
    assert.ok(/opts\.musicTitleHead\(query\.deviceId, track \|\| \{ name: s\.name \}\)/.test(music));
});

test('后台独立模板配置与按设备歌词屏预览', () => {
    const root = path.join(__dirname, '..');
    const js = fs.readFileSync(path.join(root, 'web', 'admin_js', '11-esp.js'), 'utf8');
    const musicJs = fs.readFileSync(path.join(root, 'web', 'admin_js', '16-music.js'), 'utf8');
    const admin = fs.readFileSync(path.join(root, 'server', 'admin.js'), 'utf8');
    const html = fs.readFileSync(path.join(root, 'web', 'admin.html'), 'utf8');
    assert.ok(/ESP_MUSIC_TITLE_DEFAULT = '\{name\}'/.test(js));
    assert.ok(/id="esp-music-title-tpl"/.test(js), '后台有音乐标题模板输入框');
    assert.ok(/id="esp-music-title-pick"/.test(js), '后台有音乐占位符按钮');
    assert.ok(/id="esp-music-title-preview"/.test(js), '后台有音乐标题预览');
    assert.ok(/musicTitleTpl: String\(espDevDraft\.musicTitleTpl \|\| ''\)/.test(js), 'PUT 随页面配置提交设备级模板');
    assert.ok(/ESP_MUSIC_TITLE_TOKENS[\s\S]{0,700}'\{time:yyyy年MM月dd日 A hh:mm\}'/.test(js), '音乐占位符弹窗含时间选项');
    assert.ok(/espRenderMusicTitle\(tpl, espDevDraft\.espTimezone\)/.test(js), '后台预览按设备时区渲染时间');
    assert.ok(/tzMin: machine\.espTimezone/.test(admin), '服务端装配传入设备时区');
    assert.ok(/data-device/.test(musicJs) && /&deviceId=/.test(musicJs), '歌词屏预览按所选设备渲染首行');
    assert.ok(/11-esp\.js\?v=20261230musictitle2/.test(html), '11-esp.js 缓存版本已升');
    assert.ok(/16-music\.js\?v=20261230lyrics5/.test(html), '16-music.js 缓存版本已升');
});
