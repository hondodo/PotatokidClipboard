'use strict';
// 电台字幕旁路（伪流式）：把已经转码给设备的 MP3 再喂给第二个 ffmpeg 解成 16k PCM，
// 按 1 秒 tick 重解码「当前句到目前为止」的前缀送备份机 SenseVoice；文本按小屏 4 行滚动
// 显示（已定稿行 + 当前临时行），供 /music/pending 搭车下发。
// 单句最长 4 秒强制定稿，连续静音 300ms 判句界；可选防抖（只提交相邻两次的公共前缀）。
// 防抖关闭时临时行只增不减（新结果变短/为空就保留旧文本），定稿失败或空结果回退临时文本。
// 注意：这条链路只读音频，不参与设备播放，ASR 失败/超时只会丢字幕，不影响电台声音。
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');

const SAMPLE_RATE = 16000;
const BYTES_PER_SEC = SAMPLE_RATE * 2;
const FRAME_MS = 50;
const FRAME_BYTES = (BYTES_PER_SEC * FRAME_MS) / 1000;   // 50ms 帧，用于能量/停顿检测
const TICK_BYTES = BYTES_PER_SEC;                        // 1.0s 一次前缀重解码
const WINDOW_BYTES = BYTES_PER_SEC * 4;                  // 单句最长 4s，到点强制定稿
const PAUSE_BYTES = (BYTES_PER_SEC * 300) / 1000;        // 连续静音 300ms 判句界
const MIN_SENTENCE_BYTES = (BYTES_PER_SEC * 300) / 1000; // 太短的（噪声）不定稿
const PAGE_FRESH_MS = 15000;                             // 超过 15s 没人取/没新文本不再下发，交给固件自动退回
// 保活：固件只在 seq 变化时才把字幕页续到 15s 后（potatokid_esp.ino radioSubUntil），
// 文本没变就没有新 seq，屏上会 15s 后被兜底清掉。所以文本不变时也每 5s 递增一次 seq，
// 让「同一句一直挂着」在播放期间稳定成立；没人轮询就不会续期，仍按 PAGE_FRESH_MS 过期。
const KEEPALIVE_MS = 5000;
const LINE_PX = 116;                                     // 固件按 122px 换行，这里留余量避免多出一行
const MAX_TEXT = 120;
const MAX_COMMITTED_LINES = 6;
const VISIBLE_LINES = 4;
const MAX_ACTIVE = 2;                                    // 全局同时最多两个 STT 请求，超了跳本 tick
const MAX_FINAL_QUEUE = 2;
// 突发拆分节奏：HLS 源每段 3s 或 7s 一次性到达，若直接整段送解码，字幕就会每段才刷新一次。
// 这里按 1s 音频为 1 拍、每 1s 墙钟放 1 拍，把一段突发摊成逐拍输出（3s 段 3 拍、7s 段 7 拍）。
const RELEASE_BYTES = BYTES_PER_SEC;                     // 1 拍 = 1s 音频
const RELEASE_MS = 1000;                                 // 每拍放出的墙钟间隔
// 积压上限：正常突发（HLS 3s/7s 一段）不算积压，放出本来就是 1x 对齐播放的；
// 这里只兜住病态增长（例如长时间卡顿后一次补发十几秒），超过就丢最旧的音频。
const MAX_LAG_BYTES = 12 * BYTES_PER_SEC;
// 闭环对齐：设备每次轮询上报「已收到但还没播」的毫秒数（bufms），字幕时间线按它对齐，
// 不再靠一次性提前量去猜。设备真实播放位置 = 到达边 - 设备缓冲，字幕应贴住播放位置：
// 目标积压（已到达未放出）= 设备缓冲 - 补偿量。补偿量 ≈ 一次识别（≤1s）+ 1.2s 轮询的平均
// 0.6s，取 1200ms 让字幕略早于声音而不是晚于它。
const SYNC_COMP_MS = 1200;
// 收到设备上报后最多按 2 倍速追平（一拍最多多放一拍），避免字幕一下子跳一大段。

function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }

