'use strict';
// 屏显分页：英文单词间空格必须保留（不能出现 WeWishYouaMerryChristmas）。
// 运行：node pscreen_server/test/screen_space_test.js
const assert = require('node:assert/strict');
const { splitScreenPages, planReplyPages } = require('../server/ai_reply');

// 1. 单句含英文短语：空格留在行内，折行不从英文单词中间断开。
const one = splitScreenPages('「We Wish You a Merry Christmas」意思係「我哋祝你聖誕快樂」。');
assert.equal(one.length, 1);
assert(one[0].includes('We Wish You'));
assert(one[0].replace(/\n/g, '').includes('We Wish You a Merry Christmas'), '短语被拆掉空格: ' + one[0]);
assert(!/WeWish/.test(one.join('')), '英文空格丢失: ' + one.join(''));

// 2. 整段 planReplyPages：d 保留空格，所有页去换行拼回后与原文（空白归一后）一致。
const text = '「We Wish You a Merry Christmas」意思係「我哋祝你聖誕快樂」。呢首歌係一首聖誕歌，通常喺聖誕節前後會播，歌詞會祝大家聖誕開心、新年順遂，亦有送禮物、歡聚慶祝嘅感覺。簡單講，就係一首向人送上聖誕祝福嘅歌。';
const plan = planReplyPages([{ t: text }], 10);
assert(plan.length >= 1);
const joined = plan.map((p) => p.d.replace(/\n/g, '')).join('');
assert.equal(joined.replace(/\s/g, ''), text.replace(/\s/g, ''), '分页丢字了');
assert(/We Wish You a Merry Christmas/.test(joined), '拼回后英文短语应完整: ' + joined.slice(0, 60));

// 3. 每页每行不超 120px 预算，且行首/行尾不留多余空白（空格可留在行尾保词距）。
const px = (s) => Array.from(s).reduce((n, c) => n + (c.codePointAt(0) < 128 ? 8 : 12), 0);
for (const p of plan) {
    const lines = p.d.split('\n');
    assert(lines.length <= 4, '每页最多 4 行: ' + JSON.stringify(p.d));
    for (const line of lines) {
        assert(px(line.replace(/\s+$/, '')) <= 120, '行超宽: ' + JSON.stringify(line));
        assert(!/^\s/.test(line), '行首不应缩进: ' + JSON.stringify(line));
    }
}

// 4. 已合成页（带 u）在文本未变时保留原音频与 d。
const kept = planReplyPages([{ t: '你好 World', d: '你好 World', u: '/a.mp3' }], 10);
assert.equal(kept[0].u, '/a.mp3');
assert.equal(kept[0].d, '你好 World');

console.log('PASS screen space preserved in pagination');
