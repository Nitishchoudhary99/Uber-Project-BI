#!/usr/bin/env python3
"""Pick the 2-3 strongest scenes of each episode for real motion (kaggle.mjs).

  python3 pick_motion.py series/kali-gufa.json 1-6 [--per 3]   ->  1.4,1.6,2.2,...

A scene scores for faces (refs), strong feeling (fear, tears, love, anger), a written "motion" line and
movement words; the first scene and plain scenery score low. Scenes in a row are avoided so the moving
moments are spread through the episode.
"""
import json
import re
import sys

FEEL = re.compile(r"tear|cry|cries|scream|fear|terrif|shock|gasp|embrace|hug|kiss|smile|ghost|shadow|blood|"
                  r"run|runs|falls|reach|trembl|whisper|angry|slap|grab|lullaby|eyes", re.I)
WIDE = re.compile(r"wide|aerial|landscape|establishing|village from above|panorama", re.I)


def score(i, sc, n):
    text = " ".join(str(sc.get(k) or "") for k in ("motion", "image_prompt", "narration", "mood"))
    s = 3 * min(len(sc.get("refs") or []), 2)
    s += 2 * len(set(m.lower() for m in FEEL.findall(text)))
    s += 6 if sc.get("motion") else 0
    s += 3 if sc.get("mood") in ("dar", "dukh", "pyaar", "gussa") else 0
    s -= 4 if WIDE.search(sc.get("image_prompt") or "") else 0
    s -= 5 if i == 0 else 0
    s += 2 if i >= n - 2 else 0  # the end of an episode carries the hook
    return s


def pick(ep, per):
    scenes = ep["scenes"]
    order = sorted(range(len(scenes)), key=lambda i: -score(i, scenes[i], len(scenes)))
    chosen = []
    for i in order:
        if all(abs(i - j) > 1 for j in chosen):
            chosen.append(i)
        if len(chosen) == per:
            break
    return sorted(chosen)


def main():
    series = json.load(open(sys.argv[1]))
    a, _, b = sys.argv[2].partition("-")
    per = int(sys.argv[sys.argv.index("--per") + 1]) if "--per" in sys.argv else 3
    out = []
    for e in range(int(a), int(b or a) + 1):
        out += [f"{e}.{i + 1}" for i in pick(series["episodes"][e - 1], per)]
    print(",".join(out))


if __name__ == "__main__":
    main()
