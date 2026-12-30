'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMusicService, normalizeMusicCommand, identifyMusic } = require('../server/music');

test('广播定时误嵌套模型信封必须拒绝且保留非法字段，不得变成立即播放', () => {
    const command = { op: 'play', source: 'radio', id: '645133115762414a11beafda' };
    assert.equal(normalizeMusicCommand(command).source, 'radio');
    assert.throws(() => normalizeMusicCommand({ intent: 'music', say: '播放', music: command }), e => {
        assert.deepEqual(e.invalidFields, ['$.intent', '$.say', '$.music']);
        return true;
    });
    assert.throws(() => normalizeMusicCommand({ ...command, afterMin: 5 }));
    assert.throws(() => normalizeMusicCommand({ ...command, schedule: { mode: 'new' } }));
});

test('字段违规报错带具体字段名，正常载荷报错不带字段', () => {
    assert.throws(() => normalizeMusicCommand({ op: 'play', source: 'radio', id: '645133115762414a11beafda', deviceId: 'esp2', durationMin: 2 }), e => {
        assert.match(e.message, /额外参数：deviceId、durationMin/);
        assert.deepEqual(e.invalidFields, ['$.deviceId', '$.durationMin']);
        return true;
    });
    assert.throws(() => normalizeMusicCommand({ op: 'next', excludeTracks: ['645133115762414a11beafda'] }), e => {
        assert.match(e.message, /只允许 op 字段，多写了：excludeTracks/);
        assert.deepEqual(e.invalidFields, ['$.excludeTracks']);
        return true;
    });
});

test('无危害多余键清洗丢弃，定时/别台设备/业务目标键必须重写而非静默忽略', () => {
    const { sanitizeMusicCommand, MUSIC_KEYS } = require('../server/music');
    const rid = '645133115762414a11beafda';
    // 白名单与 normalize 保持一致
    assert.deepEqual([...MUSIC_KEYS], ['op', 'source', 'id', 'order', 'repeat', 'limit', 'excludeTracks', 'excludePlaylists']);
    // 无害多余键：say/name/url/当前主机 deviceId/零值占位/整条信封 → 丢键后继续
    const ok = sanitizeMusicCommand({ op: 'play', source: 'radio', id: rid, say: '好', name: '珠江', url: 'http://x', deviceId: 'esp1', afterMin: 0, durationMin: 0, limit: null }, { deviceId: 'esp1' });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.command, { op: 'play', source: 'radio', id: rid });
    assert.deepEqual(ok.conflicts, []);
    assert.ok(ok.dropped.includes('say') && ok.dropped.includes('url') && ok.dropped.includes('deviceId'));
    assert.deepEqual(sanitizeMusicCommand({ intent: 'music', say: '播', music: { op: 'play', source: 'radio', id: rid } }, { deviceId: 'esp1' }).command, { op: 'play', source: 'radio', id: rid });
    // 定时/限时字段非零 → 冲突（不能丢掉后变成立即播放）
    for (const extra of [{ afterMin: 1 }, { durationMin: 2 }, { schedule: { mode: 'once', date: '2026-12-18', at: '07:00' } }, { time: '07:00' }]) {
        const r = sanitizeMusicCommand({ op: 'play', source: 'radio', id: rid, ...extra }, { deviceId: 'esp1' });
        assert.equal(r.ok, false, JSON.stringify(extra));
        assert.ok(r.conflicts.length > 0);
    }
    // 指向其他设备/嵌套目标对象 → 冲突
    for (const extra of [{ deviceId: 'esp2' }, { targetDeviceId: 'esp2' }, { target: { deviceId: 'esp2' } }, { target: { room: '客厅' } }, { speaker: { id: 'esp2' } }]) {
        const r = sanitizeMusicCommand({ op: 'play', source: 'radio', id: rid, ...extra }, { deviceId: 'esp1' });
        assert.equal(r.ok, false, JSON.stringify(extra));
        assert.ok(r.conflicts.length > 0);
    }
    // 非 play 控制指令多写了白名单字段也不能悄悄删掉（next 带 repeat 会改变语义）→ 冲突
    const next = sanitizeMusicCommand({ op: 'next', repeat: 'all', say: '好' }, { deviceId: 'esp1' });
    assert.equal(next.ok, false);
    assert.deepEqual(next.command, { op: 'next' });
    assert.deepEqual(next.conflicts, ['repeat']);
    assert.equal(sanitizeMusicCommand({ op: 'stop', say: '好' }, { deviceId: 'esp1' }).ok, true);
});

