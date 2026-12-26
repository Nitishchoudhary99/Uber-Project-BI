#!/usr/bin/env python3
"""KahaniTV Studio voices that sound like a person telling the story: Chatterbox Multilingual v3 (Resemble AI, MIT).

Same job as kaggle_voice.py (scenes [{name, parts: [{text, ref, mood}]}] -> <name>.wav, 24 kHz), but
  - Divya's own best takes (voices/divya.flac) are the reference, so she stays Divya; characters have theirs (voices/)
  - whole thoughts are spoken in one breath, not cut at every comma
  - every line is recorded two to four times; a speech recogniser (Whisper) checks that each word is there and a
    listening model (UTMOS) says how natural it sounds; the best take is used
  - lines are joined at one natural loudness, with pauses that differ by meaning, on quiet room tone
Runs on Kaggle (kaggle.mjs voice --human, processor or GPU) and on this machine (--local DIR).
The model puts an inaudible "made by AI" watermark in the sound; it is left in.
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

JOB = json.loads(os.environ.get("KAHANITV_JOB") or "__JOB__")
OUT_DIR = os.environ.get("VOICE_OUT") or "/kaggle/working"
if not os.environ.get("VOICE_OUT"):
    pip = lambda *a: subprocess.run([sys.executable, "-m", "pip", "install", "-q", *a], check=True)
    pip("--no-deps", "git+https://github.com/resemble-ai/chatterbox.git")
    pip("s3tokenizer", "resemble-perth", "conformer==0.3.2", "diffusers==0.29.0", "transformers==5.2.0", "librosa", "omegaconf", "pyloudnorm",
        "soundfile", "setuptools<81")
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")  # plain downloads: they work behind every proxy
import numpy as np
import soundfile as sf
import torch
import torchaudio
from huggingface_hub import hf_hub_download, snapshot_download
from safetensors.torch import load_file
from pathlib import Path
from chatterbox.mtl_tts import ChatterboxMultilingualTTS, MTLTokenizer, S3Gen, T3, T3Config, VoiceEncoder

T0 = time.time()
DEV = "cuda" if torch.cuda.is_available() else "cpu"
# Processors with a unit for half precision (AMX) make the sound out of the voice steps in half the time with it: same length,
# same tone (0.03 dB apart in every band). The steps themselves stay in full precision, which is faster for them.
HALF = DEV == "cpu" and os.path.exists("/proc/cpuinfo") and "amx_bf16" in open("/proc/cpuinfo").read()
SR = 24000
# How much feeling: fear and anger are played stronger, tenderness softer.
FEEL = {"dar": (0.7, 0.35), "gussa": (0.75, 0.35), "dukh": (0.6, 0.4), "pyaar": (0.55, 0.4), "khushi": (0.65, 0.4)}


def log(*a):
    print(f"[{time.time() - T0:6.0f}s]", *a, flush=True)


# ---------- the voice ----------
def load_voice():
    d = Path(snapshot_download("ResembleAI/chatterbox", allow_patterns=["ve.pt", "t3_mtl23ls_v3.safetensors", "s3gen_v3.safetensors", "grapheme_mtl_merged_expanded_v1.json"]))
    ve = VoiceEncoder()
    ve.load_state_dict(torch.load(d / "ve.pt", map_location="cpu", weights_only=True))
    t3 = T3(T3Config.multilingual())
    st = load_file(d / "t3_mtl23ls_v3.safetensors")
    t3.load_state_dict(st["model"][0] if "model" in st else st)
    gen = S3Gen()
    gen.load_state_dict(load_file(d / "s3gen_v3.safetensors"), strict=False)
    if HALF:
        flow = gen.flow_inference

        def quick(*a, **k):
            with torch.autocast("cpu", dtype=torch.bfloat16):
                return flow(*a, **k).float()
        gen.flow_inference = quick
    return ChatterboxMultilingualTTS(t3.to(DEV).eval(), gen.to(DEV).eval(), ve.to(DEV).eval(), MTLTokenizer(str(d / "grapheme_mtl_merged_expanded_v1.json")), DEV)


# ---------- the two listeners ----------
def load_ears():
    from transformers import pipeline
    asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", device=DEV,
                   dtype=torch.float16 if DEV == "cuda" else torch.float32)
    if HALF:  # as on a graphics card: the same verdicts, to the last digit, on six scenes (a gibberish one among them), in half the time
        asr.model.to(torch.bfloat16)
        listen = asr.model.generate
        asr.model.generate = lambda *a, **k: listen(*a, **{n: v.to(torch.bfloat16) if torch.is_tensor(v) and v.is_floating_point() else v for n, v in k.items()})
    # The story is written in Devanagari, so the listener writes in it too: "content" against कंटेंट counted as half a line wrong.
    latin = [i for i in range(asr.tokenizer.vocab_size) if re.search("[A-Za-z]", asr.tokenizer.decode([i]))]
    asr.hindi_only = list(asr.model.generation_config.suppress_tokens or []) + latin
    asr.in_words = asr.hindi_only + [i for i in range(asr.tokenizer.vocab_size) if re.search("[0-9०-९]", asr.tokenizer.decode([i]))]
    mos = torch.jit.load(hf_hub_download("balacoon/utmos", "utmos.jit"), map_location="cpu").eval()
    for m in [mos] + list(mos.modules()):  # traced on a graphics card: point it at the processor
        for name in m._c._method_names():
            for n in m._c._get_method(name).graph.findAllNodes("prim::Constant"):
                if "value" in n.attributeNames() and n.kindOf("value") == "s" and n.s("value").startswith("cuda"):
                    n.s_("value", "cpu")
    return asr, mos


# What is heard is compared by sound, not by spelling: Whisper writes गाउं for गाँवों, सुभह for सुबह.
SAME = [("़", ""), ("ँ", ""), ("ं", ""), ("ः", ""), ("ी", "ि"), ("ू", "ु"), ("ै", "े"), ("ौ", "ो"), ("ॉ", "ो"), ("ण", "न"), ("ष", "श"), ("ऑ", "ओ"), ("ई", "इ"), ("ऊ", "उ"),
        ("ऐ", "ए"), ("औ", "ओ"), ("ट", "त"), ("ठ", "थ"), ("ड", "द"), ("ढ", "ध"), ("भ", "ब"), ("ख", "क"), ("घ", "ग"), ("छ", "च"), ("झ", "ज"), ("ध", "द"), ("थ", "त"), ("फ", "प"), ("्", ""), ("यी", "इ")]


def sounds(s):
    s = re.sub(r"[^\u0900-\u0963\u0970-\u097fa-z0-9]", "", s.lower())
    for a, b in SAME:
        s = s.replace(a, b)
    return s


# Whisper writes numbers as digits (130), the story in words (एक सौ तीस): the same thing said.
NUM = ("शून्य एक दो तीन चार पाँच छह सात आठ नौ दस ग्यारह बारह तेरह चौदह पंद्रह सोलह सत्रह अठारह उन्नीस बीस इक्कीस बाईस तेईस चौबीस पच्चीस छब्बीस सत्ताईस अट्ठाईस उनतीस "
       "तीस इकतीस बत्तीस तैंतीस चौंतीस पैंतीस छत्तीस सैंतीस अड़तीस उनतालीस चालीस इकतालीस बयालीस तैंतालीस चौवालीस पैंतालीस छियालीस सैंतालीस अड़तालीस उनचास "
       "पचास इक्यावन बावन तिरपन चौवन पचपन छप्पन सत्तावन अट्ठावन उनसठ साठ इकसठ बासठ तिरसठ चौंसठ पैंसठ छियासठ सड़सठ अड़सठ उनहत्तर "
       "सत्तर इकहत्तर बहत्तर तिहत्तर चौहत्तर पचहत्तर छिहत्तर सतहत्तर अठहत्तर उनासी अस्सी इक्यासी बयासी तिरासी चौरासी पचासी छियासी सत्तासी अट्ठासी नवासी "
       "नब्बे इक्यानवे बानवे तिरानवे चौरानवे पचानवे छियानवे सत्तानवे अट्ठानवे निन्यानवे").split()
assert len(NUM) == 100


def in_words(n, year=False):
    if n < 100:
        return NUM[n]
    if year and 1100 <= n < 2000:  # 1931: उन्नीस सौ इकतीस
        return f"{NUM[n // 100]} सौ" + (f" {NUM[n % 100]}" if n % 100 else "")
    for size, name in ((10000000, "करोड़"), (100000, "लाख"), (1000, "हज़ार"), (100, "सौ")):
        if n >= size:
            return f"{in_words(n // size)} {name}" + (f" {in_words(n % size)}" if n % size else "")


def spoken(s, year):
    s = s.translate(str.maketrans("०१२३४५६७८९", "0123456789"))
    s = re.sub(r"(?<=\d),(?=\d)", "", s)
    return re.sub(r"\d{1,9}", lambda m: in_words(int(m.group()), year), s)


def wrong(said, heard):
    said = re.sub("छः|छे(?= )", "छह", said)
    # A different number is a different story (108 or 109 steps), though it is only a letter or two apart.
    known = [sounds(spoken(said, y)) for y in (True, False)]
    other = sum(not any(sounds(in_words(int(n), y)) in k for k in known for y in (True, False)) for n in re.findall(r"[0-9]{1,9}", heard.replace(",", "")))
    return min(apart(spoken(said, y), spoken(heard, y)) for y in (True, False)) + 0.2 * other


def apart(said, heard):
    a, b = sounds(said), sounds(heard)
    p = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        q = [i]
        for j, y in enumerate(b, 1):
            q.append(min(p[j] + 1, q[-1] + 1, p[j - 1] + (x != y)))
        p = q
    return p[-1] / max(1, len(a))


def judge(a, text, ears):
    asr, mos = ears
    x = torchaudio.functional.resample(torch.from_numpy(a), SR, 16000)
    listen = lambda off: asr({"raw": x.numpy(), "sampling_rate": 16000}, generate_kwargs={"language": "hi", "task": "transcribe", "suppress_tokens": off})["text"]
    heard = listen(asr.hindi_only)
    w = wrong(text, heard)
    if w > 0.2 and re.search("[0-9०-९]", heard):
        # Whisper turns a clear उनतालीस (39) into "49". So it listens once more and writes the number the way it was spoken:
        # a number that is not heard word for word is still a different number, and the line still fails.
        words = listen(asr.in_words)
        said = [n for n in re.findall(r"[\u0900-\u0963\u0970-\u097f]+", text) if n in NUM[11:]]
        w2 = wrong(text, words) + 0.35 * sum(sounds(n) not in sounds(words) for n in said)
        if w2 < w:
            w, heard = w2, words
    y = x / x.abs().max().clamp(min=1e-4) * 0.7
    with torch.inference_mode():
        nat = float(mos((y * 32767).to(torch.int16)[None]).reshape(-1)[0])
    return w, nat, heard.strip()


# ---------- reading ----------
def thoughts(text, most=95):
    """Whole sentences, short ones together: what a storyteller says in one breath."""
    out = []
    for s in [p.strip() for p in re.split(r"(?<=[।!?…])[’'”\"]?\s+|(?<=\.\.\.)\s+", text) if re.search(r"\w", p)]:
        # A few words alone ("तू... तू लौट आया?") have no melody to them (2.4 against 3.5 of 5): they are said together with what follows.
        if out and len(out[-1]) + len(s) < most and (len(out[-1]) < 22 or not out[-1].endswith(("?", "...", "…"))):
            out[-1] += " " + s
        elif len(s) > 170 and "," in s[60:-40]:  # a very long sentence: at the comma nearest its middle
            cut = min((m.start() for m in re.finditer(",", s) if 40 < m.start() < len(s) - 30), key=lambda i: abs(i - len(s) / 2), default=None)
            out += [s[:cut + 1], s[cut + 1:].strip()] if cut else [s]
        else:
            out.append(s)
    return out


def clean(t):
    return re.sub(r"\s+", " ", re.sub(r"[‘’'“”\"]", "", t).replace("—", ",").replace("–", ",").replace(" ,", ",")).strip()


def trim(a):
    n = SR // 100
    e = np.array([np.sqrt(np.mean(a[i:i + n] ** 2)) for i in range(0, len(a) - n, n)])
    k = np.where(e > e.max() * 0.03)[0]
    b = a[max(0, k[0] * n - int(SR * 0.06)):min(len(a), (k[-1] + 1) * n + int(SR * 0.14))].copy()
    f, g = int(SR * 0.012), int(SR * 0.09)
    b[:f] *= np.linspace(0, 1, f, dtype=np.float32)
    b[-g:] *= np.linspace(1, 0, g, dtype=np.float32) ** 1.5
    return b


def even(a, target=0.085):
    n = SR // 20
    e = np.array([np.sqrt(np.mean(a[i:i + n] ** 2)) for i in range(0, max(1, len(a) - n), n)])
    return a * (target / max(1e-4, float(np.sqrt(np.mean(e[e > e.max() * 0.15] ** 2)))))


def pause(text, rng):
    """After a question or a trailing thought the listener needs longer than after a plain sentence."""
    base = 0.85 if text.endswith(("...", "…")) else 0.72 if text.endswith("?") else 0.28 if text.endswith(",") else 0.55
    return base * rng.uniform(0.88, 1.15)


class Reader:
    def __init__(self):
        self.tts, self.ears, self.ref = load_voice(), load_ears(), None

    def line(self, text, ref, mood, seed):
        ex, cfg = FEEL.get(mood, (0.6, 0.4))
        if self.ref != (ref, ex):
            self.tts.prepare_conditionals(ref, exaggeration=ex)
            self.ref = (ref, ex)
        best = None
        for t in range(JOB.get("takes", 4)):
            torch.manual_seed(seed + 101 * t)
            a = self.tts.generate(clean(text), "hi", exaggeration=ex, cfg_weight=cfg, temperature=0.75).squeeze().cpu().numpy().astype(np.float32)
            if len(a) < SR * 0.35 or np.abs(a).max() < 0.02:
                continue
            a = trim(a)
            w, nat, heard = judge(a, text, self.ears)
            rate = len(sounds(text)) / (len(a) / SR)  # letters a second: a take that drags or races is not a storyteller
            score = nat - 6 * max(0, w - 0.06) - (0.6 if not 5 <= rate <= 15 else 0)
            if best is None or score > best[0]:
                best = (score, a, w, nat, heard)
            # The first take when it is excellent, the best of two when it is good; a third and fourth only for a line that needs it.
            if best[2] <= 0.08 and best[3] >= (3.95 if t == 0 else 3.7) or t == 2 and best[2] <= 0.12 and best[3] >= 3.5:
                break
        if best is None:
            raise RuntimeError(f"no sound for: {text}")
        log(f"    natural {best[3]:.2f} wrong {best[2]:.2f} takes {t + 1} | {text[:60]}" + (f" | heard: {best[4][:80]}" if best[2] > 0.15 else ""))
        return best

    def scene(self, sc, refs, seed):
        rng = np.random.default_rng(sum(map(ord, sc["name"])) + seed)
        bits, notes = [], []
        for part in sc["parts"]:
            for text in thoughts(part["text"]):
                _, a, w, nat, _ = self.line(text, refs[part.get("ref", "divya")], part.get("mood") or sc.get("mood"), seed)
                bits += [even(a), pause(text, rng)]
                notes.append({"text": text, "wrong": round(w, 3), "natural": round(nat, 2)})
        bits = bits[:-1]
        y = np.concatenate([b if isinstance(b, np.ndarray) else np.zeros(int(b * SR), np.float32) for b in [0.12, *bits, 0.2]])
        w = np.convolve(rng.standard_normal(len(y) + 23), np.hanning(24), "valid")[: len(y)]
        y = y + (w / w.std() * 0.0004).astype(np.float32)  # quiet room tone: no holes of digital silence
        return (np.tanh(y / 0.95) * 0.95 if np.abs(y).max() > 0.9 else y).astype(np.float32), notes


def main():
    refs = {}
    os.makedirs(OUT_DIR, exist_ok=True)
    for name, at in JOB["refs"].items():  # a file here, or its address in the repository
        refs[name] = at
        if at.startswith("https://"):
            refs[name] = f"/tmp/ref-{name}.flac"
            urllib.request.urlretrieve(at, refs[name])
    r = Reader()
    log("ready on", DEV)
    for sc in JOB["scenes"]:
        out = os.path.join(OUT_DIR, sc["name"] + ".wav")
        if os.path.exists(out):
            continue
        if time.time() - T0 > JOB.get("hours", 10.5) * 3600:  # Kaggle stops a notebook after 12 h and keeps nothing of it
            log("out of time before", sc["name"])
            break
        y, notes = r.scene(sc, refs, JOB.get("seed", 7))
        sf.write(out + ".part", y, SR, subtype="PCM_16", format="WAV")
        os.replace(out + ".part", out)
        json.dump(notes, open(os.path.join(OUT_DIR, sc["name"] + ".json"), "w"), ensure_ascii=False)
        log(sc["name"], f"{len(y) / SR:.1f}s natural {np.mean([n['natural'] for n in notes]):.2f} worst word error {max(n['wrong'] for n in notes):.2f}")
    print("all done", flush=True)


main()
