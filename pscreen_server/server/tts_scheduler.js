'use strict';

// One scheduler per provider. Every retry must obtain a new slot and rate permit.
function createTtsScheduler({ concurrency, rpm, windowMs = 60000, now = Date.now }) {
    const queue = [];
    const starts = [];
    let active = 0;
    let timer = null;
    function pump() {
        if (timer) { clearTimeout(timer); timer = null; }
        const time = now();
        while (starts.length && starts[0] <= time - windowMs) starts.shift();
        for (let i = queue.length - 1; i >= 0; i--) {
            const job = queue[i];
            if (job.cancelled() || time >= job.deadline) {
                queue.splice(i, 1);
                job.reject(new Error(job.cancelled() ? 'TTS_CANCELLED' : '语音合成排队超时'));
            }
        }
        while (active < concurrency && queue.length && starts.length < rpm) {
            const job = queue.shift();
            active++;
            starts.push(now());
            Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => { active--; pump(); });
        }
        if (queue.length) {
            const deadline = Math.min(...queue.map(job => job.deadline));
            const rateReady = starts.length >= rpm ? starts[0] + windowMs : Infinity;
            timer = setTimeout(pump, Math.max(1, Math.min(deadline, rateReady) - now()));
        }
    }
    return {
        submit(run, { cancelled = () => false, deadline = now() + 30000 } = {}) {
            return new Promise((resolve, reject) => {
                queue.push({ run, cancelled, deadline, resolve, reject });
                pump();
            });
        },
        cancelPending: pump,
    };
}
module.exports = { createTtsScheduler };