test('重写判定：转定时/删设备/追问可接受，丢定时或丢时长不可接受', () => {
    const ai = require('../server/ai_reply');
    const { MUSIC_KEYS } = require('../server/music');
    const rid = '645133115762414a11beafda';
    const r = ai.inspectPlayableCommand({ intent: 'music', say: '播放', music: { op: 'play', source: 'radio', id: rid, deviceId: 'esp1', durationMin: 2 } }, 'music', 'esp1');
    assert.deepEqual(r.conflicts, ['music.durationMin']);
    assert.deepEqual(r.dropped, ['music.deviceId']);
    const sched = { intent: 'playback_schedule', say: '好的', playbackSchedule: { op: 'create', task: { name: '播放', action: 'play', command: { op: 'play', source: 'radio', id: rid }, afterMin: 0, durationMin: 2 } } };
    assert.equal(ai.judgePlayableRewrite('music', r.conflicts, JSON.stringify(sched), 'esp1').outcome, 'fixed');
    // 仍用 music → 定时/限时要求丢了
    assert.equal(ai.judgePlayableRewrite('music', r.conflicts, JSON.stringify({ intent: 'music', say: '好', music: { op: 'play', source: 'radio', id: rid } }), 'esp1').outcome, 'semantic_drift');
    // 转定时但丢掉 durationMin
    const noDur = { intent: 'playback_schedule', say: '好', playbackSchedule: { op: 'create', task: { name: '播放', action: 'play', command: { op: 'play', source: 'radio', id: rid }, afterMin: 0 } } };
    assert.equal(ai.judgePlayableRewrite('music', r.conflicts, JSON.stringify(noDur), 'esp1').outcome, 'semantic_drift');
    // 改成无关动作 / 不可解析 / 重写后仍有冲突
    assert.equal(ai.judgePlayableRewrite('music', r.conflicts, JSON.stringify({ intent: 'action', say: 'x', calls: [] }), 'esp1').outcome, 'semantic_drift');
    assert.equal(ai.judgePlayableRewrite('music', r.conflicts, 'not json', 'esp1').outcome, 'unparseable');
    assert.equal(ai.judgePlayableRewrite('music', r.conflicts, JSON.stringify({ intent: 'music', say: 'x', music: { op: 'play', source: 'radio', id: rid, durationMin: 2 } }), 'esp1').outcome, 'still_conflict');
    // 明确追问：chat 带 say 可接受，带空 say 不接受
    assert.equal(ai.judgePlayableRewrite('music', r.conflicts, JSON.stringify({ intent: 'chat', say: '你是要现在放，还是两分钟后停？' }), 'esp1').intent, 'chat');
    assert.equal(ai.judgePlayableRewrite('music', r.conflicts, JSON.stringify({ intent: 'chat', say: '' }), 'esp1').outcome, 'semantic_drift');
    // 只指了别台设备：重写删掉 deviceId 的 music 可以接受
    const dev = ai.inspectPlayableCommand({ intent: 'music', say: 'x', music: { op: 'play', source: 'radio', id: rid, deviceId: 'esp2' } }, 'music', 'esp1');
    assert.deepEqual(dev.conflicts, ['music.deviceId']);
    assert.equal(ai.judgePlayableRewrite('music', dev.conflicts, JSON.stringify({ intent: 'music', say: '好', music: { op: 'play', source: 'radio', id: rid } }), 'esp1').outcome, 'fixed');
    // 信封外层的定时字段（写在 music 外面）同样算冲突
    assert.deepEqual(ai.inspectPlayableCommand({ intent: 'music', say: 'x', afterMin: 2, music: { op: 'play', source: 'radio', id: rid } }, 'music', 'esp1').conflicts, ['afterMin']);
    // 业务目标键（station/url）不能被悄悄丢弃后凭猜播放：归冲突，重写保留仍算冲突
    const st = ai.inspectPlayableCommand({ intent: 'music', say: 'x', music: { op: 'play', source: 'all', station: '珠江经济台' } }, 'music', 'esp1');
    assert.ok(st.conflicts.includes('music.station'));
    assert.equal(ai.judgePlayableRewrite('music', st.conflicts, JSON.stringify({ intent: 'music', say: '好', music: { op: 'play', source: 'radio', id: rid } }), 'esp1').outcome, 'fixed');
    assert.equal(ai.judgePlayableRewrite('music', st.conflicts, JSON.stringify({ intent: 'music', say: '好', music: { op: 'play', source: 'all', station: '珠江经济台' } }), 'esp1').outcome, 'still_conflict');
    // 定时任务 task.command 里的多余字段同样处理；同主机 task.deviceId 是无害键
    const t = ai.inspectPlayableCommand({ intent: 'playback_schedule', say: 'x', playbackSchedule: { op: 'create', task: { name: 'n', action: 'play', deviceId: 'esp1', command: { op: 'play', source: 'radio', id: rid, say: '好' }, afterMin: 0, durationMin: 1 } } }, 'playback_schedule', 'esp1');
    assert.deepEqual(t.conflicts, []);
    assert.ok(t.dropped.includes('playbackSchedule.task.command.say') && t.dropped.includes('playbackSchedule.task.deviceId'));
    const t2 = ai.inspectPlayableCommand({ intent: 'playback_schedule', say: 'x', playbackSchedule: { op: 'create', task: { name: 'n', action: 'play', command: { op: 'play', source: 'radio', id: rid, afterMin: 5 }, afterMin: 0, durationMin: 1 } } }, 'playback_schedule', 'esp1');
    assert.deepEqual(t2.conflicts, ['playbackSchedule.task.command.afterMin']);
    // 重写提示词必须带字段名、允许字段清单与定时出口
    const msgs = ai.buildPlayableRetryMessages('SYS', '放珠江经济台一分钟结束', '{"raw":1}', 'music', '不允许目标设备或额外参数：music.durationMin', ['music.durationMin']);
    const all = msgs[0].content + msgs[1].content;
    assert.ok(msgs[0].content.includes('music.durationMin'), '回喂具体字段名');
    assert.ok(all.includes(MUSIC_KEYS.join('、')), '列出允许字段');
    assert.ok(msgs[0].content.includes('"afterMin":0,"durationMin":1'), '给出立即限时的定时任务出口');
    assert.ok(msgs[1].content.includes('放珠江经济台一分钟结束'));
    // 兜底话术：没有队列时不再让用户「重新说明定时时间」；所有分支保留「未完成本次操作」
    assert.ok(!/定时时间/.test(ai.commandRejectedText('music.execute', Object.assign(new Error('本机没有音乐队列'), { code: 'NO_MUSIC_QUEUE' }))));
    assert.match(ai.commandRejectedText('music.execute', Object.assign(new Error('本机没有音乐队列'), { code: 'NO_MUSIC_QUEUE' })), /没有正在播放或暂停的音乐.*未完成本次操作/);
    assert.match(ai.commandRejectedText('music.execute', new Error('音乐指令不允许目标设备或额外参数：music.say')), /未完成本次操作/);
    assert.match(ai.commandRejectedText('playbackScheduler.voice', new Error('立即播放必须设置播放时长')), /定时任务的时间或参数不正确，未完成本次操作。请重新说明定时时间/);
    assert.match(ai.commandRejectedText('command.parse', new Error('模型返回不是唯一有效的指令JSON')), /未完成本次操作/);
});

