#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SenseVoice 本地 STT 服务（基于 sherpa-onnx，纯 CPU，int8 量化模型）。

接口：
  GET  /health      -> {ok, engine, model, num_threads}
  POST /transcribe  -> body: 16k mono PCM16 WAV 二进制
                       -> {ok, text, lang, raw_text, elapsed_ms, engine}

lang 取值：zh-CN / zh-HK(yue) / en / ja / ko / 空（未识别到语种标签时）
SenseVoice 会在文本里输出 <|zh|><|NEUTRAL|><|Speech|> 这类标签，本服务解析出
语种后从返回文本中剥离，只留正文，和 Azure STT 的返回形态对齐。

部署在备份机 100.83.142.107，systemd 常驻：sensevoice-stt.service
"""
import io
import json
import re
import sys
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import sherpa_onnx

MODEL_DIR = "/home/honghao/services/sensevoice/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"
MODEL_FILE = MODEL_DIR + "/model.int8.onnx"
TOKENS_FILE = MODEL_DIR + "/tokens.txt"
NUM_THREADS = 2
HOST = "0.0.0.0"
PORT = 8765

# SenseVoice 语种标签 -> 项目内 lang 代码
LANG_MAP = {
    "zh": "zh-CN",
    "yue": "zh-HK",
    "zh-hk": "zh-HK",
    "en": "en",
    "ja": "ja",
    "ko": "ko",
}
# 所有 <|xxx|> 标签（语种/情感/事件），统一从正文剥离
TAG_RE = re.compile(r"<\|[^|]*\|>")
LANG_TAG_RE = re.compile(r"<\|(zh|yue|zh-hk|en|ja|ko)\|>", re.I)


def build_recognizer():
    """构造 SenseVoice 离线识别器。language 留空 = 自动检测语种。

    sherpa-onnx 2.x 用工厂方法 from_sense_voice，不再走通用 OfflineRecognizer(config=)。
    """
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=MODEL_FILE,
        tokens=TOKENS_FILE,
        language="",     # 自动语种检测，保留粤语
        use_itn=True,    # 逆文本规范化：数字/标点更接近书面，便于对照
        num_threads=NUM_THREADS,
        debug=False,
    )


recognizer = None


def wav_to_samples(data):
    """16k mono PCM16 WAV 字节 -> float32 numpy 数组。"""
    with wave.open(io.BytesIO(data), "rb") as wf:
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        sr = wf.getframerate()
        frames = wf.readframes(wf.getnframes())
    if ch != 1:
        raise ValueError("仅支持单声道，实际 %d 声道" % ch)
    if sw != 2:
        raise ValueError("仅支持 PCM16，实际采样宽度 %d" % sw)
    samples = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
    return sr, samples


def recognize(data):
    global recognizer
    t0 = time.time()
    sr, samples = wav_to_samples(data)
    # SenseVoice 固定 16k，若采样率不符，做最简单的最近邻重采样兜底
    if sr != 16000:
        n = int(len(samples) * 16000.0 / sr)
        if n > 0:
            idx = (np.arange(n) * sr / 16000.0).astype(np.int64)
            idx = np.clip(idx, 0, len(samples) - 1)
            samples = samples[idx]
            sr = 16000
    stream = recognizer.create_stream()
    stream.accept_waveform(sr, samples)
    recognizer.decode_stream(stream)
    result = stream.result
    raw = result.text or ""

    # 语种在独立的 result.lang 属性里，形如 "<|yue|>" / "<|zh|>"
    lang = ""
    lang_raw = getattr(result, "lang", "") or ""
    m = LANG_TAG_RE.search(lang_raw) or LANG_TAG_RE.search(raw)
    if m:
        lang = LANG_MAP.get(m.group(1).lower(), "")
    # text 里一般已无标签，但保留剥离逻辑兜底
    text = TAG_RE.sub("", raw).strip()
    if text.lower() in ("nospeech", ""):
        text = ""
    return {
        "ok": bool(text),
        "text": text,
        "lang": lang,
        "lang_raw": lang_raw,
        "elapsed_ms": int((time.time() - t0) * 1000),
        "engine": "sensevoice-int8",
    }


class Handler(BaseHTTPRequestHandler):
    def _json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.split("?")[0] == "/health":
            self._json({
                "ok": recognizer is not None,
                "engine": "sensevoice-int8",
                "model": MODEL_FILE,
                "num_threads": NUM_THREADS,
            })
        else:
            self._json({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        if self.path.split("?")[0] != "/transcribe":
            self._json({"ok": False, "error": "not found"}, 404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._json({"ok": False, "error": "bad Content-Length"}, 400)
            return
        if length <= 0 or length > 40 * 1024 * 1024:
            self._json({"ok": False, "error": "empty or too large body"}, 400)
            return
        data = self.rfile.read(length)
        try:
            self._json(recognize(data))
        except Exception as e:  # noqa: BLE001 - 服务需吞掉异常返回给调用方
            self._json({"ok": False, "error": "%s: %s" % (type(e).__name__, e)}, 500)

    def log_message(self, fmt, *args):
        # 保留访问日志到 stderr（systemd journal），但去掉默认的冗长格式
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))


def main():
    global recognizer
    print("loading SenseVoice model: %s" % MODEL_FILE, flush=True)
    recognizer = build_recognizer()
    print("model loaded, listening on %s:%d" % (HOST, PORT), flush=True)
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
