#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
模拟流式 STT 评估（只读，不碰固件/生产/线上配置）。

用真实提问 wav 按 500ms 步长切片，模拟「说话期间每 0.5s 把当前这句整段重解码一次」，
观察三件事：
  1. 临时文字每 0.5s 变成什么、相对上一次有无回改；
  2. 首字出现的延迟；
  3. 累积解码耗时随句子变长的增长（判断周期重解码在备份机扛不扛得住）。

数据源：备份机 datas/admin/ai_reply/question/<history-id>.wav + history.json
服务  ：本地 SenseVoice HTTP 127.0.0.1:8765/transcribe（不新建识别器，复用常驻服务）

用法：
  python3 eval_pseudo_stream.py                 # 自动挑 12 条（覆盖语种/长短）
  python3 eval_pseudo_stream.py id1 id2 ...     # 指定 history id
  python3 eval_pseudo_stream.py --step 300 ...  # 自定义步长(ms)，默认 500
"""
import io
import json
import sys
import time
import urllib.request
import wave
from pathlib import Path

STT_URL = "http://127.0.0.1:8765/transcribe"
BASE = Path("/home/honghao/services/tools/datas/admin/ai_reply")
QUESTION_DIR = BASE / "question"
HISTORY = BASE / "history.json"
PUNCT = "，。！？、,.!?;；:： \t"


def transcribe(data):
    req = urllib.request.Request(STT_URL, data=data, method="POST")
    req.add_header("Content-Type", "audio/wav")
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def read_wav(path):
    with wave.open(str(path), "rb") as w:
        if w.getnchannels() != 1 or w.getsampwidth() != 2:
            raise ValueError("need 16k mono PCM16")
        rate = w.getframerate()
        pcm = w.readframes(w.getnframes())
    return pcm, rate


def wav_of_prefix(pcm, rate, samples):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm[: samples * 2])
    return buf.getvalue()


def norm(s):
    return "".join(c for c in s if c not in PUNCT)


def is_prefix(old, new):
    """new 是否以 old 为前缀（去标点后比较）；用于判断临时文字是否「回改」。"""
    a, b = norm(old), norm(new)
    return b.startswith(a)


def pick_auto(hist, limit=12):
    """按 语种 x 短中长 分桶，每桶取中位长度的一条，覆盖全面且数量可控。"""
    rows = []
    for h in hist:
        p = QUESTION_DIR / (h["id"] + ".wav")
        if not p.exists():
            continue
        try:
            pcm, rate = read_wav(p)
        except Exception:
            continue
        dur = (len(pcm) // 2) / rate
        if not (2.0 <= dur <= 9.0):
            continue
        lang = h.get("sttLang") or h.get("lang") or "?"
        rows.append({"id": h["id"], "lang": lang, "dur": dur,
                     "ref": h.get("question", "")})

    buckets = {}
    for r in rows:
        bucket = (r["lang"], "short" if r["dur"] < 3.5 else
                  "mid" if r["dur"] < 6.0 else "long")
        buckets.setdefault(bucket, []).append(r)
    picked = []
    for key in sorted(buckets):
        v = sorted(buckets[key], key=lambda x: x["dur"])
        picked.append(v[len(v) // 2])
    # 若桶数不足 limit，再按长度均匀补几条
    if len(picked) < limit:
        rest = sorted(rows, key=lambda x: x["dur"])
        for r in rest:
            if r in picked:
                continue
            picked.append(r)
            if len(picked) >= limit:
                break
    return sorted(picked, key=lambda x: (x["lang"], x["dur"]))


def evaluate(sample, step_ms):
    p = QUESTION_DIR / (sample["id"] + ".wav")
    pcm, rate = read_wav(p)
    total_samples = len(pcm) // 2
    dur_ms = int(total_samples / rate * 1000)

    steps = list(range(step_ms, dur_ms, step_ms))
    if not steps or steps[-1] < dur_ms - step_ms // 2:
        steps.append(dur_ms)

    out = []
    wall0 = time.time()
    for t in steps:
        n = min(total_samples, int(rate * t / 1000))
        r = transcribe(wav_of_prefix(pcm, rate, n))
        out.append({"t": t, "text": r.get("text", ""), "lang": r.get("lang", ""),
                    "ms": r.get("elapsed_ms", 0), "ok": r.get("ok", False)})
    wall_ms = int((time.time() - wall0) * 1000)

    final = out[-1]["text"]
    first_text = next((o for o in out if norm(o["text"])), None)
    first_ms = first_text["t"] if first_text else -1
    backoffs = 0
    prev = ""
    for o in out:
        if prev and o["text"] and not is_prefix(prev, o["text"]):
            backoffs += 1
        if o["text"]:
            prev = o["text"]
    return {"sample": sample, "dur_ms": dur_ms, "steps": out,
            "final": final, "first_ms": first_ms, "backoffs": backoffs,
            "sum_decode_ms": sum(o["ms"] for o in out), "wall_ms": wall_ms}


def main():
    step_ms = 500
    args = sys.argv[1:]
    if args and args[0] == "--step":
        step_ms = int(args[1])
        args = args[2:]
    hist = json.loads(HISTORY.read_text(encoding="utf-8"))
    by_id = {h["id"]: h for h in hist}
    if args:
        samples = []
        for hid in args:
            h = by_id.get(hid)
            p = QUESTION_DIR / (hid + ".wav")
            if not h or not p.exists():
                print("skip (no wav/history):", hid)
                continue
            samples.append({"id": hid, "lang": h.get("sttLang") or h.get("lang") or "?",
                            "dur": 0, "ref": h.get("question", "")})
    else:
        samples = pick_auto(hist)

    results = []
    print("step=%dms  samples=%d\n" % (step_ms, len(samples)), flush=True)
    for i, s in enumerate(samples):
        try:
            r = evaluate(s, step_ms)
        except Exception as e:
            print("[%d/%d] ERROR %s: %s" % (i + 1, len(samples), s["id"], e), flush=True)
            continue
        results.append(r)
        print("========== [%d/%d] %s [%s] %.2fs ==========" % (
            i + 1, len(samples), s["id"], s["lang"], r["dur_ms"] / 1000), flush=True)
        print("ref (当时STT): %s" % s["ref"], flush=True)
        for o in r["steps"]:
            mark = "FINAL" if o["t"] == r["dur_ms"] else "     "
            print("  %s t=%4dms dec=%4dms | %s" % (
                mark, o["t"], o["ms"], o["text"] or "(空)"), flush=True)
        print("  -> 首字=%dms 回改=%d 累计解码=%dms 墙钟=%dms\n" % (
            r["first_ms"], r["backoffs"], r["sum_decode_ms"], r["wall_ms"]), flush=True)

    if results:
        print("================ 汇总 ================", flush=True)
        firsts = [r["first_ms"] for r in results if r["first_ms"] > 0]
        print("样本: %d" % len(results))
        print("首字延迟: 平均 %dms / 中位 %dms / 最慢 %dms" % (
            sum(firsts) // len(firsts), sorted(firsts)[len(firsts) // 2], max(firsts)))
        print("回改次数: 平均 %.1f / 最多 %d" % (
            sum(r["backoffs"] for r in results) / len(results),
            max(r["backoffs"] for r in results)))
        print("累计解码耗时: 平均 %dms / 最大 %dms" % (
            sum(r["sum_decode_ms"] for r in results) // len(results),
            max(r["sum_decode_ms"] for r in results)))
        print("墙钟: 平均 %dms / 最大 %dms" % (
            sum(r["wall_ms"] for r in results) // len(results),
            max(r["wall_ms"] for r in results)))
        by_lang = {}
        for r in results:
            by_lang.setdefault(r["sample"]["lang"], []).append(r)
        for lang, rr in by_lang.items():
            print("  [%s] n=%d 首字均值=%dms 回改均值=%.1f" % (
                lang, len(rr),
                sum(x["first_ms"] for x in rr if x["first_ms"] > 0) /
                max(1, sum(1 for x in rr if x["first_ms"] > 0)),
                sum(x["backoffs"] for x in rr) / len(rr)))

    out = Path("/home/honghao/services/sensevoice/eval_pseudo_stream_result.json")
    json.dump(results, open(str(out), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print("\nresult ->", out, flush=True)


if __name__ == "__main__":
    main()