test('模型诊断脱敏并保留嵌套结构与非法字段', () => {
    const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../server/ai_reply.js'), 'utf8');
    const diagnosticCode = source.slice(source.indexOf('    function commandDiagnostic('), source.indexOf('    async function resolveFollowup('));
    const sandbox = { crypto: require('node:crypto') }; require('node:vm').createContext(sandbox);
    require('node:vm').runInContext(diagnosticCode, sandbox);
    const diagnostic = sandbox.commandDiagnostic(JSON.stringify({ intent: 'playback_schedule', token: 'SECRET', say: 'SECRET', playbackSchedule: { task: { command: { music: { op: 'play', source: 'radio' }, apiKey: 'SECRET' } } } }), 'textTestPlan', { invalidFields: ['$.music'] });
    assert.ok(!JSON.stringify(diagnostic).includes('SECRET'));
    assert.equal(diagnostic.modelJson.playbackSchedule.task.command.music.source, 'radio');
    assert.equal(diagnostic.invalidFields[0], '$.music');
    assert.ok(source.includes('afterMin必须在task层，不能放在schedule内'));
    assert.ok(!source.includes('"command":完整music播放指令'));
    // 连续任务（立即播放 + N分钟后自动停止）必须有明确的提示词出口，不能只输出 music 丢掉停止时间
    assert.ok(source.includes('「立即播放，然后N分钟后结束/停止」属于连续任务'));
    assert.ok(source.includes('"afterMin":0,"durationMin":1'));
    assert.ok(source.includes('严禁只输出 music 意图而丢掉“N分钟后结束”'));
    assert.ok(source.includes("'好的，现在开始播放，' + task.durationMin + '分钟后自动停止'"));
    const actualFailure = '{"intent":"chat","say":"珠江经济台已经在放了，还有别的要帮忙吗？"}\n\nuser{"intent":"chat","say":"珠江经济台已经在放了，还有别的要帮忙吗？","listenNext":false,"endConversation":false}';
    assert.equal(sandbox.parseCommand(actualFailure), null);
    for (const raw of ['{"intent":"music"}{"intent":"playback_schedule"}', '[{"intent":"music"}]', 'user{"intent":"music"}', '{"intent":"music"} tail', '{"say":"SECRET']) {
        assert.equal(sandbox.parseCommand(raw), null);
        const failed = sandbox.commandDiagnostic(raw, 'command.parse');
        assert.equal(failed.modelJson, '[unparseable]');
        assert.ok(!JSON.stringify(failed).includes('SECRET'));
        assert.equal(failed.rawSha256.length, 64);
    }
    assert.equal(sandbox.parseCommand('```json\n{"intent":"chat","say":"brace } and {"}\n```').intent, 'chat');
    assert.ok(source.indexOf("throw error;", source.indexOf("if (cfg.cmdEnabled && !cmdObj)")) < source.indexOf("music.execute(deviceId, cmdObj.music"));
    assert.ok(source.includes('未完成本次操作'));
    assert.ok(source.includes('禁止先输出示例再输出补全版'));
});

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
test('歌单维度筛选：复选框多选并集、下拉排除取反、叠加文字、跨筛选保留勾选', () => {
    const source = fs.readFileSync(path.join(__dirname, '../web/admin_js/16-music.js'), 'utf8');
    const snippet = source.slice(source.indexOf('function musicPlaylistFilter('), source.indexOf('async function editMusicPlaylist('));
    const element = () => {
        const el = { value: '', children: [], style: {}, appendChild(e) { this.children.push(e); }, addEventListener() {} };
        let text = '';
        Object.defineProperty(el, 'textContent', { get() { return text; }, set(v) { text = String(v); el.children = []; } });
        Object.defineProperty(el, 'innerHTML', { set(html) { el.children = String(html).split('<option').slice(1).map(() => ({ value: '' })); } });
        return el;
    };
    const input = value => ({ value, checked: false, addEventListener() {} });
    const rows = ['晴天 周杰伦', '七里香 周杰伦', '海阔天空 Beyond', 'Amani Beyond']
        .map((textContent, i) => { const inp = input('t' + (i + 1)); return { textContent, style: {}, hidden: false, querySelector: () => inp }; });
    let toolbar, dirty = 0;
    const sandbox = { document: { createElement: element }, esc: s => String(s) }; vm.createContext(sandbox); vm.runInContext(snippet, sandbox);
    sandbox.bindMusicBulkPicker({ prepend(el) { toolbar = el; } }, rows, () => dirty++, {
        playlists: [{ id: 'pa', name: 'A', tracks: ['t1', 't2'] }, { id: 'pb', name: 'B', tracks: ['t1', 't3'] }],
        excludePlaylistId: 'current',
    });
    assert.equal(toolbar.children.length, 5, '筛选条/搜索/全选/取消/计数各占一项');
    const bar = toolbar.children[0], search = toolbar.children[1];
    const modeSelect = bar.children[1], boxWrap = bar.children[2];
    assert.equal(modeSelect.children.length, 2, '下拉只有只看/排除两项');
    assert.equal(modeSelect.value, 'include', '默认只看');
    assert.ok(modeSelect.style.cssText.includes('width:auto'), '模式下拉不占满整行');
    const boxes = boxWrap.children.map(label => label.children[0]);
    assert.deepEqual(boxes.map(b => b.value), ['pa', 'pb'], '列表平铺为复选框，当前编辑列表被排除');
    assert.equal(boxes.every(b => b.checked === false), true, '默认不勾任何列表');

    boxes[0].checked = true; boxes[0].onchange();
    assert.deepEqual(rows.map(r => r.hidden), [false, false, true, true], '只勾 A = 只看 A');
    assert.equal(toolbar.children[4].textContent.includes('显示 2 项'), true);
    rows[0].querySelector().checked = true;

    boxes[1].checked = true; boxes[1].onchange();
    assert.deepEqual(rows.map(r => r.hidden), [false, false, false, true], 'A+B 并集：t1 去重仍只显示一次');
    assert.equal(toolbar.children[4].textContent.includes('显示 3 项'), true);

    search.value = 'beyond'; search.oninput();
    assert.deepEqual(rows.map(r => r.hidden), [true, true, false, true], '文字搜索在歌单并集结果内叠加');
    assert.equal(rows[0].querySelector().checked, true, '隐藏项的勾选不丢失');

    modeSelect.value = 'exclude'; modeSelect.onchange();
    assert.deepEqual(rows.map(r => r.hidden), [true, true, true, false], '下拉切排除 A∪B：不属于任一选中列表的 t4 保留');

    boxes[0].checked = false; boxes[0].onchange();
    assert.deepEqual(rows.map(r => r.hidden), [true, true, true, false], '取消勾选 A 后条件即时生效');
    assert.equal(dirty, 0, '筛选本身不触发变更回调');
});
test('上传按名称判重：归一化序号/括号/标点，批内同名与曲库别名命中，默认跳过', () => {
    const source = fs.readFileSync(path.join(__dirname, '../web/admin_js/16-music.js'), 'utf8');
    const snippet = source.slice(source.indexOf('let musicUploads = '), source.indexOf('async function uploadMusicBatch('));
    const sandbox = {}; vm.createContext(sandbox); vm.runInContext(snippet, sandbox);
    assert.equal(sandbox.musicNameKey('01. 祝福你（群星）.mp3'), '祝福你');
    assert.equal(sandbox.musicNameKey('2、Beyond - Amani.MP3'), 'amani');
    assert.equal(sandbox.musicNameKey('恭喜,发财!.mp3'), '恭喜发财');

    const items = [
        { file: { name: '01.祝福你（群星）.mp3' }, status: '等待上传', failed: false },
        { file: { name: '02.祝福你 (林子祥).mp3' }, status: '等待上传', failed: false },
        { file: { name: '03.恭喜发财.mp3' }, status: '等待上传', failed: false },
        { file: { name: '04.贺新春.mp3' }, status: '等待上传', failed: false },
    ];
    const library = { tracks: [{ name: '恭喜发财', aliases: '贺新春, 新春颂' }] };
    const dupCount = sandbox.musicScanDuplicates(items, library);
    assert.equal(dupCount, 3, '批内同名 1 首 + 曲库名称/别名命中 2 首');
    assert.equal(items[0].dup, '', '第一首同名不标记，保留为基准');
    assert.equal(items[1].dup, '与第 1 首同名', '第二首与第一首同名');
    assert.equal(items[2].dup, '曲库已有同名', '曲库名归一化后命中');
    assert.equal(items[3].dup, '曲库已有同名', '别名命中曲库');
    assert.equal(vm.runInContext('musicSkipDuplicates', sandbox), true, '默认跳过疑似重复');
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
test('scheduled sessions persist, retry idempotently and fence duration stops after replacement', () => {
    const { d, cmd } = setup();
    let stored = null, broken = false;
    const build = () => createMusicService({ read: () => d, write: () => {}, machineOf: () => ({ role: 'master' }),
        readSessions: () => stored && JSON.parse(JSON.stringify(stored)),
        writeSessions: value => { if (broken) throw new Error('disk full'); stored = value; } });
    let s = build();
    const first = s.scheduleExecute('esp1', cmd, 'admin', 'run1');
    s = build();
    assert.equal(s.scheduleExecute('esp1', cmd, 'admin', 'run1').job, first.job);
    s.paused('esp1', first.job, 1234);
    s = build();
    assert.equal(s.current('esp1').posMs, 1234);
    assert.equal(s.scheduleExecute('esp1', { op: 'stop' }, 'admin', 'stop1', 'run1').skipped, undefined);
    assert.equal(s.current('esp1').stopped, true);
    s.scheduleExecute('esp1', cmd, 'admin', 'run2');
    s.execute('esp1', cmd, 'admin');
    const manual = s.current('esp1').job;
    s = build();
    assert.equal(s.scheduleExecute('esp1', cmd, 'admin', 'run1').job, first.job);
    assert.equal(s.current('esp1').job, manual);
    assert.equal(s.scheduleExecute('esp1', { op: 'stop' }, 'admin', 'stop2', 'run2').skipped, true);
    assert.equal(s.current('esp1').job, manual);
    broken = true;
    assert.throws(() => s.execute('esp1', cmd, 'admin'), /disk full/);
    assert.equal(s.current('esp1').job, manual);
});
test('corrupted persisted music sessions fail closed', () => {
    assert.throws(() => createMusicService({ readSessions: () => ({ version: 1, sessions: [['esp1', {}]] }) }), /存储损坏/);
});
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
test('单首队列主动换歌创建不同歌曲任务，旧回执无效，自然结束仍只播一首', () => {
    const { s, d } = setup(); d.grants.esp1.tracks = [a, b];
    s.execute('esp1', { op: 'play', source: 'all', order: 'shuffle', limit: 1 });
    for (let i = 0; i < 4; i++) {
        const old = s.current('esp1');
        const result = s.execute('esp1', { op: 'next' });
        const now = s.current('esp1');
        assert.equal(result.stopped, false); assert.equal(result.count, 1);
        assert.notEqual(now.trackId, old.trackId); assert.notEqual(now.job, old.job);
        assert.equal(s.done('esp1', old.job, false), false);
    }
    s.done('esp1', s.current('esp1').job, true);
    assert.equal(s.current('esp1').stopped, true);
});
test('换歌只使用原列表的实时授权歌曲，不越界选择其他授权来源', () => {
    const { s, d, cmd } = setup(); d.grants.esp1.tracks = [b];
    s.execute('esp1', { ...cmd, limit: 1 });
    assert.equal(s.execute('esp1', { op: 'next' }).message, '没有其他可播放的歌曲');
    assert.equal(s.current('esp1').stopped, true);
    d.playlists[0].tracks.push(b);
    s.execute('esp1', { ...cmd, limit: 1 });
    assert.equal(s.execute('esp1', { op: 'next' }).stopped, false);
    assert.equal(s.current('esp1').trackId, b);
    d.playlists[0].tracks = [b];
    assert.equal(s.execute('esp1', { op: 'next' }).stopped, true);
});
test('候选撤权或文件不存在不会被换歌重新下发，停止有明确提示', () => {
    const { s, d } = setup(); d.grants.esp1.tracks = [a, b];
    s.execute('esp1', { op: 'play', source: 'all', limit: 1 });
    d.grants.esp1.tracks = [a];
    assert.equal(s.execute('esp1', { op: 'next' }).stopped, true);
    const missing = createMusicService({ read: () => d, write: () => {}, machineOf: () => ({}), fileExists: id => id === a });
    d.grants.esp1.tracks = [a, b];
    missing.execute('esp1', { op: 'play', source: 'all', limit: 1 });
    assert.equal(missing.execute('esp1', { op: 'next' }).stopped, true);
    s.execute('esp1', { op: 'play', source: 'all', limit: 1 });
    assert.equal(s.execute('esp1', { op: 'stop' }).message, '音乐已停止');
});
test('音乐停止和耗尽按普通文字下发，只有真正待播放才进入准备页', () => {
    const source = fs.readFileSync(path.join(__dirname, '../server/ai_reply.js'), 'utf8');
    const reply = { sid: 1, seq: 1, intent: 'music', sentences: [{ d: '音乐已停止', u: '' }] };
    const context = { readReplies: () => ({ esp1: reply }), traceDelivery: () => {}, commandMachineOf: () => ({ appVersion: 'oled-8.11' }) };
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf('    function replyFor('), source.indexOf('    function clearReply(')), context);
    for (const playing of [false, undefined, true]) {
        reply.musicPlaying = playing;
        assert.equal(context.replyFor('esp1').includes('@music:'), playing === true);
    }
});
test('排除歌单与歌曲先于抽样，跨歌单同曲也排除，不足如实提示', () => {
    const { s, d } = setup();
    const c = 'd'.repeat(24), q = 'e'.repeat(24);
    d.tracks.push({ id: c, name: 'C' });
    d.playlists.push({ id: q, name: 'Other', tracks: [a, b, c] });
    d.grants.esp1.playlists.push(q);
    const cmd = { op: 'play', source: 'all', order: 'shuffle', limit: 3, excludePlaylists: [p], excludeTracks: [b] };
    const preview = s.preview('esp1', cmd);
    assert.deepEqual(preview.tracks, [c]);
    const result = s.execute('esp1', cmd, 'voice', preview);
    assert.match(result.message, /只有1首/); assert.equal(s.current('esp1').trackId, c);
    assert.deepEqual(result.excludePlaylists, [p]);
    assert.equal(s.execute('esp1', { op: 'next' }).stopped, true);
});
test('换歌继承排除且实时检查歌单成员，自然完成不突破数量', () => {
    const { s, d } = setup(); const c = 'd'.repeat(24);
    d.tracks.push({ id: c, name: 'C' }); d.grants.esp1.tracks = [b, c];
    const cmd = { op: 'play', source: 'all', limit: 1, excludePlaylists: [p] };
    s.execute('esp1', cmd); assert.equal(s.current('esp1').trackId, b);
    s.execute('esp1', { op: 'next' }); assert.equal(s.current('esp1').trackId, c);
    s.execute('esp1', { op: 'next' }); assert.equal(s.current('esp1').trackId, b);
    s.done('esp1', s.current('esp1').job, true); assert.equal(s.current('esp1').stopped, true);
    s.execute('esp1', cmd); d.playlists[0].tracks.push(c);
    assert.equal(s.execute('esp1', { op: 'next' }).stopped, true);
});
test('全部被排除时停止旧播放并准确提示，不放宽条件', () => {
    const { s } = setup();
    s.execute('esp1', { op: 'play', source: 'all' });
    const old = s.current('esp1').job;
    const result = s.execute('esp1', { op: 'play', source: 'all', excludePlaylists: [p] });
    assert.equal(result.count, 0); assert.equal(result.stopped, true);
    assert.equal(result.message, '排除后没有可播放的歌曲');
    assert.notEqual(s.current('esp1').job, old);
});
test('排除参数严格校验且预览后歌单成员变化阻止执行', () => {
    const { s, d } = setup(); d.grants.esp1.tracks = [b];
    const cmd = { op: 'play', source: 'all', excludePlaylists: [p] };
    for (const excludeTracks of ['bad', [42], ['invalid'], Array(1001).fill(a)]) {
        assert.throws(() => s.normalize({ ...cmd, excludeTracks }), /排除条件/);
    }
    assert.throws(() => s.plan('esp1', { ...cmd, excludeTracks: ['f'.repeat(24)] }), /未授权/);
    assert.throws(() => s.normalize({ op: 'next', excludeTracks: [a] }), /只允许/);
    const preview = s.preview('esp1', cmd); d.playlists[0].tracks.push(b);
    assert.throws(() => s.execute('esp1', cmd, 'voice', preview), /已变化/);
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

test('音乐暂停保留队列与曲目，设备上报断点后不自动续播，继续播放轮换任务并保留断点', () => {
    const { s, cmd } = setup();
    s.execute('esp1', { ...cmd, repeat: 'all' });
    const playing = s.current('esp1');
    const paused = s.execute('esp1', { op: 'pause' });
    assert.equal(paused.message, '音乐已暂停');
    assert.equal(s.current('esp1').paused, true);
    assert.equal(s.current('esp1').pausedBy, 'user');
    assert.equal(s.current('esp1').pausePending, true);
    assert.equal(s.current('esp1').job, playing.job);          // 待设备停下上报，先不动 job
    assert.equal(s.paused('esp1', playing.job, 43210), true);
    const stopped = s.current('esp1');
    assert.equal(stopped.paused, true); assert.equal(stopped.pausePending, false);
    assert.equal(stopped.posMs, 43210); assert.notEqual(stopped.job, playing.job);
    assert.equal(stopped.trackId, playing.trackId);
    assert.equal(s.execute('esp1', { op: 'pause' }).message, '音乐已暂停'); // 重复暂停幂等
    const resumed = s.execute('esp1', { op: 'resume' });
    assert.match(resumed.message, /^继续播放：/);
    const now = s.current('esp1');
    assert.equal(now.paused, false); assert.equal(now.posMs, 43210);
    assert.notEqual(now.job, stopped.job); assert.equal(now.trackId, playing.trackId);
    assert.equal(s.resumed('esp1', now.job), true);
    assert.equal(s.current('esp1').posMs, 0);
    assert.equal(s.current('esp1').paused, false);
});

test('音乐被打断暂停后自动续播标记为 interrupt，设备忙时任务保持、不推进队列', () => {
    const { s, cmd } = setup();
    s.execute('esp1', { ...cmd, repeat: 'all' });
    const playing = s.current('esp1');
    assert.equal(s.paused('esp1', playing.job, 12345), true);
    const now = s.current('esp1');
    assert.equal(now.paused, true); assert.equal(now.pausedBy, 'interrupt');
    assert.equal(now.posMs, 12345); assert.notEqual(now.job, playing.job);
    assert.equal(now.trackId, playing.trackId);               // 没有推进到下一首
    assert.equal(s.done('esp1', playing.job, true), false);   // 旧 job 的完成回执无效
    assert.equal(s.current('esp1').posMs, 12345);             // 多次查询不会丢断点
    assert.equal(s.resumed('esp1', now.job), true);
    assert.equal(s.current('esp1').paused, false);
    assert.equal(s.current('esp1').trackId, playing.trackId);
    assert.equal(s.execute('esp1', { op: 'stop' }).message, '音乐已停止');
    assert.equal(s.current('esp1').stopped, true);
    assert.throws(() => s.execute('esp1', { op: 'next' }), /没有音乐队列/); // 停止后不能再切歌
});

test('被打断暂停后说停止/切歌不恢复，旧上报被忽略', () => {
    const { s, d, cmd } = setup(); d.playlists[0].tracks.push(b);
    s.execute('esp1', { ...cmd, repeat: 'all' });
    const job = s.current('esp1').job;
    s.paused('esp1', job, 999);
    assert.equal(s.paused('esp1', job, 1), false);            // 旧 job 重复上报被拒
    assert.equal(s.execute('esp1', { op: 'next' }).stopped, false);
    const next = s.current('esp1');
    assert.equal(next.paused, false); assert.equal(next.posMs, 0);
    assert.equal(next.trackId, b);
    s.paused('esp1', next.job, 555);
    assert.equal(s.execute('esp1', { op: 'stop' }).stopped, true);
    assert.equal(s.current('esp1').paused, false);
});

test('pending 下发：play / pause / 打断后 resume 带 posMs，用户暂停停稳后为空', () => {
    const fs = require('node:fs'), os = require('node:os');
    const { attachMusic } = require('../server/music');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-test-'));
    const routes = {};
    const app = { get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }, delete: (p, h) => { routes[p] = h; } };
    const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; } };
    const writeJson = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
    const library = { tracks: [{ id: a, name: 'A' }, { id: b, name: 'B' }], playlists: [{ id: p, name: 'List', tracks: [a, b] }], grants: { esp1: { tracks: [], playlists: [p] } } };
    fs.mkdirSync(path.join(dir, 'music'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'music', 'library.json'), JSON.stringify(library));
    for (const id of [a, b]) fs.writeFileSync(path.join(dir, 'music', id + '.mp3'), Buffer.alloc(64));
    const service = attachMusic(app, { adminDir: dir, requireAdmin: (req, res, next) => next(), readJson, writeJson,
        machineOf: id => id === 'esp1' ? { role: 'master' } : null, jsonOk: (res, data) => res.json(data), jsonFail: (res, msg) => res.json({ msg }) });
    const pending = async (schedule) => {
        let out = '';
        await routes['/api/device/esp/music/pending']({ query: { deviceId: 'esp1', schedule } }, { setHeader() {}, type() { return this; }, send(v) { out = v; } });
        return out;
    };
    return (async () => {
        assert.equal(await pending(), '');
        service.execute('esp1', { op: 'play', source: 'playlist', id: p, repeat: 'all' });
        const playText = await pending();
        const parts = playText.split('|');
        assert.equal(parts[1], 'play'); assert.match(parts[2], /^\/api\/device\/esp\/music\/file\?deviceId=esp1&job=/); assert.equal(parts[3], 'List');
        const job = parts[0];
        service.paused('esp1', job, 5000);
        const resumeText = await pending();
        const r = resumeText.split('|');
        assert.equal(r[1], 'resume'); assert.match(r[2], /&posMs=5000$/); assert.equal(r[3], 'List'); assert.equal(r[4], '5000');
        service.resumed('esp1', r[0]);
        assert.equal((await pending()).split('|')[1], 'play');
        const now = service.current('esp1');
        service.execute('esp1', { op: 'pause' });
        const pauseText = await pending();
        assert.equal(pauseText, now.job + '|pause|List');
        service.paused('esp1', now.job, 8000);
        assert.equal(await pending(), '');
        service.execute('esp1', { op: 'resume' });
        const resumed = (await pending()).split('|');
        assert.equal(resumed[1], 'resume'); assert.match(resumed[2], /&posMs=8000$/); assert.equal(resumed[4], '8000');
        service.execute('esp1', { op: 'stop' });
        assert.match(await pending(), /\|stop$/);
        const scheduled = service.scheduleExecute('esp1', { op: 'play', source: 'playlist', id: p }, 'admin', 'run-gated');
        assert.equal(await pending(), '', 'legacy firmware must not receive scheduled playback');
        assert.equal(await pending('1'), '', 'cancelled or missing run must not be delivered');
        assert.equal(service.scheduleState('esp1').job, scheduled.job);
        assert.equal(service.scheduleConfirm('esp1', 'wrong'), false);
        assert.equal(service.scheduleConfirm('esp1', scheduled.job), true);
        assert.match(await pending('1'), /\|play\|/);
        fs.rmSync(dir, { recursive: true, force: true });
    })();
});

