"""Keeps the Kazakh voice (Piper) loaded, so each sentence takes ~0.3 s instead of ~4 s.

Started by server.py with the Python of tts/venv (where piper-tts is installed).
Protocol, one JSON object per line: in  {"text": "...", "out": "/path/file.wav"}
                                    out {"ok": true} or {"ok": false, "error": "..."}
"""
import json
import sys
import wave

from piper import PiperVoice

voice = PiperVoice.load(sys.argv[1])
print(json.dumps({"ok": True, "ready": True}), flush=True)

for line in sys.stdin:
    try:
        job = json.loads(line)
        with wave.open(job["out"], "wb") as w:
            voice.synthesize_wav(job["text"], w)
        print(json.dumps({"ok": True}), flush=True)
    except Exception as e:  # keep running; the server falls back for this one sentence
        print(json.dumps({"ok": False, "error": str(e)[:300]}), flush=True)
