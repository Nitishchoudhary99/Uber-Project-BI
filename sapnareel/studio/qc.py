#!/usr/bin/env python3
"""KahaniTV Studio auto quality check: free, local, no AI calls. Run before an episode goes to the app.

  python3 qc.py series/kali-gufa.json 3            -> exit 0 if it passes, 1 if not; report in .state/qc/
  python3 qc.py series/kali-gufa.json 1-6 --voices  -> only the scene voices (after kaggle.mjs voice)

Checks
  film:   opens, has video + audio, 1080x1920, length 60-240 s, no black stretch > 1.5 s, no frozen picture > 6 s
          (a still picture with a camera move is not frozen), loudness -18..-11 LUFS, no clipping
          and never blurred: twice a second the frame is compared with its painted picture (title and end card too)
  faces:  the biggest face of every painted picture is in focus (a picture can be painted with its main person blurred;
          next to its own picture such a film looks fine). Faces are found with YuNet (OpenCV Zoo, MIT licence)
  voices: every scene has one, 1-40 s, not silent, no long dead air inside, and all scenes sound like the same
          voice engine (sample-rate, exact-zero samples and high-frequency share within the series' range;
          this caught episodes that were half one voice and half another)
          the human voice's own notes (<scene>.json): no line that sounds artificial or has words missing
  motion: each real-motion clip opens, is not black and does not flicker to black
Writes .state/qc/<series>-eN.json and appends one line to .state/qc/report.txt (PASS / FAIL + reasons).
"""
import json
import os
import re
import subprocess
import sys
import wave

os.environ.setdefault("OPENCV_LOG_LEVEL", "ERROR")
import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, ".state")
QC = os.path.join(STATE, "qc")



def probe(f):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration",
                          "-of", "json", f], capture_output=True, text=True).stdout
    return json.loads(out or "{}")


def film_checks(f):
    bad = []
    if not os.path.exists(f):
        return ["film missing"]
    p = probe(f)
    kinds = [s.get("codec_type") for s in p.get("streams", [])]
    if "video" not in kinds or "audio" not in kinds:
        return [f"film streams {kinds}"]
    v = next(s for s in p["streams"] if s["codec_type"] == "video")
    dur = float(p.get("format", {}).get("duration", 0))
    if (v.get("width"), v.get("height")) != (1080, 1920):
        bad.append(f"size {v.get('width')}x{v.get('height')}")
    if not 60 <= dur <= 240:
        bad.append(f"length {dur:.0f}s")
    log = subprocess.run(["ffmpeg", "-hide_banner", "-i", f, "-vf", "fps=4,scale=270:-2,blackdetect=d=1.5:pix_th=0.06,"
                          "freezedetect=n=0.0008:d=6", "-af", "ebur128=peak=true", "-f", "null", "-"],
                         capture_output=True, text=True).stderr
    blacks = re.findall(r"black_duration:([\d.]+)", log)
    # the end card fades to black on purpose: ignore a black stretch in the last 6 s
    starts = [float(x) for x in re.findall(r"black_start:([\d.]+)", log)]
    for s, d in zip(starts, blacks):
        if s < dur - 6:
            bad.append(f"black {float(d):.1f}s at {s:.0f}s")
    for s in re.findall(r"freeze_start: ([\d.]+)", log):
        if float(s) < dur - 8:
            bad.append(f"frozen picture at {float(s):.0f}s")
    m = re.findall(r"I:\s+(-?[\d.]+) LUFS", log)
    if m:
        lufs = float(m[-1])
        if not -18 <= lufs <= -11:
            bad.append(f"loudness {lufs} LUFS")
    pk = re.findall(r"Peak:\s+(-?[\d.]+) dBFS", log)
    if pk and float(pk[-1]) > 0.5:
        bad.append(f"clipping peak {pk[-1]} dBFS")
    return bad