// ===== 电台（radio）作为 music 源：复用状态机 + pending 通道 =====
test('电台源：plan/授权/eligible 校验', () => {
    const st = 'f'.repeat(24);
    const stations = { [st]: { id: st, name: '珠江新闻', url: 'http://example.com/live.mp3', enabled: true, grants: ['esp1'] } };
    const d = { tracks: [], playlists: [], grants: {} };
    const s = require('../server/music').createMusicService({ read: () => d, write: () => {},
        machineOf: id => ['esp1', 'esp2'].includes(id) ? { role: 'master' } : null, stationOf: id => stations[id] || null });
    const cmd = { op: 'play', source: 'radio', id: st };
    assert.equal(s.plan('esp1', cmd, 'voice').name, '珠江新闻');
    assert.throws(() => s.plan('esp2', cmd, 'voice'), /未授权/);   // esp2 未授权
    assert.equal(s.plan('esp2', cmd, 'button').name, '珠江新闻');  // 按键绑定不受语音授权限制
    s.execute('esp1', cmd, 'voice');
    assert.equal(s.current('esp1').trackId, st);
    assert.equal(s.current('esp1').source, 'radio');
    assert.throws(() => s.execute('esp1', { op: 'play', source: 'radio', id: '1'.repeat(24) }), /不存在/);
    stations[st].enabled = false;   // 停用后台正在播的电台 → current() 的 eligible 判失效
    assert.equal(s.current('esp1').stopped, true);
    assert.throws(() => s.plan('esp1', cmd), /停用/);
    stations[st].enabled = true;
    stations[st].grants = [];
    assert.equal(s.plan('esp2', cmd, 'voice').name, '珠江新闻', '空授权与界面约定一致：所有主机');
    stations[st].sourceType = 'linked';
    stations[st].linkState = { status: 'ok', message: '关联正常' };
    s.execute('esp1', cmd, 'voice');
    stations[st].linkState = { status: 'excluded', message: '源已被排除' };
    assert.throws(() => s.plan('esp1', cmd, 'voice'), /排除/);
    assert.throws(() => s.plan('esp2', cmd, 'button'), /排除/);
    assert.equal(s.current('esp1').stopped, true);
});

