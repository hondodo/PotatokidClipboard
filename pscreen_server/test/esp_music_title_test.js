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

test('音乐标题与电台标题模板完全独立：占位符互不解释', () => {
    assert.equal(espMusicTitle.renderMusicTitle('{station} {time:HH:mm}', track), '{station} {time:HH:mm}');
    assert.equal(espRadioTitle.renderRadioTitle('{name} · {artist}', { station: '交通广播', date: espRadioTitle.espTimeDate(480, 0) }), '{name} · {artist}');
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
    const html = fs.readFileSync(path.join(root, 'web', 'admin.html'), 'utf8');
    assert.ok(/ESP_MUSIC_TITLE_DEFAULT = '\{name\}'/.test(js));
    assert.ok(/id="esp-music-title-tpl"/.test(js), '后台有音乐标题模板输入框');
    assert.ok(/id="esp-music-title-pick"/.test(js), '后台有音乐占位符按钮');
    assert.ok(/id="esp-music-title-preview"/.test(js), '后台有音乐标题预览');
    assert.ok(/musicTitleTpl: String\(espDevDraft\.musicTitleTpl \|\| ''\)/.test(js), 'PUT 随页面配置提交设备级模板');
    assert.ok(/data-device/.test(musicJs) && /&deviceId=/.test(musicJs), '歌词屏预览按所选设备渲染首行');
    assert.ok(/11-esp\.js\?v=20261230musictitle1/.test(html), '11-esp.js 缓存版本已升');
    assert.ok(/16-music\.js\?v=20261230lyrics3/.test(html), '16-music.js 缓存版本已升');
});
