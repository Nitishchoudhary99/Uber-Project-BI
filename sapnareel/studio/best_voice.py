#!/usr/bin/env python3
"""The best reading of one scene: several takes of every sentence, and the best one of each is kept.

  python3 best_voice.py series/aakhri-chitthi.json 20 3 [--takes 6]

Every take is checked three ways: a speech recogniser writes down what it hears (are the words clear and complete?),
the pitch and tone are compared with the episode's other scenes (is it the same Divya?), and the pace is compared too
(not rushed, no dead air). Sentences are then set to one loudness and joined with natural pauses.
Takes are kept in .state/takes/, so a stopped run goes on where it was. Writes .state/<slug>-e<E>-s<S>.wav (the old one
is kept as .old.wav). The narrator reads the whole scene; scenes with character voices still go through kaggle.mjs.
"""
import json
import os
import re
import shutil
import sys

import numpy as np
import soundfile as sf
import torch
import torchaudio

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, ".state")
OUT = 24000
file, E, S = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
TAKES = int(sys.argv[sys.argv.index("--takes") + 1]) if "--takes" in sys.argv else 6
slug = os.path.splitext(os.path.basename(file))[0]
series = json.load(open(os.path.join(HERE, file)))
scenes = series["episodes"][E - 1]["scenes"]
text = scenes[S - 1]["narration"]
sents = [p.strip() for p in re.split(r"(?<=[।!?])[’'”]?\s+", text) if re.search(r"\w", p)]
tdir = os.path.join(STATE, "takes", f"{slug}-e{E}-s{S}")
os.makedirs(tdir, exist_ok=True)
json.dump(sents, open(os.path.join(tdir, "sentences.json"), "w"), ensure_ascii=False)
letters = lambda s: re.sub(r"[^\u0900-\u0963\u0970-\u097fa-z0-9]", "", s.lower().replace("\u093c", "").replace("ँ", "ं"))


def trim(a, sr):
    win = int(sr * .02)
    env = np.array([np.sqrt(np.mean(a[i:i + win] ** 2)) for i in range(0, len(a) - win, win)])
    on = np.where(env > env.max() * .03)[0]
    return a[max(0, on[0] * win - win * 2): (on[-1] + 5) * win] if len(on) else a


def tone(a, sr):
    """median pitch, pitch movement and share of high frequencies"""
    w = torch.tensor(a, dtype=torch.float32)[None]
    f = torchaudio.functional.detect_pitch_frequency(w, sr, freq_low=110, freq_high=420)[0].numpy()
    n = len(a) // len(f) if len(f) else 1
    env = np.array([np.abs(a[i * n:(i + 1) * n]).max() for i in range(len(f))])
    f = f[env > np.abs(a).max() * .12]
    spec = np.abs(np.fft.rfft(a))
    fr = np.fft.rfftfreq(len(a), 1 / sr)
    band = (fr > 4000) & (fr < 11000)
    return float(np.median(f)), float(np.std(np.log2(f)) * 12), float(spec[band].sum() / spec[fr < 11000].sum())


def talk(a, sr):
    """seconds of actual speech, and the longer silences between sentences"""
    win = int(sr * .02)
    env = np.array([np.abs(a[i:i + win]).max() for i in range(0, len(a) - win, win)])
    on = env > env.max() * .04
    gaps, n = [], 0
    for v in on[np.argmax(on):]:
        if v:
            gaps += [n * .02] if n * .02 >= .3 else []
            n = 0
        else:
            n += 1
    return on.sum() * .02, gaps


# ---- 1. takes
need = [(i, t) for i in range(len(sents)) for t in range(TAKES) if not os.path.exists(f"{tdir}/{i}-{t}.wav")]
if need:
    from parler_tts import ParlerTTSForConditionalGeneration
    from transformers import AutoTokenizer
    M = "naklitechie/indic-parler-tts"
    model = ParlerTTSForConditionalGeneration.from_pretrained(M).eval()
    tok, dtok = AutoTokenizer.from_pretrained(M), AutoTokenizer.from_pretrained(model.config.text_encoder._name_or_path)
    d = dtok(series["parler_desc"], return_tensors="pt")
    for i in sorted({i for i, _ in need}):  # all takes of a sentence at once: much faster than one by one
        q = tok([sents[i]] * TAKES, return_tensors="pt")
        torch.manual_seed(7 + i)
        with torch.no_grad():
            r = model.generate(input_ids=d.input_ids.repeat(TAKES, 1), attention_mask=d.attention_mask.repeat(TAKES, 1), prompt_input_ids=q.input_ids,
                               prompt_attention_mask=q.attention_mask, return_dict_in_generate=True)
        for t, n in enumerate(r.audios_length):
            a = r.sequences[t].float().numpy().squeeze()[:int(n)]
            sf.write(f"{tdir}/tmp.wav", a, model.config.sampling_rate, subtype="FLOAT")
            os.replace(f"{tdir}/tmp.wav", f"{tdir}/{i}-{t}.wav")
            print(f"take {i}-{t} {len(a) / model.config.sampling_rate:.1f}s", flush=True)
    del model