test('电台 pending：URL 指向 radio/stream，resume 恒 posMs=0（直播边缘）', () => {
    const fs = require('node:fs'), os = require('node:os');
    const { attachMusic } = require('../server/music');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radio-pending-'));
    const routes = {};
    const app = { get: (p, h) => { routes[p] = h; }, post: (p, h) => { routes[p] = h; }, delete: (p, h) => { routes[p] = h; } };
    const readJson = (f, fb) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return fb; } };
    const writeJson = (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d)); };
    fs.mkdirSync(path.join(dir, 'music'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'music', 'library.json'), JSON.stringify({ tracks: [], playlists: [], grants: {} }));
    const st = 'f'.repeat(24);
    const stations = { [st]: { id: st, name: '珠江新闻', url: 'http://example.com/live.mp3', enabled: true, grants: ['esp1'] } };
    const service = attachMusic(app, { adminDir: dir, requireAdmin: (q, r, n) => n(), readJson, writeJson,
        machineOf: id => id === 'esp1' ? { role: 'master' } : null, stationOf: id => stations[id] || null,
        jsonOk: (res, data) => res.json(data), jsonFail: (res, msg) => res.json({ msg }) });
    const pending = async (schedule) => {
        let out = '';
        await routes['/api/device/esp/music/pending']({ query: { deviceId: 'esp1', schedule } }, { setHeader() {}, type() { return this; }, send(v) { out = v; } });
        return out;
    };
    return (async () => {
        service.execute('esp1', { op: 'play', source: 'radio', id: st }, 'voice');
        const play = (await pending()).split('|');
        assert.equal(play[1], 'play');
        assert.match(play[2], new RegExp('^/api/device/esp/radio/stream\\?station=' + st + '&deviceId=esp1&job='));
        assert.equal(play[3], '珠江新闻');
        service.paused('esp1', play[0], 12345);   // 设备上报了断点，但电台应忽略
        const resume = (await pending()).split('|');
        assert.equal(resume[1], 'resume');
        assert.doesNotMatch(resume[2], /posMs=/);  // 无 posMs 偏移
        assert.equal(resume[4], '0');              // 第 5 段 posMs 恒 0
        fs.rmSync(dir, { recursive: true, force: true });
    })();
});
test('音乐授权保存入口：顶部按钮随页签切换，音乐页不再占用额外行', () => {
    const html = fs.readFileSync(path.join(__dirname, '../web/admin.html'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, '../web/admin_js/16-music.js'), 'utf8');
    const ai = fs.readFileSync(path.join(__dirname, '../web/admin_js/15-ai-reply.js'), 'utf8');
    assert.doesNotMatch(html, /music-grants-save-top|music-grants-load|music-grants-status/, '音乐页内不再放加载/保存/状态行');
    assert.match(ai, /syncAiCmdSaveButton/, '顶部按钮有随页签同步的函数');
    assert.match(ai, /music \? '保存音乐授权' : '保存主机设置与授权'/, '音乐页顶部按钮变为保存音乐授权');
    assert.match(ai, /aiCmdActiveTab === 'music'\)/, '保存点击按当前页签分流');
    assert.match(js, /musicGrantSave=save/, '顶部按钮复用音乐授权保存函数');
    assert.match(js, /position:sticky;bottom:0/, '底部保存条吸底，长列表滚动时仍可见');
});
test('nowPlaying 只读快照：说清是否在播、电台还是音乐、具体内容', () => {
    const st = 'e'.repeat(24);
    const d = {
        tracks: [{ id: a, name: '晴天' }, { id: b, name: '海阔天空' }],
        playlists: [{ id: p, name: '车载', tracks: [a, b] }],
        grants: { esp1: { tracks: [a, b], playlists: [p] } },
    };
    const s = createMusicService({
        read: () => d, write: () => {},
        machineOf: () => ({ role: 'master' }),
        stationOf: id => (id === st ? { id: st, name: '珠江经济台', enabled: true, url: 'http://x' } : null),
    });
    assert.equal(s.nowPlaying('esp1'), null, '没有播放会话时返回 null');
    s.execute('esp1', { op: 'play', source: 'playlist', id: p }, 'admin');
    assert.deepEqual(s.nowPlaying('esp1'), {
        kind: 'music', source: 'playlist', trackId: a, title: '晴天', listName: '车载',
        paused: false, interruptPaused: false,
    });
    // 被语音打断（自动续播）不算用户暂停，问「在放什么」时仍应按播放中回答。
    s.paused('esp1', s.current('esp1').job, 1234);
    assert.equal(s.nowPlaying('esp1').paused, false);
    assert.equal(s.nowPlaying('esp1').interruptPaused, true);
    // 用户显式暂停才是「已暂停」，并保留停在哪首。
    s.execute('esp1', { op: 'pause' }, 'admin');
    const paused = s.nowPlaying('esp1');
    assert.equal(paused.paused, true);
    assert.equal(paused.title, '晴天');
    s.execute('esp1', { op: 'resume' }, 'admin');
    // 电台：内容是电台名（来自目录），而不是队列里的 24hex id。
    s.execute('esp1', { op: 'play', source: 'radio', id: st }, 'admin');
    const radio = s.nowPlaying('esp1');
    assert.equal(radio.kind, 'radio');
    assert.equal(radio.title, '珠江经济台');
    assert.equal(radio.listName, '');
    // 停止后回到「没有在播放」。
    s.execute('esp1', { op: 'stop' }, 'admin');
    assert.equal(s.nowPlaying('esp1'), null);
});
test('按键 toggle：一键开始/暂停（电台为开始/停止）', () => {
    const st = 'e'.repeat(24), st2 = 'd'.repeat(24);
    const stInfo = id => ({ id, name: id === st ? '珠江经济台' : '音乐台', enabled: true, url: 'http://x' });
    const d = { tracks: [{ id: a, name: '晴天' }], playlists: [], grants: {} };
    const s = createMusicService({
        read: () => d, write: () => {},
        machineOf: () => ({ role: 'master' }),
        stationOf: id => (id === st || id === st2 ? stInfo(id) : null),
        stations: () => [stInfo(st), stInfo(st2)],
    });
    // 归一化：toggle 必须绑定目标，且可以带来源字段（和 play 同一套校验）。
    assert.equal(s.normalize({ op: 'toggle', source: 'radio', id: st }).op, 'toggle');
    assert.throws(() => s.normalize({ op: 'toggle' }), /需要绑定/);
    // 音乐：第一下开播，第二下暂停，第三下继续。
    assert.equal(s.execute('esp1', { op: 'toggle', source: 'track', id: a }, 'button').stopped, false);
    assert.equal(s.current('esp1').paused, false);
    s.execute('esp1', { op: 'toggle', source: 'track', id: a }, 'button');
    assert.equal(s.current('esp1').paused, true);
    assert.equal(s.current('esp1').pausedBy, 'user');
    s.execute('esp1', { op: 'toggle', source: 'track', id: a }, 'button');
    assert.equal(s.current('esp1').paused, false);
    // 电台：第一下开播，第二下停止，第三下重新开播。
    s.execute('esp1', { op: 'toggle', source: 'radio', id: st }, 'button');
    assert.equal(s.nowPlaying('esp1').kind, 'radio');
    s.execute('esp1', { op: 'toggle', source: 'radio', id: st }, 'button');
    assert.equal(s.nowPlaying('esp1'), null);
    s.execute('esp1', { op: 'toggle', source: 'radio', id: st }, 'button');
    assert.equal(s.nowPlaying('esp1').title, '珠江经济台');
    // 用「下一个电台」换台后再按开始/停止：停的是当前台，不会跳回键上绑的那个台。
    s.execute('esp1', { op: 'next' }, 'button');
    assert.equal(s.nowPlaying('esp1').title, '音乐台');
    s.execute('esp1', { op: 'toggle', source: 'radio', id: st }, 'button');
    assert.equal(s.nowPlaying('esp1'), null);
    s.execute('esp1', { op: 'toggle', source: 'radio', id: st }, 'button');
    assert.equal(s.nowPlaying('esp1').title, '珠江经济台', '停止后按下从键绑定台开始');
});
test('按键「下一个/上一个电台」按电台列表循环切换', () => {
    const st1 = '1'.repeat(24), st2 = '2'.repeat(24), st3 = '3'.repeat(24);
    const list = [
        { id: st1, name: 'A台', enabled: true, url: 'http://a' },
        { id: st2, name: 'B台', enabled: true, url: 'http://b' },
        { id: st3, name: 'C台', enabled: true, url: 'http://c' },
    ];
    const make = (stations, db = { tracks: [], playlists: [], grants: {} }) => createMusicService({
        read: () => db, write: () => {},
        machineOf: () => ({ role: 'master' }),
        stationOf: id => stations.find(x => x.id === id) || null,
        stations: () => stations,
    });
    const s = make(list);
    s.execute('esp1', { op: 'play', source: 'radio', id: st1 }, 'button');
    s.execute('esp1', { op: 'next' }, 'button');
    assert.equal(s.nowPlaying('esp1').title, 'B台');
    s.execute('esp1', { op: 'next' }, 'button');
    assert.equal(s.nowPlaying('esp1').title, 'C台');
    s.execute('esp1', { op: 'next' }, 'button');
    assert.equal(s.nowPlaying('esp1').title, 'A台', '到列表末尾后循环回第一个');
    s.execute('esp1', { op: 'previous' }, 'button');
    assert.equal(s.nowPlaying('esp1').title, 'C台', '第一个再往前循环到最后一个');
    // 空闲（停止后）按一下就开播列表边缘的台，不会报「没有音乐队列」。
    s.execute('esp1', { op: 'stop' }, 'button');
    s.execute('esp1', { op: 'next' }, 'button');
    assert.equal(s.nowPlaying('esp1').title, 'A台');
    s.execute('esp1', { op: 'stop' }, 'button');
    s.execute('esp1', { op: 'previous' }, 'button');
    assert.equal(s.nowPlaying('esp1').title, 'C台');
    // 只有一个可用电台：保持原台继续播，只给出提示。
    const one = make([list[0]]);
    one.execute('esp1', { op: 'play', source: 'radio', id: st1 }, 'button');
    const result = one.execute('esp1', { op: 'next' }, 'button');
    assert.equal(result.message, '只有一个可用电台');
    assert.equal(one.nowPlaying('esp1').title, 'A台');
    // 最近放的是音乐（哪怕已停止）：上一首/下一首仍归音乐管，不能跳去开电台。
    const music = make(list, { tracks: [{ id: a, name: '晴天' }], playlists: [], grants: {} });
    music.execute('esp1', { op: 'play', source: 'track', id: a }, 'button');
    music.execute('esp1', { op: 'stop' }, 'button');
    const resumed = music.execute('esp1', { op: 'next' }, 'button');
    assert.equal(resumed.stopped, false);
    assert.equal(music.nowPlaying('esp1').title, '晴天', '音乐停止后按下一首应恢复音乐，而不是开电台');
});
