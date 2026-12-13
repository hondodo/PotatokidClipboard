#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
批量对照测试：把生产机的真实提问 wav 喂给本地 SenseVoice STT 服务，
和 Azure 的识别文本并排输出，评估粤语/普通话识别率。

用法：
  python3 batch_compare.py samples.json
samples.json 为数组：
  [{"wav":"/path/x.wav","azure":"探我211定天。","azureLang":"zh-HK"}, ...]
输出：每条 azure vs sensevoice 文本 + 语种，以及简单统计。
"""
import json
import sys
import time
import urllib.request

STT_URL = "http://127.0.0.1:8765/transcribe"


def transcribe(path):
    with open(path, "rb") as f:
        data = f.read()
    req = urllib.request.Request(STT_URL, data=data, method="POST")
    req.add_header("Content-Type", "audio/wav")
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    samples = json.load(open(sys.argv[1], encoding="utf-8"))
    base = sys.argv[2] if len(sys.argv) > 2 else ""
    rows = []
    t0 = time.time()
    for i, s in enumerate(samples):
        wav = base + s["wav"]
        try:
            r = transcribe(wav)
            rows.append({
                "file": s["wav"],
                "azureLang": s.get("azureLang", ""),
                "azure": s.get("azure", ""),
                "sv": r.get("text", ""),
                "svLang": r.get("lang", ""),
                "ms": r.get("elapsed_ms", 0),
                "ok": r.get("ok", False),
            })
            print("[%d/%d] %s" % (i + 1, len(samples), s["wav"]), flush=True)
        except Exception as e:  # noqa: BLE001
            rows.append({"file": s["wav"], "error": "%s: %s" % (type(e).__name__, e)})
            print("[%d/%d] ERROR %s" % (i + 1, len(samples), s["wav"]), flush=True)

    print("\n================ 对照结果 ================")
    for r in rows:
        if "error" in r:
            print("ERR  %s | %s" % (r["file"], r["error"]))
            continue
        flag = "" if r["svLang"] == r["azureLang"] else "  <lang differed>"
        print("FILE %s  [%s -> %s] %dms%s" % (
            r["file"], r["azureLang"], r["svLang"], r["ms"], flag))
        print("  AZ : %s" % r["azure"])
        print("  SV : %s" % r["sv"])

    ok = [r for r in rows if r.get("ok")]
    lang_match = sum(1 for r in ok if r["svLang"] == r["azureLang"])
    avg_ms = sum(r["ms"] for r in ok) / len(ok) if ok else 0
    print("\n================ 统计 ================")
    print("样本: %d | 成功识别: %d | 语种一致: %d/%d | 平均耗时: %dms | 总耗时: %ds" % (
        len(rows), len(ok), lang_match, len(ok), avg_ms, int(time.time() - t0)))

    json.dump(rows, open(sys.argv[1].replace(".json", "_result.json"), "w", encoding="utf-8"),
              ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
