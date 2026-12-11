'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMusicService, normalizeMusicCommand, identifyMusic } = require('../server/music');

test('ID3v2 UTF16中文标题歌手专辑优先于文件名', async () => {
    const frame = (id, text) => {
        const body = Buffer.concat([Buffer.from([1, 255, 254]), Buffer.from(text, 'utf16le')]);
        const header = Buffer.alloc(10); header.write(id); header.writeUInt32BE(body.length, 4);
        return Buffer.concat([header, body]);
    };
    const body = Buffer.concat([frame('TIT2', '晴天'), frame('TPE1', '周杰伦'), frame('TALB', '叶惠美')]);
    const header = Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 0, 0]);
    let size = body.length; for (let i = 9; i >= 6; i--) { header[i] = size & 127; size >>>= 7; }
    const result = await identifyMusic(Buffer.concat([header, body]), '错误歌手 - 错误歌名.mp3');
    assert.equal(result.name, '晴天'); assert.equal(result.artist, '周杰伦'); assert.equal(result.album, '叶惠美');
    assert.equal(result.metadataSources.name, 'tag');
});
test('重复上传命中原文件哈希且不会覆盖手动编辑', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../server/music.js'), 'utf8');
    const start = source.indexOf('                const sourceHash =');
    const end = source.indexOf('                const filename =', start);
    const buffer = Buffer.from('same original file');
    const crypto = require('node:crypto');
    const edited = { id: 'existing', name: '手动修正', artist: '人工歌手', album: '人工专辑', sourceHash: crypto.createHash('sha256').update(buffer).digest('hex') };
    let response;
    const sandbox = { crypto, req: { file: { buffer } }, res: {}, read: () => ({ tracks: [edited] }), jsonOk: (_res, data) => { response = data; } };
    vm.createContext(sandbox);
    vm.runInContext('(function(){' + source.slice(start, end) + '})()', sandbox);
    assert.equal(response.duplicate, true); assert.equal(response.name, '手动修正'); assert.equal(response.album, '人工专辑');
});
test('批量选择只影响筛选结果，隐藏项已选状态保留', () => {
    const source = fs.readFileSync(path.join(__dirname, '../web/admin_js/16-music.js'), 'utf8');
    const snippet = source.slice(source.indexOf('function bindMusicBulkPicker('), source.indexOf('async function editMusicPlaylist('));
    const element = () => ({ value: '', children: [], style: {}, appendChild(e) { this.children.push(e); }, addEventListener() {} });
    const rows = ['晴天 周杰伦', '海阔天空 Beyond'].map(textContent => { const input = element(); input.checked = false; return { textContent, style: {}, querySelector: () => input }; });
    let toolbar, dirty = 0;
    const sandbox = { document: { createElement: element } }; vm.createContext(sandbox); vm.runInContext(snippet, sandbox);
    sandbox.bindMusicBulkPicker({ prepend(el) { toolbar = el; } }, rows, () => dirty++);
    toolbar.children[1].onclick(); assert.equal(rows.every(r => r.querySelector().checked), true);
    toolbar.children[0].value = '周杰伦'; toolbar.children[0].oninput();
    toolbar.children[2].onclick();
    assert.equal(rows[0].querySelector().checked, false); assert.equal(rows[1].querySelector().checked, true);
    assert.equal(rows[1].hidden, true); assert.equal(dirty, 2);
});
test('缺失标签使用文件名且不虚构专辑', async () => {
    const result = await identifyMusic(Buffer.from('invalid audio'), '歌手 - 歌曲.mp3');
    assert.equal(result.name, '歌曲'); assert.equal(result.artist, '歌手'); assert.equal(result.album, '');
    assert.equal(result.metadataSources.name, 'filename');
});
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const a = 'a'.repeat(24), b = 'b'.repeat(24), p = 'c'.repeat(24);
function setup() {
    const d = { tracks: [{ id: a, name: 'A' }, { id: b, name: 'B' }], playlists: [{ id: p, name: 'List', tracks: [a] }], grants: { esp1: { tracks: [], playlists: [p] } } };
    const s = createMusicService({ read: () => d, write: () => {}, machineOf: id => ['esp1', 'esp2'].includes(id) ? { role: 'master' } : null });
    return { s, d, cmd: { op: 'play', source: 'playlist', id: p, repeat: 'none' } };
}
test('音乐按钮服务端归一及前端手势保存保留完整参数', () => {
    const server = fs.readFileSync(path.join(__dirname, '../server/admin.js'), 'utf8');
    const start = server.indexOf('function normalizeEspActionPart(');
    const end = server.indexOf('\nfunction ', start + 1);
    const context = { require: name => { assert.equal(name, './music'); return { normalizeMusicCommand }; } };
    vm.createContext(context);
    vm.runInContext(server.slice(start, end), context);
    const param = JSON.stringify({ op: 'play', source: 'playlist', id: p, order: 'shuffle', repeat: 'all' });
    const normalized = context.normalizeEspActionPart({ kind: 'music', param });
    assert.equal(normalized.param, param);
    assert.equal(context.normalizeEspActionPart({ kind: 'music', param: JSON.stringify({ op: 'next', id: p }) }), null);
    const web = fs.readFileSync(path.join(__dirname, '../web/admin_js/11-esp.js'), 'utf8');
    const payload = web.slice(web.indexOf('  function espGesturePayload('));
    vm.runInContext(payload.slice(0, payload.indexOf('\n  }') + 4), context);
    assert.equal(context.espGesturePayload({ ...normalized, on: true }).param, param);
});
test('数量限制先抽样且执行沿用预览队列，变更授权拒绝执行', () => {
    const { s, d, cmd } = setup(); d.playlists[0].tracks.push(b);
    const input = { ...cmd, order: 'shuffle', limit: 1 };
    const preview = s.preview('esp1', input);
    assert.equal(preview.candidateCount, 2); assert.equal(preview.playCount, 1); assert.equal(preview.songs.length, 1);
    assert.equal(s.execute('esp1', input, 'voice', preview).count, 1);
    assert.equal(s.current('esp1').trackId, preview.tracks[0]);
    s.done('esp1', s.current('esp1').job, true); assert.equal(s.current('esp1').stopped, true);
    assert.equal(s.preview('esp1', { ...cmd, limit: 3 }).playCount, 2);
    for (const limit of [0, -1, 1.5, '3', 1001]) assert.throws(() => s.plan('esp1', { ...cmd, limit }), /数量/);
    assert.throws(() => s.plan('esp1', { ...cmd, limit: 3, repeat: 'all' }), /循环/);
    d.grants.esp1.playlists = []; assert.throws(() => s.execute('esp1', input, 'voice', preview), /授权/);
});
test('动态列表授权只属于具体主机', () => {
    const { s, d, cmd } = setup();
    assert.equal(s.catalog('esp1').tracks.length, 1);
    d.playlists[0].tracks.push(b);
    assert.equal(s.catalog('esp1').tracks.length, 2);
    assert.throws(() => s.execute('esp2', cmd), /未授权/);
    assert.throws(() => s.execute('esp1', { ...cmd, deviceId: 'esp2' }), /额外参数/);
});
test('按钮绑定不隐式授权语音，删除列表后不能续播', () => {
    const { s, d, cmd } = setup();
    s.execute('esp2', cmd, 'button');
    assert.equal(s.catalog('esp2').tracks.length, 0);
    assert.equal(s.current('esp2').trackId, a);
    d.playlists = [];
    assert.equal(s.current('esp2').stopped, true);
});
test('播放队列快照，重复完成回执幂等，播完停止', () => {
    const { s, d, cmd } = setup();
    s.execute('esp1', cmd); const job = s.current('esp1').job;
    d.playlists[0].tracks.push(b);
    assert.equal(s.done('esp1', job, true), true);
    assert.equal(s.current('esp1').stopped, true);
    assert.equal(s.done('esp1', job, true), false);
});
test('撤权后不再下发，失败不无限循环，替换队列使旧回执无效', () => {
    const { s, d, cmd } = setup();
    s.execute('esp1', { ...cmd, repeat: 'one' }); const old = s.current('esp1').job;
    s.execute('esp1', cmd); assert.equal(s.done('esp1', old, true), false);
    d.grants.esp1.playlists = []; assert.equal(s.current('esp1').stopped, true);
    s.execute('esp1', { ...cmd, repeat: 'all' }, 'button');
    s.done('esp1', s.current('esp1').job, false); assert.equal(s.current('esp1').stopped, true);
});
test('语音下一首不能借按钮队列播放未授权列表', () => {
    const { s, d, cmd } = setup();
    d.grants.esp2 = { tracks: [b], playlists: [] };
    s.execute('esp2', cmd, 'button');
    assert.throws(() => s.execute('esp2', { op: 'next' }), /未授权语音控制/);
    s.execute('esp2', { op: 'stop' });
    assert.equal(s.current('esp2').stopped, true);
});
test('随机队列不丢歌不重复，非循环播完停止', () => {
    const { s, d, cmd } = setup(); d.playlists[0].tracks.push(b);
    s.execute('esp1', { ...cmd, order: 'shuffle' });
    const heard = [];
    for (let i = 0; i < 2; i++) {
        const now = s.current('esp1'); heard.push(now.trackId); s.done('esp1', now.job, true);
    }
    assert.deepEqual(heard.sort(), [a, b]);
    assert.equal(s.current('esp1').stopped, true);
});
test('单曲循环、列表循环与上一首下一首', () => {
    const { s, d, cmd } = setup(); d.playlists[0].tracks.push(b);
    s.execute('esp1', { ...cmd, repeat: 'all' });
    s.execute('esp1', { op: 'previous' }); assert.equal(s.current('esp1').trackId, b);
    s.execute('esp1', { op: 'next' }); assert.equal(s.current('esp1').trackId, a);
    s.execute('esp1', { ...cmd, repeat: 'one' });
    s.done('esp1', s.current('esp1').job, true); assert.equal(s.current('esp1').trackId, a);
});