// 去掉模型在纯音乐/噪声上常见的幻觉和零碎语气词；过滤后没有实义字符就返回空。
function sanitize(text) {
    let s = String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    s = s.replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, ' ').replace(/\s+/g, ' ').trim();
    s = s.replace(/^(?:嗯+|啊+|呃+|哦+)[，,。.！!？?\s]*/u, '').trim();
    s = s.replace(/\|/g, ' ').trim();
    if (!/[\u4e00-\u9fa5a-zA-Z0-9]/.test(s)) return '';
    if (s.length < 2) return '';
    if (/^(?:yeah|yep|thank you|thanks|okay|ok|oh|you|bye)[.!?]*$/i.test(s)) return '';
    // 段尾常被补一个句号/逗号，但下一段往往接着同一句往下说，屏上就成了「每页都挂一个句号」。
    // 收敛掉段尾的续句标点；问号/感叹号是实义，保留。
    s = s.replace(/[。．.，,、；;：:\s]+$/u, '');
    if (s.length < 2) return '';
    return s.slice(0, MAX_TEXT);
}

// 按固件 wqy12 的实际像素宽度（中文 12px、ASCII 6px）切成每行不超 116px。
function wrapLines(text) {
    const lines = [];
    let line = '', width = 0;
    for (const ch of String(text || '')) {
        const w = /[\u0000-\u00ff]/.test(ch) ? 6 : 12;
        if (line && width + w > LINE_PX) { lines.push(line); line = ''; width = 0; }
        line += ch; width += w;
    }
    if (line) lines.push(line);
    return lines;
}

// 每页最多 4 行（旧分页接口保留给测试/其他调用方）。
function paginate(text) {
    const lines = wrapLines(text);
    const pages = [];
    for (let i = 0; i < lines.length; i += 4) pages.push(lines.slice(i, i + 4).join('\n'));
    return pages;
}

// 相邻两次 tick 的公共前缀：已确认、不会回改的部分。
function commonPrefix(a, b) {
    const x = Array.from(String(a || '')), y = Array.from(String(b || ''));
    let i = 0;
    while (i < x.length && i < y.length && x[i] === y[i]) i++;
    return x.slice(0, i).join('');
}

// 50ms 帧的归一化 RMS（0..1）。
function frameRms(frame) {
    const n = frame.length >> 1;
    if (!n) return 0;
    let sum = 0;
    for (let i = 0; i < n; i++) {
        const v = frame.readInt16LE(i * 2) / 32768;
        sum += v * v;
    }
    return Math.sqrt(sum / n);
}

// 判「有人说话」的能量门限。
// 底噪只在被判定为非语音的帧上慢速跟随，电台的歌曲/伴奏会把它一路抬到人声电平，
// 而门限恒为底噪的 2.5 倍——一旦抬上去，正常人声就永远判不到（表现为字幕冻在某一页、
// 几十秒才换一次）。所以再用「长期峰值的 30%」给门限封顶：节目再响，人声也进得来。
function speechThreshold(noiseFloor, peakRms) {
    return Math.max(Math.min(noiseFloor * 2.5, peakRms * 0.3), 0.012);
}