# ---- 2. marks
from transformers import pipeline  # noqa: E402
asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float32)


def hear(a, sr):
    x = torchaudio.functional.resample(torch.tensor(a, dtype=torch.float32), sr, 16000).numpy()
    return asr({"raw": x, "sampling_rate": 16000}, generate_kwargs={"language": "hi", "task": "transcribe"})["text"].strip()


def cer(a, b):
    a, b = letters(a), letters(b)
    row = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        prev, row[0] = row[0], i
        for j, cb in enumerate(b, 1):
            prev, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, prev + (ca != cb))
    return row[-1] / max(1, len(a))


ref, quiet, loud = [], [], []
speech = lambda a: float(np.sqrt(np.mean(a[np.abs(a) > np.abs(a).max() * .05] ** 2)))
for s, sc in enumerate(scenes, 1):
    f = f"{STATE}/{slug}-e{E}-s{s}.wav"
    if s == S or not os.path.exists(f):
        continue
    a, sr = sf.read(f, dtype="float32")
    sec, gaps = talk(a, sr)
    quiet += gaps
    loud.append(speech(a))
    ref.append((*tone(a, sr), len(letters(sc["narration"])) / sec))
P, MV, HF, PACE = np.median(np.array(ref), axis=0)
print(f"other scenes: pitch {P:.0f} Hz, movement {MV:.1f}, highs {HF:.2f}, pace {PACE:.1f} letters/s, pauses {np.median(quiet):.2f} s ({np.percentile(quiet, 25):.2f}-{np.percentile(quiet, 75):.2f})", flush=True)
PAUSE = float(np.clip(np.median(quiet), .5, 1.1))
mark_file = f"{tdir}/marks.json"
marks = json.load(open(mark_file)) if os.path.exists(mark_file) else {}
best = []
for i, sent in enumerate(sents):
    rows = []
    for t in range(TAKES):
        k = f"{i}-{t}"
        a, sr = sf.read(f"{tdir}/{k}.wav", dtype="float32")
        if len(a) < sr * .4:
            continue
        a = trim(a, sr)
        a = torchaudio.functional.resample(torch.tensor(a), sr, OUT).numpy()
        if k not in marks:
            marks[k] = hear(a, OUT)
            json.dump(marks, open(mark_file, "w"), ensure_ascii=False)
        err = cer(sent, marks[k])
        p, mv, hf = tone(a, OUT)
        pace = len(letters(sent)) / talk(a, OUT)[0]
        bad = 4 * err + abs(np.log2(p / P)) * 3 + max(0, MV * .7 - mv) * .15 + abs(hf - HF) * 3 + max(0, pace / PACE / 1.25 - 1) * 2 + max(0, .7 - pace / PACE) * 2
        rows.append((bad, t, err, p, mv, hf, pace, a))
        print(f"  {k} bad {bad:.2f} words {err:.2f} pitch {p:.0f} mv {mv:.1f} highs {hf:.2f} pace {pace:.1f} | {marks[k]}", flush=True)
    rows.sort(key=lambda r: r[0])
    best.append(rows[0])
    print(f"BEST {i}: take {rows[0][1]} bad {rows[0][0]:.2f} | {sent}", flush=True)

# ---- 3. one loudness, natural pauses
out = []
for (*_, a), sent in zip(best, sents):
    a = a * (np.median(loud) / speech(a))  # as loud as the other scenes
    a = np.where(np.abs(a) > .7, np.sign(a) * (.7 + .25 * np.tanh((np.abs(a) - .7) / .25)), a)  # peaks rounded, never clipped
    n = int(OUT * .015)
    a[:n] *= np.linspace(0, 1, n)
    a[-n:] *= np.linspace(1, 0, n)
    out += [a, np.zeros(int(OUT * PAUSE), np.float32)]
a = np.concatenate(out[:-1])
dst = f"{STATE}/{slug}-e{E}-s{S}.wav"
if os.path.exists(dst) and not os.path.exists(dst[:-4] + ".old.wav"):
    shutil.copy(dst, dst[:-4] + ".old.wav")
sf.write(dst, a, OUT, subtype="PCM_16")
print(f"done {len(a) / OUT:.1f}s, whole scene words {cer(text, hear(a, OUT)):.2f} -> {dst}", flush=True)
