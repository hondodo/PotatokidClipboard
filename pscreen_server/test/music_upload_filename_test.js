'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixUploadFilename } = require('../server/music');

test('fixUploadFilename：还原 multipart 按 latin1 误读的 UTF-8 中文/日文文件名', () => {
    const utf8 = 'A-Lin - 她说 (Live).lrc';
    const mojibake = Buffer.from(utf8, 'utf8').toString('latin1');
    assert.equal(fixUploadFilename(mojibake), utf8);
    const jp = '4円 (ヨエン) - アイロニ (反语).lrc';
    assert.equal(fixUploadFilename(Buffer.from(jp, 'utf8').toString('latin1')), jp);
    assert.equal(fixUploadFilename('Adele - Rolling In The Deep.lrc'), 'Adele - Rolling In The Deep.lrc');
});
