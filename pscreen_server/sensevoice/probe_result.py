#!/usr/bin/env python3
import sherpa_onnx, numpy as np, wave, sys

MDIR = "/home/honghao/services/sensevoice/models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"
p = sys.argv[1] if len(sys.argv) > 1 else "/tmp/yue_sample.wav"

for lang in ["", "auto"]:
    try:
        rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=MDIR + "/model.int8.onnx", tokens=MDIR + "/tokens.txt",
            language=lang, use_itn=True, num_threads=2)
    except Exception as e:
        print("init lang=%r FAIL: %s" % (lang, e))
        continue
    wf = wave.open(p, "rb")
    x = np.frombuffer(wf.readframes(wf.getnframes()), dtype="<i2").astype(np.float32) / 32768
    s = rec.create_stream()
    s.accept_waveform(wf.getframerate(), x)
    rec.decode_stream(s)
    r = s.result
    print("=== lang param=%r ===" % lang)
    print("text       :", repr(r.text))
    print("language   :", repr(getattr(r, "language", "<no attr>")))
    print("emotion    :", repr(getattr(r, "emotion", "<no attr>")))
    print("event      :", repr(getattr(r, "event", "<no attr>")))
    print("attrs      :", [a for a in dir(r) if not a.startswith("_")])
