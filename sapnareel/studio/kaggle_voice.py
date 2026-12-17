# KahaniTV Studio voices on a free Kaggle GPU: Indic Parler-TTS (AI4Bharat, Apache-2.0).
# kaggle.mjs voice fills in JOB: scenes [{name, parts: [{text, desc}]}]; each scene becomes /kaggle/working/<name>.wav
# (24 kHz). Every sentence is spoken on its own with a breath after it, and a scene's parts (narrator, then a
# character's line) are joined with a short pause, like film.mjs does.
import json, os, re, subprocess, sys, time
JOB = json.loads(os.environ.get("KAHANITV_JOB") or "__JOB__")
LOCAL = bool(os.environ.get("VOICE_OUT"))
if not LOCAL: subprocess.run([sys.executable, "-m", "pip", "install", "-q", "git+https://github.com/huggingface/parler-tts.git"], check=True)
# parler-tts pulls an old protobuf that the newer sentencepiece cannot import; upgrade it on its own.
if not LOCAL: subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U", "--no-deps", "protobuf>=5.29"], check=True)
import numpy as np, soundfile as sf, torch
from parler_tts import ParlerTTSForConditionalGeneration
from transformers import AutoTokenizer
t0 = time.time()
M = "ai4bharat/indic-parler-tts" if os.environ.get("HF_TOKEN") else "naklitechie/indic-parler-tts"
dev = "cuda:0" if torch.cuda.is_available() else "cpu"
model = ParlerTTSForConditionalGeneration.from_pretrained(M).to(dev).eval()
tok = AutoTokenizer.from_pretrained(M); dtok = AutoTokenizer.from_pretrained(model.config.text_encoder._name_or_path)
SR, OUT = model.config.sampling_rate, 24000
def say(text, desc):
    parts = [p.strip() for p in re.split(r"(?<=[।!?.])\s+|(?<=,)\s+", text) if re.search(r"\w", p)]
    d = dtok(desc, return_tensors="pt").to(dev); out = []
    for p in parts:
        q = tok(p, return_tensors="pt").to(dev)
        # The model now and then returns (almost) no audio for a short sentence: try other seeds, then skip it.
        for t in range(4):
            torch.manual_seed(JOB.get("seed", 7) + 101 * t)
            with torch.no_grad():
                a = model.generate(input_ids=d.input_ids, attention_mask=d.attention_mask, prompt_input_ids=q.input_ids, prompt_attention_mask=q.attention_mask)
            a = np.atleast_1d(a.cpu().float().numpy().squeeze())
            if len(a) > SR * 0.3: break
        if len(a) <= SR * 0.3:
            print(f"  no audio for: {p}", flush=True); continue
        a = a / max(1e-3, np.abs(a).max()) * 0.9
        out += [a, np.zeros(int(SR * (0.25 if p.endswith(",") else 0.5)), np.float32)]
    return np.concatenate(out[:-1]) if out else np.zeros(SR // 2, np.float32)
for sc in JOB["scenes"]:
    pieces = []
    for part in sc["parts"]:
        pieces += [say(part["text"], part["desc"]), np.zeros(int(SR * 0.25), np.float32)]
    a = np.concatenate(pieces[:-1])
    n = int(len(a) * OUT / SR)
    a = np.interp(np.linspace(0, len(a) - 1, n), np.arange(len(a)), a).astype(np.float32)
    sf.write(f"{os.environ.get('VOICE_OUT', '/kaggle/working')}/{sc['name']}.wav", a, OUT, subtype="PCM_16")
    print(f"[{time.time()-t0:6.0f}s] {sc['name']} {len(a)/OUT:.1f}s", flush=True)
print("all done", flush=True)