// 伪流式字幕状态机：每会话一个。
// - 喂 16k mono s16le PCM（MP3 解码后）；先按 1s 拍节流：一拍的音频按 1s 墙钟放出，
//   HLS 整段 3s/7s 突发到达时被摊成逐拍，每拍重解码「当前句到目前为止」的前缀作为临时行。
// - 停顿 300ms 或满 4s 定稿：把整句 PCM 送一次最终解码，定稿行进滚动行缓冲（保留最近几行）。
// - debounce() 为真时，临时行只显示相邻两次 tick 的公共前缀（不回跳，代价每字晚约 1 个 tick）。
function createPseudoStream({
    transcribe, debounce = () => false, log = () => {},
    now = () => Date.now(), pageFreshMs = PAGE_FRESH_MS, keepAliveMs = KEEPALIVE_MS,
    releaseMs = RELEASE_MS,
    setTimer = (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
    clearTimer = t => clearTimeout(t),
} = {}) {
    let pending = Buffer.alloc(0);
    let curChunks = [], curLen = 0;
    let curGen = 0;
    let epoch = 0;
    let speechStarted = false;
    let silenceBytes = 0;
    let noiseFloor = 0.01;
    // 慢衰减的长期峰值（半衰期约 50s），只用来给语音门限封顶。
    let peakRms = 0;
    let nextTickBytes = TICK_BYTES;
    let tempInFlight = false;
    let prevTickText = '';
    let tempDisplay = '';
    let pendingFinalDisplay = '';
    let committedLines = [];
    let finalQueue = [];
    let finalInFlight = false;
    let seq = 0, lastText = '', lastAt = 0;
    // 临时诊断（排查「字幕很久才变一页」用，确认原因后删除）。
    let dbgAt = 0, dbgFrame = 0, dbgSpeech = 0, dbgTick = 0, dbgTickRej = 0, dbgFin = 0, dbgPub = 0;
    function dbg(forced) {
        const t = now();
        if (!forced && t - dbgAt < 20000) return;
        if (!dbgAt) { dbgAt = t; return; }
        log('[radio-sub] stat 20s: frame=' + dbgFrame + ' speech=' + dbgSpeech + ' tick=' + dbgTick
            + ' tickRej=' + dbgTickRej + ' fin=' + dbgFin + ' pub=' + dbgPub
            + ' q=' + qLen + ' qms=' + Math.round(qLen / (BYTES_PER_SEC / 1000)) + ' cur=' + curLen + ' noise=' + noiseFloor.toFixed(4)
            + ' peak=' + peakRms.toFixed(3) + ' thr=' + speechThreshold(noiseFloor, peakRms).toFixed(3)
            + ' tempInFlight=' + tempInFlight + ' seq=' + seq);
        dbgAt = t; dbgFrame = dbgSpeech = dbgTick = dbgTickRej = dbgFin = dbgPub = 0;
    }
    // 拍节流（墙钟）：HLS 整段突发先入队，按 1s 音频/1s 墙钟逐拍放出。
    // 拍点由 now() 判定、pump() 驱动；生产里 pump 由 setTimeout 定时调用，测试可直接调 pump()。
    let q = [];                 // 已到达、尚未到点放出的 PCM 片段
    let qLen = 0;
    let lastTickAt = 0;
    let timer = null;
    let timerGen = 0;

    function curBuffer() { return curChunks.length ? Buffer.concat(curChunks) : Buffer.alloc(0); }

    function compose() {
        const lines = committedLines
            .concat(pendingFinalDisplay ? wrapLines(pendingFinalDisplay) : [])
            .concat(tempDisplay ? wrapLines(tempDisplay) : []);
        return lines.slice(-VISIBLE_LINES).join('\n');
    }

    function publish() {
        const text = compose();
        if (!text || text === lastText) return;
        dbgPub++;
        lastText = text;
        seq++;
        lastAt = now();
    }

    // 句内临时行只增不减：每拍都是「整句从头重识别」，模型可能把上一拍已经显示的尾字吞掉，
    // 甚至偶发返回空串。若新结果只是旧文本的缩短（是它的前缀），保留旧文本，避免屏上字
    // 反复消失再出现；中间字符有改写（真纠错）仍换新结果，保持校正能力。
    function mergeTemp(cur, raw) {
        if (!raw) return cur;
        if (raw.length < cur.length && cur.startsWith(raw)) return cur;
        return raw;
    }

    function applyTemp(raw) {
        if (debounce()) {
            const stable = commonPrefix(prevTickText, raw);
            prevTickText = raw;
            tempDisplay = stable;
        } else {
            // 关防抖也记下本次原始结果，中途打开防抖时第一次 tick 就有可比较的上一拍。
            prevTickText = raw;
            tempDisplay = mergeTemp(tempDisplay, raw);
        }
        publish();
    }

    function tryTemp() {
        if (tempInFlight || !speechStarted || curLen < TICK_BYTES || curLen < nextTickBytes) return;
        const pcm = curBuffer(), gen = curGen, ep = epoch;
        // 先占位再发请求：transcribe 的回调可能同步回来（桩/缓存命中），
        // 若回调后才置 tempInFlight=true 会永远卡住后续 tick。
        tempInFlight = true;
        const accepted = transcribe(pcm, (err, out) => {
            tempInFlight = false;
            if (ep !== epoch || gen !== curGen) return;
            if (err) return;
            applyTemp(sanitize(out && out.text));
        });
        if (accepted) {
            dbgTick++;
            nextTickBytes = curLen + TICK_BYTES;
        } else {
            dbgTickRej++;
            tempInFlight = false;
        }
    }

    function tryFinal() {
        if (finalInFlight || !finalQueue.length) return;
        const item = finalQueue[0];
        const ep = epoch;
        finalInFlight = true;
        const accepted = transcribe(item.pcm, (err, out) => {
            finalInFlight = false;
            if (ep !== epoch) return;
            finalQueue.shift();
            const text = err ? '' : sanitize(out && out.text);
            if (err) log('[radio-sub] final stt failed: ' + (err && err.message ? err.message : err));
            // 定稿失败或清洗后为空时不能让整句凭空消失：回退用句内最后一版临时文本兜底，
            // 宁可少一两个字，也不要在屏上留一个洞。
            const keep = text || item.carry;
            if (keep) committedLines = committedLines.concat(wrapLines(keep)).slice(-MAX_COMMITTED_LINES);
            // 后面还有排队的句子时，保留它自己的临时显示，等它定稿回来再清。
            pendingFinalDisplay = finalQueue.length ? finalQueue[0].carry : '';
            publish();
            tryFinal();
        });
        if (!accepted) finalInFlight = false;
        else dbgFin++;
    }

    function boundary() {
        const raw = curBuffer();
        // 句尾静音不算进定稿 PCM（停顿判句界时最多带进来 300ms 静音）。
        const trim = Math.min(silenceBytes, raw.length);
        const pcm = trim > 0 ? raw.subarray(0, raw.length - trim) : raw;
        const hadSpeech = speechStarted;
        const carry = tempDisplay;
        curChunks = []; curLen = 0;
        speechStarted = false; silenceBytes = 0;
        curGen++;
        nextTickBytes = TICK_BYTES;
        prevTickText = '';
        tempDisplay = '';
        if (hadSpeech && pcm.length >= MIN_SENTENCE_BYTES) {
            if (finalQueue.length < MAX_FINAL_QUEUE) {
                finalQueue.push({ pcm, carry });
                pendingFinalDisplay = carry;
                tryFinal();
                return;
            }
            if (carry) committedLines = committedLines.concat(wrapLines(carry)).slice(-MAX_COMMITTED_LINES);
        }
        publish();
    }

    function processFrame(frame) {
        dbgFrame++;
        const rms = frameRms(frame);
        peakRms = Math.max(rms, peakRms * 0.9993);
        const thr = speechThreshold(noiseFloor, peakRms);
        if (rms < thr) noiseFloor = clamp(noiseFloor * 0.97 + rms * 0.03, 0.004, 0.15);
        const isSpeech = rms > thr;
        if (isSpeech) dbgSpeech++;
        if (isSpeech) {
            silenceBytes = 0;
            if (!speechStarted) { speechStarted = true; curGen++; nextTickBytes = TICK_BYTES; }
        } else {
            silenceBytes += FRAME_BYTES;
        }
        if (!speechStarted) return;
        curChunks.push(Buffer.from(frame));
        curLen += frame.length;
        if (silenceBytes >= PAUSE_BYTES) { boundary(); return; }
        if (curLen >= WINDOW_BYTES) { boundary(); return; }
        if (curLen >= nextTickBytes) tryTemp();
        dbg(false);
    }

    // 把排队里的音频放出 need 字节；每次放出后立刻尝试解码当前句前缀。
    function releaseBytes(need) {
        need = Math.min(need, qLen);
        if (need <= 0 || !q.length) return 0;
        let got = 0;
        const take = [];
        while (need > 0 && q.length) {
            const c = q[0];
            if (c.length <= need) { take.push(c); q.shift(); qLen -= c.length; need -= c.length; got += c.length; }
            else { take.push(c.subarray(0, need)); q[0] = c.subarray(need); qLen -= need; got += need; need = 0; }
        }
        if (!got) return 0;
        const chunk = take.length === 1 ? take[0] : Buffer.concat(take);
        feedNow(chunk);
        return got;
    }

    // 起步要「多放一拍」补掉的音频字节数；补完即归零，之后一直按 1:1 跟随播放边。
    let leadPending = 0;
    // 设备上报的缓冲（字节）。-1 = 还没收到（旧服务端/旧固件），退回墙钟 1:1 模式。
    let deviceBufBytes = -1;
    // 刚丢过音频（trimBacklog）后先按 1:1 跟一会再让闭环接管，否则会把断档当成「落后」猛追。
    let syncHoldUntil = 0;

    // 队列积压超上限时丢最旧的一段（丢掉的音频和当前句不连续，半句连同在飞的定稿一起清掉，
    // 免得把两段接成一句）。留下最新的一段，字幕随之回到现场。
    function trimBacklog() {
        if (qLen <= MAX_LAG_BYTES) return;
        let drop = qLen - MAX_LAG_BYTES;
        const ms = Math.round(drop / (BYTES_PER_SEC / 1000));
        while (drop > 0 && q.length) {
            const c = q[0];
            if (c.length <= drop) { q.shift(); qLen -= c.length; drop -= c.length; }
            else { q[0] = c.subarray(drop); qLen -= drop; drop = 0; }
        }
        pending = Buffer.alloc(0);
        curChunks = [];
        curLen = 0;
        nextTickBytes = TICK_BYTES;
        silenceBytes = 0;
        speechStarted = false;
        finalQueue = [];
        curGen++;
        // 丢过一段音频后播放边和识别边已经对不上，先按 1:1 跟 3 秒再让闭环接管。
        syncHoldUntil = now() + 3000;
        log('[radio-sub] lag drop ' + ms + 'ms q=' + qLen);
    }

    // 把「起步领先」的欠账补上（队列暂时不够就留着，下次到音频再补）。
    function releaseLead() {
        if (!leadPending || !qLen) return;
        leadPending -= releaseBytes(leadPending);
    }

    // 墙钟拍点：上一拍在 lastTickAt，下一拍 = lastTickAt + releaseMs。
    // 段尾不足 1s 的零头也占一拍，下一拍仍按墙钟整拍等。
    function schedule() {
        if (timer || !q.length) return;
        const wait = Math.max(0, releaseMs - (now() - lastTickAt));
        timerGen++;
        const gen = timerGen;
        timer = setTimer(() => {
            if (gen !== timerGen) return;
            timer = null;
            pump();
        }, wait);
    }

    // 闭环：按墙钟折算放出量，再用设备上报的缓冲把积压调到目标值。
    // 没到点（或队列空）就重新排下一次定时。
    // 必须按墙钟折算，而不是固定放一拍：定时器总会迟到几十毫秒，固定一拍会让积压越滚越多。
    function pump() {
        if (!q.length) return;
        const elapsed = now() - lastTickAt;
        if (elapsed >= releaseMs - 20) {
            const beats = Math.max(1, Math.floor(elapsed / releaseMs));
            lastTickAt += beats * releaseMs;     // 按整拍推进，避免迟到一点点累积成滞后
            if (now() - lastTickAt > releaseMs * 5) lastTickAt = now();   // 长时间停顿后重新对齐
            const step = RELEASE_BYTES * beats;
            let need = step;
            if (deviceBufBytes >= 0 && now() >= syncHoldUntil) {
                const target = Math.max(0, deviceBufBytes - (SYNC_COMP_MS * BYTES_PER_SEC) / 1000);
                const err = qLen - target;       // >0：字幕落后播放，多放；<0：提前，少放/停一拍
                if (err > step) need += Math.min(err - step, step);
                else if (err < -step) need = 0;
            }
            if (need > 0) releaseBytes(need);
        }
        if (q.length) schedule();
    }

    function feedNow(chunk) {
        if (!chunk || !chunk.length) return;
        const buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        let off = 0;
        while (buf.length - off >= FRAME_BYTES) {
            processFrame(buf.subarray(off, off + FRAME_BYTES));
            off += FRAME_BYTES;
        }
        pending = off < buf.length ? Buffer.from(buf.subarray(off)) : Buffer.alloc(0);
        tryFinal();
    }

    function feed(chunk) {
        if (!chunk || !chunk.length) return;
        // releaseMs<=0 直接处理（测试/关节流）；否则先入队，按墙钟拍点放出。
        if (releaseMs <= 0) { feedNow(chunk); return; }
        q.push(Buffer.from(chunk)); qLen += chunk.length;
        trimBacklog();
        if (!lastTickAt) {
            lastTickAt = now();
            releaseBytes(Math.min(RELEASE_BYTES, qLen));
            // 闭环已经接管时不用一次性提前量：提前量会立刻被控制器判断成「提前」再压回去，
            // 画面先跳一下又回来，没有意义。
            if (deviceBufBytes < 0) {
                // 起步多放一拍：一拍识别 + 设备 1.2s 轮询会给字幕带来 ~1s 的固定延后，
                // 而播放端本来就预缓冲了好几秒音频，这里先多消费 1s，字幕时间线就恒定领先
                // 播放边 1s，把延后抵掉。队列暂时不够就先欠着，等音频到了再补。
                leadPending = RELEASE_BYTES;
                releaseLead();
            }
        } else {
            releaseLead();
        }
        if (q.length) schedule();
    }

    // 设备在 music/pending 里上报的缓冲毫秒数（已收到、还没播）。非法值忽略，保持上一份。
    function setDeviceBufferedMs(ms) {
        const v = Number(ms);
        if (!Number.isFinite(v) || v < 0) return;
        const first = deviceBufBytes < 0;
        deviceBufBytes = Math.min(v, 15000) * BYTES_PER_SEC / 1000;
        if (first) {
            // 闭环第一次接管：丢掉一次性提前量，避免上来就多放 1s 又被控制器拉回，画面先跳一下。
            leadPending = 0;
            syncHoldUntil = now() + 1000;
        }
    }

    function latest() {
        if (!lastText) return null;
        const t = now();
        if (t - lastAt >= pageFreshMs) return null;
        // 保活：文本没变也周期性递增 seq（页面内容照旧），让固件把字幕页续到下一个 15s。
        // 多台设备轮询同一页只会命中一次——lastAt 同时被推进。
        if (t - lastAt >= keepAliveMs) { seq++; lastAt = t; }
        return { seq, text: lastText };
    }

    function reset() {
        epoch++;
        timerGen++;
        if (timer) { clearTimer(timer); timer = null; }
        pending = Buffer.alloc(0); curChunks = []; curLen = 0; curGen++;
        speechStarted = false; silenceBytes = 0; noiseFloor = 0.01; nextTickBytes = TICK_BYTES;
        tempInFlight = false; prevTickText = ''; tempDisplay = ''; pendingFinalDisplay = '';
        committedLines = []; finalQueue = []; finalInFlight = false;
        q = []; qLen = 0; lastTickAt = 0; leadPending = 0;
        deviceBufBytes = -1; syncHoldUntil = 0;
        seq = 0; lastText = ''; lastAt = 0;
    }

    return { feed, latest, reset, pump, setDeviceBufferedMs, get queuedBytes() { return qLen; } };
}

function buildWav(pcm, sampleRate = SAMPLE_RATE) {
    const head = Buffer.alloc(44);
    head.write('RIFF', 0);
    head.writeUInt32LE(36 + pcm.length, 4);
    head.write('WAVE', 8);
    head.write('fmt ', 12);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20);                 // PCM
    head.writeUInt16LE(1, 22);                 // mono
    head.writeUInt32LE(sampleRate, 24);
    head.writeUInt32LE(sampleRate * 2, 28);
    head.writeUInt16LE(2, 32);
    head.writeUInt16LE(16, 34);
    head.write('data', 36);
    head.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([head, pcm]);
}

