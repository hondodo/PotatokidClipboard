'use strict';
const assert = require('node:assert/strict');
const { createTtsScheduler } = require('../server/tts_scheduler');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
    const scheduler = createTtsScheduler({ concurrency: 3, rpm: 180 });
    let active = 0, peak = 0;
    const result = await Promise.all(Array.from({ length: 9 }, (_, i) => scheduler.submit(async () => {
        peak = Math.max(peak, ++active);
        await wait((3 - i % 3) * 4);
        active--;
        return i;
    })));
    assert.equal(peak, 3);
    assert.deepEqual(result, Array.from({ length: 9 }, (_, i) => i));

    const limited = createTtsScheduler({ concurrency: 3, rpm: 2, windowMs: 80 });
    const starts = [];
    await Promise.all(Array.from({ length: 5 }, () => limited.submit(() => starts.push(Date.now()))));
    assert.ok(starts[2] - starts[0] >= 78);
    assert.ok(starts[4] - starts[2] >= 78);

    const serial = createTtsScheduler({ concurrency: 1, rpm: 20 });
    let release;
    const running = serial.submit(() => new Promise(resolve => { release = resolve; }));
    await wait(1);
    let cancelled = false, ran = false;
    const old = serial.submit(() => { ran = true; }, { cancelled: () => cancelled });
    const rejected = assert.rejects(old, /TTS_CANCELLED/);
    cancelled = true;
    serial.cancelPending();
    await rejected;
    assert.equal(ran, false);
    // An independent provider remains usable while the serial provider is busy.
    assert.equal(await scheduler.submit(() => 'independent'), 'independent');
    const expired = serial.submit(() => { throw Error('should not run'); }, { deadline: Date.now() + 10 });
    await assert.rejects(expired, /排队超时/);
    release();
    await running;
    assert.equal(await serial.submit(() => 'new'), 'new');
    console.log('tts_scheduler_test: concurrency, order, rate, cancellation, isolation, deadline OK');
})().catch(e => { console.error(e); process.exitCode = 1; });
