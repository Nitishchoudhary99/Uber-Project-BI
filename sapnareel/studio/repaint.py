#!/usr/bin/env python3
"""Pictures that do not tell their scene are painted again, with the better description in series/repaint.json.

  python3 repaint.py series/malkin.json 2        takes episode 2's wrong pictures away; the next film.mjs paints them

The new picture is judged like every other one (autofix.py), nothing here marks it as good. The old picture is kept in
.state/old-pictures until the new one is there. An entry leaves repaint.json once it has been handed over.
"""
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, ".state")
LIST = os.path.join(HERE, "series", "repaint.json")

file, e = sys.argv[1], int(sys.argv[2])
slug = os.path.basename(file).replace(".json", "")
todo = json.load(open(LIST))
series = json.load(open(file))
mine = {k: v for k, v in todo.get(slug, {}).items() if k.split(".")[0] == str(e)}
os.makedirs(os.path.join(STATE, "old-pictures"), exist_ok=True)
for key, prompt in mine.items():
    s = int(key.split(".")[1])
    sc = series["episodes"][e - 1]["scenes"][s - 1]
    sc.setdefault("image_prompt_first", sc["image_prompt"])
    sc["image_prompt"] = prompt["prompt"]
    sc["refs"] = prompt["refs"]  # only the characters the new description names
    sc.pop("looks", None)
    if prompt.get("looks"):  # other clothes than in the character's portrait
        sc["looks"] = prompt["looks"]
    sc.pop("qc_ok", None)
    name = f"{slug}-e{e}-s{s}"
    for f in (os.path.join(HERE, "series", f"{slug}-pictures", f"e{e}-s{s}.jpg"), os.path.join(STATE, f"{name}.jpg")):
        if os.path.exists(f):
            shutil.move(f, os.path.join(STATE, "old-pictures", f"{name}.jpg"))
    for f in (f"{name}.hd.jpg", f"{name}.depth.npy", f"{name}.motion.mp4", f"{name}.motion.hd.mp4"):
        if os.path.exists(os.path.join(STATE, f)):
            shutil.move(os.path.join(STATE, f), os.path.join(STATE, "old-pictures", f))
    waiting = os.path.join(STATE, "repaint", slug, f"e{e}-s{s}.jpg")  # already painted on Kaggle: kaggle.mjs repaint
    if os.path.exists(waiting):
        shutil.move(waiting, os.path.join(HERE, "series", f"{slug}-pictures", f"e{e}-s{s}.jpg"))
    todo[slug].pop(key)
    print(f"{slug} e{e} s{s}: to be painted again")
json.dump(series, open(file, "w"), ensure_ascii=False, indent=1)
json.dump({k: v for k, v in todo.items() if v}, open(LIST, "w"), ensure_ascii=False, indent=1)