SOFT = 0.9  # softer than this next to its own crisp picture = blurred (measured: a good film 0.94-1.2; the same film blurred by 2 px 0.68-0.9)

EDGE = 0.9  # the crisp copy's edges against the painted picture's (good copies 0.94-1.1; blurred by 1.5 px 0.7-0.86)


def detail(g):
    """Fine detail against contrast in each tile of a 9:16 picture (12 x 16 tiles), half size so film grain does not count."""
    g = cv2.GaussianBlur(cv2.resize(g, (540, 960), interpolation=cv2.INTER_AREA), (0, 0), 0.8).astype(np.float32)
    lap = np.abs(cv2.Laplacian(g, cv2.CV_32F))
    tiles = lambda x: cv2.resize(x, (12, 16), interpolation=cv2.INTER_AREA)
    m = tiles(g)
    return tiles(lap), np.sqrt(np.maximum(tiles(g * g) - m * m, 0)) + 1.5


def crispness(film, picture):
    """How crisp a film frame is next to its picture: 1 = the same. The middle tile decides, so titles and subtitles do not count."""
    (fl, fc), (pl, pc) = film, picture
    busy = pl >= np.median(pl)  # tiles where the picture has something to see
    return float(np.median((fl / fc)[busy] / np.maximum((pl / pc)[busy], 1e-3)))


def edges(hd, painted):
    """The crisp copy next to the painted picture, on the painted picture's strongest edges (speckle does not reach those): under 1 = softer."""
    g = lambda x: cv2.magnitude(*(cv2.Sobel(cv2.GaussianBlur(x, (0, 0), 0.8).astype(np.float32), cv2.CV_32F, *d) for d in ((1, 0), (0, 1))))
    a, b = g(hd), g(painted)
    at = b >= np.percentile(b, 97)
    return float(np.median(a[at] / b[at]))


LOST = 0.12  # so much more of the film than of its picture is flat black = its shadows are lost (measured: 0.17-0.5 with the old colours, under 0.05 now)

FOCUS = 0.085  # the main face's strongest edges against its contrast (712 painted faces: the only blurred one 0.07, all others 0.10 and more)