function postWav(url, wav, timeoutMs, cb) {
    // 只允许回调一次：这个请求占着一个全局并发名额（createSubtitleEngine 的 active），
    // 回调漏掉或重复都会让字幕整条链路停摆（曾出现在线上：进程重启前再也不更新）。
    let done = false, guard = null;
    const finish = (err, out) => {
        if (done) return;
        done = true;
        if (guard) { clearTimeout(guard); guard = null; }
        cb(err, out);
    };
    let u;
    try { u = new URL(String(url || '')); } catch (_) { finish(new Error('字幕识别地址无效')); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav', 'Content-Length': wav.length },
        timeout: timeoutMs,
    }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', c => { if (body.length < 65536) body += c; });
        res.on('aborted', () => finish(new Error('字幕识别中断')));
        res.on('error', e => finish(e));
        res.on('end', () => {
            if (res.statusCode !== 200) { finish(new Error('字幕识别 HTTP ' + res.statusCode)); return; }
            try {
                const out = JSON.parse(body);
                if (!out || out.ok === false) { finish(new Error('字幕识别失败')); return; }
                finish(null, out);
            } catch (e) { finish(new Error('字幕识别返回无法解析')); }
        });
    });
    // socket 上的 timeout 只统计「完全没有数据」，对方一直滴数据时永不触发；
    // 再加一道墙钟兜底，保证名额一定被释放。
    guard = setTimeout(() => {
        try { req.destroy(); } catch (_) {}
        finish(new Error('字幕识别超时'));
    }, timeoutMs + 1000);
    if (guard.unref) guard.unref();
    req.on('timeout', () => req.destroy(new Error('字幕识别超时')));
    req.on('error', e => finish(e));
    req.end(wav);
}

