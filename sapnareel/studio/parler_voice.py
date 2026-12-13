#!/usr/bin/env python3
"""KahaniTV Studio voice server: Indic Parler-TTS (AI4Bharat, Apache-2.0), a warm human Hindi voice.

  python3 parler_voice.py [--port 8765]      # loads the model once, then:
  POST /  {"text": "...", "desc": "Divya speaks slowly ..."}  ->  audio/wav (24 kHz mono)

film.mjs uses it when PARLER_URL is set. Each sentence is spoken on its own (the model rushes long text),
with a breath of silence after it, so the reading sounds like someone telling a story, not reading it off a page.
"""
import io
import json
import re
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

import numpy as np
import soundfile as sf
import torch
from parler_tts import ParlerTTSForConditionalGeneration
from transformers import AutoTokenizer

MODEL = "naklitechie/indic-parler-tts"  # an ungated copy of ai4bharat/indic-parler-tts (Apache-2.0)
NARRATOR = ("Divya speaks very slowly and softly, like an emotional storyteller narrating a heartfelt story, with a warm, "
            "gentle, slightly sad tone and natural pauses, very expressive, very close to the microphone, very clear audio "
            "with no background noise.")
OUT_SR = 24000

torch.set_num_threads(max(1, torch.get_num_threads()))
model = ParlerTTSForConditionalGeneration.from_pretrained(MODEL).eval()
tok = AutoTokenizer.from_pretrained(MODEL)
dtok = AutoTokenizer.from_pretrained(model.config.text_encoder._name_or_path)
SR = model.config.sampling_rate


def say(text, desc):
    parts = [p.strip() for p in re.split(r"(?<=[।!?.])\s+|(?<=,)\s+", text) if re.search(r"\w", p)]
    d = dtok(desc or NARRATOR, return_tensors="pt")
    out = []
    for p in parts:
        torch.manual_seed(7)  # the same voice for every line
        q = tok(p, return_tensors="pt")
        with torch.no_grad():
            a = model.generate(input_ids=d.input_ids, attention_mask=d.attention_mask,
                               prompt_input_ids=q.input_ids, prompt_attention_mask=q.attention_mask)
        a = a.cpu().numpy().squeeze().astype(np.float32)
        a = a / max(1e-3, np.abs(a).max()) * 0.9
        out += [a, np.zeros(int(SR * (0.25 if p.endswith(",") else 0.5)), np.float32)]
    audio = np.concatenate(out[:-1]) if out else np.zeros(SR // 2, np.float32)
    # to 24 kHz like the other voices
    n = int(len(audio) * OUT_SR / SR)
    audio = np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio).astype(np.float32)
    buf = io.BytesIO()
    sf.write(buf, audio, OUT_SR, format="WAV", subtype="PCM_16")
    return buf.getvalue()


class H(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        try:
            wav = say(body["text"], body.get("desc"))
        except Exception as err:  # noqa: BLE001
            self.send_response(500)
            self.end_headers()
            self.wfile.write(str(err).encode())
            return
        self.send_response(200)
        self.send_header("content-type", "audio/wav")
        self.send_header("content-length", str(len(wav)))
        self.end_headers()
        self.wfile.write(wav)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    port = int(sys.argv[sys.argv.index("--port") + 1]) if "--port" in sys.argv else 8765
    print("parler voice ready on", port, flush=True)
    HTTPServer(("127.0.0.1", port), H).serve_forever()
