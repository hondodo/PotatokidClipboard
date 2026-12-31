'use strict';
// IMA ADPCM 4-bit，16kHz mono，每帧 160 样本 = 10ms。
// 帧格式（83B）：[0..1] int16LE 起始 predictor，[2] uint8 起始 stepIndex，[3..82] 80B nibble（低四位在前）。
// 编码跨帧保持预测器/步长以获得连续状态音质（~22dB SNR），但每帧把起始状态写进帧头，
// 解码器只依赖本帧：链路重连、丢帧、补静音都不会让状态错位产生爆音。
// 全 0 的 83 字节帧（pred=0, idx=0, nibble 全 0）解码恒为全 0 PCM，SILENCE_FRAME 即全零帧。
// 固件 potatokid_esp.ino 中的 callTalkAdpcmEncodeFrame / DecodeFrame 与本实现逐位一致。
const STEP_TABLE = new Int32Array([
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
    34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
    157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658,
    724, 796, 876, 963, 1059, 1165, 1281, 1409, 1550, 1705, 1876, 2063, 2269, 2496, 2744, 3019,
    3321, 3653, 4018, 4420, 4862, 5349, 5885, 6474, 7122, 7834, 8617, 9480, 10430, 11474, 12622, 13884,
    15272, 16800, 18480, 20328, 22362, 24602, 27062, 29768, 32748,
]);
const INDEX_TABLE = new Int8Array([-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]);

const FRAME_SAMPLES = 160;
const FRAME_PCM_BYTES = FRAME_SAMPLES * 2;   // 320
const FRAME_ADPCM_BYTES = FRAME_SAMPLES / 2; // 80
const FRAME_HEADER_BYTES = 3;
const FRAME_WIRE_BYTES = FRAME_HEADER_BYTES + FRAME_ADPCM_BYTES; // 83
const BYTES_PER_MS = FRAME_WIRE_BYTES / 10;  // 8.3

function clamp16(v) {
    return v > 32767 ? 32767 : (v < -32768 ? -32768 : v);
}

// state = { pred, idx }，会被更新到本帧结束状态；返回 83B 帧
function encodeFrame(pcm, pcmOffset, state) {
    const st = state || { pred: 0, idx: 0 };
    const out = Buffer.alloc(FRAME_WIRE_BYTES);
    let pred = st.pred, idx = st.idx;
    out.writeInt16LE(pred, 0);
    out[2] = idx;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
        const s = clamp16(pcm.readInt16LE(pcmOffset + i * 2));
        const step = STEP_TABLE[idx];
        let diff = s - pred;
        let nib = 0;
        if (diff < 0) { nib = 8; diff = -diff; }
        if (diff >= step) { nib |= 4; diff -= step; }
        if (diff >= (step >> 1)) { nib |= 2; diff -= step >> 1; }
        if (diff >= (step >> 2)) { nib |= 1; }
        let delta = step >> 3;
        if (nib & 1) delta += step >> 2;
        if (nib & 2) delta += step >> 1;
        if (nib & 4) delta += step;
        pred = clamp16(pred + ((nib & 8) ? -delta : delta));
        idx += INDEX_TABLE[nib];
        idx = idx < 0 ? 0 : (idx > 88 ? 88 : idx);
        const pos = FRAME_HEADER_BYTES + (i >> 1);
        if ((i & 1) === 0) out[pos] = nib;
        else out[pos] |= nib << 4;
    }
    st.pred = pred; st.idx = idx;
    return out;
}

// 只依赖本帧头，无跨帧状态；返回 320B PCM
function decodeFrame(frame, out = Buffer.alloc(FRAME_PCM_BYTES), frameOffset = 0) {
    let pred = frame.readInt16LE(frameOffset);
    let idx = frame[frameOffset + 2];
    if (idx > 88) idx = 88;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
        const b = frame[frameOffset + FRAME_HEADER_BYTES + (i >> 1)];
        const nib = (i & 1) === 0 ? (b & 15) : (b >> 4);
        const step = STEP_TABLE[idx];
        let delta = step >> 3;
        if (nib & 1) delta += step >> 2;
        if (nib & 2) delta += step >> 1;
        if (nib & 4) delta += step;
        pred = clamp16(pred + ((nib & 8) ? -delta : delta));
        out.writeInt16LE(pred, i * 2);
        idx += INDEX_TABLE[nib];
        idx = idx < 0 ? 0 : (idx > 88 ? 88 : idx);
    }
    return out;
}

// 把任意长度 PCM 编成整帧列表，尾不足一帧不输出
function encodeFrames(pcm, state) {
    const st = state || { pred: 0, idx: 0 };
    const frames = [];
    for (let off = 0; off + FRAME_PCM_BYTES <= pcm.length; off += FRAME_PCM_BYTES) {
        frames.push(encodeFrame(pcm, off, st));
    }
    return frames;
}

const SILENCE_FRAME = Buffer.alloc(FRAME_WIRE_BYTES);

module.exports = {
    STEP_TABLE, INDEX_TABLE,
    FRAME_SAMPLES, FRAME_PCM_BYTES, FRAME_ADPCM_BYTES, FRAME_HEADER_BYTES, FRAME_WIRE_BYTES, BYTES_PER_MS,
    SILENCE_FRAME, encodeFrame, decodeFrame, encodeFrames,
};