def focus(picture):
    """How sharp the biggest face of a painted picture is; None without a face big enough to judge (60 of 768 px)."""
    im = cv2.imread(picture)
    if im is None:
        return None
    k = 768 / im.shape[1]
    im = cv2.resize(im, (768, round(im.shape[0] * k)), interpolation=cv2.INTER_AREA) if k != 1 else im
    small = cv2.resize(im, (384, im.shape[0] // 2), interpolation=cv2.INTER_AREA)
    finder = cv2.FaceDetectorYN.create(os.path.join(HERE, "models", "face_detection_yunet_2023mar.onnx"), "", (small.shape[1], small.shape[0]), 0.6)
    found = finder.detect(small)[1]
    if found is None:
        return None
    x, y, w, h = max(([2 * float(v) for v in f[:4]] for f in found), key=lambda f: f[2] * f[3])
    if w < 60:
        return None
    c = im[max(0, int(y + 0.12 * h)):int(y + 0.95 * h), max(0, int(x + 0.08 * w)):int(x + 0.92 * w)]
    g = cv2.cvtColor(cv2.bilateralFilter(c, 5, 28, 3), cv2.COLOR_BGR2GRAY)  # the film grain goes, edges stay
    g = cv2.resize(g, (160, round(g.shape[0] * 160 / g.shape[1])), interpolation=cv2.INTER_AREA if g.shape[1] > 160 else cv2.INTER_CUBIC)
    g = cv2.medianBlur(g, 3).astype(np.float32)
    edge = np.hypot(cv2.Sobel(g, cv2.CV_32F, 1, 0) / 8, cv2.Sobel(g, cv2.CV_32F, 0, 1) / 8)
    return float(np.percentile(edge, 99) / (np.percentile(g, 97) - np.percentile(g, 3) + 8))


def face_checks(slug, e, nscenes):
    bad = []
    for s in range(1, nscenes + 1):
        k = focus(os.path.join(STATE, f"{slug}-e{e}-s{s}.jpg"))
        if k is not None and k < FOCUS:
            bad.append(f"unfocused face (scene {s}): {k:.3f}, the picture itself must be painted again")
    return bad


def seen(f, fps=2):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", f, "-vf", f"fps={fps},scale=720:1280:flags=area,format=gray", "-f", "rawvideo", "-"],
                         capture_output=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, 1280, 720)


def framings(pic):
    """The picture as the camera may show it: whole to 1.21 times closer, in the middle and to both sides. A frame is compared with
    the part it shows: against the whole picture a third of slightly soft frames passed and some sharp dark ones failed."""
    h, w = pic.shape
    cw = min(w, int(h * 9 / 16))
    pic = pic[:, (w - cw) // 2:(w - cw) // 2 + cw]
    out = []
    for z in (1.0, 1.05, 1.09, 1.13, 1.17, 1.21):
        for side in (0, 0.5, 1) if z > 1 else (0.5,):
            x, y = side * (cw - cw / z), (0.5 - 0.5 / z) * h
            c = cv2.resize(pic[round(y):round(y + h / z), round(x):round(x + cw / z)], (720, 1280), interpolation=cv2.INTER_AREA)
            out.append((detail(c), tiny(c)))
    return out


def tiny(g):
    """A frame small enough to tell which picture, and which part of it, it shows."""
    t = cv2.resize(g, (72, 128), interpolation=cv2.INTER_AREA).astype(np.float32).ravel()
    t -= t.mean()
    return t / (np.linalg.norm(t) + 1e-6)


def sharp_checks(slug, e, nscenes, f, show=False):
    """What the viewer sees against the pictures, twice a second: no stretch of the film may be blurred.
    Two steps: the crisp copy (.hd.jpg) must be at least as sharp on edges as the painted picture; the film must be as detailed
    as the crisp copy. (Straight against the painted one, its speckle counted as detail and a clean face looked "blurred".)"""
    pics, bad, dark, lost = [], [], {}, {}
    for s in range(1, nscenes + 1):
        p = os.path.join(STATE, f"{slug}-e{e}-s{s}.jpg")
        img, hd = (cv2.imread(x, cv2.IMREAD_GRAYSCALE) for x in (p, p[:-4] + ".hd.jpg"))
        if img is not None:
            if hd is not None:
                k = edges(*(cv2.resize(x, (720, 1280), interpolation=cv2.INTER_AREA) for x in (hd, img)))
                if show:
                    print(f"picture {s}: edges {k:.2f}")
                if k < EDGE:
                    bad.append(f"blurred crisp copy (scene {s}): edges {k:.2f} of the painted picture")
                img = hd
            pics += [(f"scene {s}", want, look) for want, look in framings(img)]
            dark[f"scene {s}"] = (img < 20).mean()
    series = json.load(open(os.path.join(HERE, "series", f"{slug}.json")))
    if pics and series.get("recap") and e > 1:  # "previously": the last picture of the episode before (it used to be taken for a blurred scene)
        p = os.path.join(STATE, f"{slug}-e{e - 1}-s{len(series['episodes'][e - 2]['scenes'])}.jpg")
        before = next((x for x in (cv2.imread(y, cv2.IMREAD_GRAYSCALE) for y in (p[:-4] + ".hd.jpg", p)) if x is not None), None)
        if before is not None:
            pics += [("recap", want, look) for want, look in framings(before)]
    if not pics or not os.path.exists(f):
        return []
    film, soft, run = seen(f), [], 0
    for i, g in enumerate(film):
        if i < 2 or i > len(film) - 4:  # fading in from black, fading out
            continue
        me = tiny(g)
        s, want, _ = max(pics, key=lambda p: float(me @ p[2]))
        c = crispness(detail(g), want)
        if s in dark:
            lost.setdefault(s, []).append((g < 20).mean() - dark[s])
        if show:
            print(f"{i / 2:.1f}s {s} {c:.2f}", end="  ")
        run = run + 1 if c < SOFT else 0
        if run == 2:  # a second of it: a 0.3 s cross-fade between scenes is fine
            soft.append((i / 2 - 0.5, s))
    for s, x in lost.items():  # crispness is measured against contrast, so a film whose shadows had gone black still counted as crisp
        x = float(np.median(x))
        if show:
            print(f"{s}: {x:+.2f} black")
        if x > LOST:
            bad.append(f"shadows lost ({s}): {x:.0%} more flat black than the picture")
    return bad + [f"blurred picture at {t:.0f}s ({s})" for t, s in soft]


def voice_stats(f):
    with wave.open(f) as w:
        sr, n, ch = w.getframerate(), w.getnframes(), w.getnchannels()
        a = np.frombuffer(w.readframes(n), dtype=np.int16).astype(np.float32)
    if ch > 1:
        a = a.reshape(-1, ch).mean(1)
    a /= 32768.0
    dur = len(a) / sr
    rms = float(np.sqrt(np.mean(a ** 2))) if len(a) else 0.0
    spec = np.abs(np.fft.rfft(a[: sr * 20])) if len(a) else np.zeros(2)
    freqs = np.fft.rfftfreq(min(len(a), sr * 20), 1 / sr) if len(a) else np.zeros(2)
    hf = float(spec[freqs > 4000].sum() / max(1e-9, spec.sum()))
    # longest run of near-silence inside the voice (dead air)
    win = max(1, sr // 20)
    env = np.array([np.abs(a[i:i + win]).max() for i in range(0, len(a) - win, win)]) if len(a) > win else np.zeros(1)
    quiet = env < 0.01
    longest, cur = 0, 0
    for q in quiet:
        cur = cur + 1 if q else 0
        longest = max(longest, cur)
    # exact-zero samples while someone is speaking: an engine signature. Runs of more than 8 zeros are the silence added
    # between sentences, not the voice: they are left out, or a scene with fewer sentences looks like another voice.
    loud = np.repeat(env >= 0.01, win)[: len(a)] if len(a) > win else np.zeros(len(a), bool)
    z = a[: len(loud)] == 0
    edge = np.diff(np.concatenate([[0], z.astype(np.int8), [0]]))
    for i, j in zip(np.where(edge == 1)[0], np.where(edge == -1)[0]):
        if j - i > 8:
            loud[i:j] = False
    zero = float(np.mean(z[loud])) if loud.any() else 1.0
    return {"sr": sr, "dur": dur, "rms": rms, "zero": zero, "hf": hf, "gap": longest * win / sr}


def voice_checks(slug, e, nscenes):
    bad, stats = [], {}
    for s in range(1, nscenes + 1):
        f = os.path.join(STATE, f"{slug}-e{e}-s{s}.wav")
        if not os.path.exists(f):
            bad.append(f"s{s} voice missing")
            continue
        st = voice_stats(f)
        stats[s] = st
        # human_voice.py's listeners: how natural each line sounds (1-5) and how much of it a recogniser heard wrong
        notes = f[:-4] + ".json"
        if os.path.exists(notes) and os.path.getmtime(notes) >= os.path.getmtime(f) - 600:
            for line in json.load(open(notes)):
                if line["natural"] < 3.0 or line["wrong"] > 0.3:
                    bad.append(f"s{s} voice line not good enough (natural {line['natural']}, wrong {line['wrong']}): {line['text'][:40]}")
        if not 1 <= st["dur"] <= 40:
            bad.append(f"s{s} voice length {st['dur']:.1f}s")
        if st["rms"] < 0.01:
            bad.append(f"s{s} voice silent")
        if st["gap"] > 2.2:
            bad.append(f"s{s} dead air {st['gap']:.1f}s")
    if len(stats) > 1:
        srs = {v["sr"] for v in stats.values()}
        if len(srs) > 1:
            bad.append(f"mixed sample rates {sorted(srs)}")
        hf = np.array([v["hf"] for v in stats.values()])
        zero = np.array([v["zero"] for v in stats.values()])
        med_hf, med_zero = float(np.median(hf)), float(np.median(zero))
        for s, v in stats.items():
            # Limits measured on 79 finished episodes: 3 of 547 good scenes flagged, 76% of swapped-in Kokoro scenes caught
            # (the older rule, with the added silence counted: 3 of 547 and 61%).
            other = v["zero"] > med_zero * 1.4 and v["hf"] < med_hf * 0.75
            if abs(v["hf"] - med_hf) > max(0.12, med_hf * 0.6) or abs(v["zero"] - med_zero) > 0.0012 or other:
                bad.append(f"s{s} sounds like a different voice (hf {v['hf']:.2f} vs {med_hf:.2f}, zero {v['zero']:.4f} vs {med_zero:.4f})")
    return bad, {k: {kk: round(vv, 4) for kk, vv in v.items()} for k, v in stats.items()}


def motion_checks(slug, e, nscenes):
    bad = []
    for s in range(1, nscenes + 1):
        f = os.path.join(STATE, f"{slug}-e{e}-s{s}.motion.mp4")
        if not os.path.exists(f):
            continue
        log = subprocess.run(["ffmpeg", "-hide_banner", "-i", f, "-vf", "blackdetect=d=0.2:pix_th=0.06", "-f", "null", "-"],
                             capture_output=True, text=True).stderr
        if "Invalid data" in log or "moov atom not found" in log:
            bad.append(f"s{s} motion clip broken")
        elif "black_start" in log:
            bad.append(f"s{s} motion clip goes black")
        elif jump(f) > 25:
            bad.append(f"s{s} motion clip flashes or jumps")
    return bad


def jump(f):
    """The biggest change from one frame to the next (good clips 8-18; a photo that burst into dust 30, a flashing green blob 40)."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", f, "-vf", "scale=54:96:flags=area,format=rgb24", "-f", "rawvideo", "-"], capture_output=True).stdout
    x = np.frombuffer(raw, np.uint8).reshape(-1, 54, 3)
    x = cv2.cvtColor(x, cv2.COLOR_RGB2LAB).astype(np.float32).reshape(-1, 96, 54, 3)
    return float(np.abs(np.diff(x, axis=0)).sum(-1).mean((1, 2)).max()) if len(x) > 1 else 0.0


def main():
    series_file, rng = sys.argv[1], sys.argv[2]
    slug = os.path.basename(series_file).replace(".json", "")
    series = json.load(open(series_file))
    a, _, b = rng.partition("-")
    os.makedirs(QC, exist_ok=True)
    ok_all = True
    for e in range(int(a), int(b or a) + 1):
        n = len(series["episodes"][e - 1]["scenes"])
        bad, vstats = voice_checks(slug, e, n)
        if "--voices" not in sys.argv:
            bad += motion_checks(slug, e, n)
            bad += face_checks(slug, e, n)
            bad += film_checks(os.path.join(STATE, f"{slug}-episode-{e}.mp4"))
            bad += sharp_checks(slug, e, n, os.path.join(STATE, f"{slug}-episode-{e}.mp4"))
        ok = not bad
        ok_all &= ok
        json.dump({"series": slug, "episode": e, "pass": ok, "problems": bad, "voices": vstats},
                  open(os.path.join(QC, f"{slug}-e{e}.json"), "w"), ensure_ascii=False, indent=1)
        line = f"{slug} e{e} {'PASS' if ok else 'FAIL'}" + ("" if ok else ": " + "; ".join(bad))
        with open(os.path.join(QC, "report.txt"), "a") as r:
            r.write(line + "\n")
        print(line)
    sys.exit(0 if ok_all else 1)


if __name__ == "__main__":
    main()