// 每个电台会话一个 tap：ffmpeg 把已转码的 MP3 解成 16k PCM 交给 onChunk；
// transcribe 是全局并发受限的 STT 请求入口（返回 false 表示当前忙/关闭，调用方下个 tick 再试）。
function createSubtitleEngine({
    ffmpegBin = 'ffmpeg', ffmpegEnv, sttUrl = () => '', enabled = () => true,
    spawnFn = spawn, log = () => {}, maxActive = MAX_ACTIVE,
} = {}) {
    let active = 0;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'mp3',
        '-probesize', '32768', '-analyzeduration', '0', '-i', 'pipe:0',
        '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1'];

    function transcribe(pcm, cb) {
        if (!enabled() || active >= maxActive) return false;
        const url = String(sttUrl() || '').trim();
        if (!url) return false;
        active++;
        postWav(url, buildWav(pcm), 15000, (err, out) => {
            active--;
            if (err) log('[radio-sub] stt failed: ' + err.message);
            cb(err, out);
        });
        return true;
    }

    function createTap(onChunk) {
        let child = null, stopping = false, lastFail = 0;
        function start() {
            if (child || !enabled()) return;
            if (Date.now() - lastFail < 3000) return;
            let c;
            try {
                c = spawnFn(ffmpegBin, args, { env: ffmpegEnv, stdio: ['pipe', 'pipe', 'pipe'] });
            } catch (e) { lastFail = Date.now(); log('[radio-sub] spawn failed: ' + e.message); return; }
            child = c; stopping = false;
            // 保留一小段 stderr：旁路 ffmpeg 异常退出时能直接看到原因，避免静默重试。
            let errTail = '';
            if (c.stderr) c.stderr.on('data', d => { errTail = (errTail + d).slice(-300); });
            log('[radio-sub] tap start pid=' + (c.pid || '?'));
            c.stdout.on('data', chunk => { if (child === c && !stopping && chunk && chunk.length) onChunk(chunk); });
            const done = () => {
                if (child !== c) return;
                child = null;
                if (!stopping) {
                    lastFail = Date.now();
                    log('[radio-sub] tap exit' + (c.exitCode != null ? ' code=' + c.exitCode : '') + (errTail.trim() ? ' stderr=' + errTail.trim() : ''));
                }
            };
            c.on('error', () => { lastFail = Date.now(); done(); });
            c.on('close', done);
        }
        function stop() {
            stopping = true;
            const c = child; child = null;
            if (c) { try { c.stdin.end(); } catch (_) {} try { c.kill('SIGTERM'); } catch (_) {} }
        }
        return {
            get running() { return !!child; },
            start,
            stop,
            feed(buf) {
                if (!enabled()) { stop(); return; }
                if (!child) start();
                if (!child || !child.stdin) return;
                // ffmpeg 解码远快于实时；真积压到 512KB 说明进程异常，丢弃这段避免内存上涨。
                if (child.stdin.writableLength > 512 * 1024) return;
                try { child.stdin.write(buf); } catch (_) { lastFail = Date.now(); stop(); }
            },
        };
    }
    return { createTap, transcribe };
}

module.exports = {
    sanitize, wrapLines, paginate, commonPrefix, frameRms, speechThreshold, buildWav, postWav,
    createPseudoStream, createSubtitleEngine,
    TICK_BYTES, WINDOW_BYTES, PAUSE_BYTES, PAGE_FRESH_MS, KEEPALIVE_MS, FRAME_BYTES, RELEASE_BYTES, RELEASE_MS,
};
