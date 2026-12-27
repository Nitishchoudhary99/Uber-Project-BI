#!/usr/bin/env python3
"""Moving clips from the free Wan 2.2 14B page on Hugging Face (ZeroGPU), no card needed.

  python3 hfmotion.py series/109vi-seedhi.json 3.2,1.8 [--seconds 5] [--steps 4] [--seed 7]

A free Hugging Face account gets 5 minutes of GPU a day (about 5 clips). Its token is never in this file: it is a
network secret of the environment, added to the requests on the way out (header x-hf-authorization). When the day's
allowance is used up the page says so and this script stops: it never tries another way in.
Clips land in .state/hf/<series>-eN-sM.mp4 to be LOOKED AT first; `--use 3.2` then puts a good one into the film.
A scene's movement is its "motion" line in the series file.
"""
import argparse
import json
import mimetypes
import os
import shutil
import sys
import time
import urllib.error
import urllib.request
import uuid

HOST = "https://upsampler-wan-2-2-14b-image-to-video.hf.space/gradio_api"
HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, ".state")
OUT = os.path.join(STATE, "hf")
BAD = ("blurry, distorted face, deformed hands, extra fingers, extra limbs, morphing, flicker, warped background, "
       "text, subtitles, watermark, cartoon, low quality, fast motion, camera shake")
KEEP = " The faces, clothes and place stay exactly the same. Slow, natural, cinematic movement, steady camera."


def ask(req, timeout=60):
    return urllib.request.urlopen(req, timeout=timeout)


def upload(file):
    edge = uuid.uuid4().hex
    kind = mimetypes.guess_type(file)[0] or "image/jpeg"
    body = (f'--{edge}\r\nContent-Disposition: form-data; name="files"; filename="scene{os.path.splitext(file)[1]}"\r\n'
            f"Content-Type: {kind}\r\n\r\n").encode() + open(file, "rb").read() + f"\r\n--{edge}--\r\n".encode()
    req = urllib.request.Request(f"{HOST}/upload", body, {"content-type": f"multipart/form-data; boundary={edge}"})
    return json.load(ask(req))[0]


def make(picture, motion, seconds, steps, seed):
    """Returns the address of the finished clip, or raises RuntimeError with the page's own words."""
    image = {"path": upload(picture), "meta": {"_type": "gradio.FileData"}}
    data = [image, motion + KEEP, steps, BAD, seconds, 1, 1, seed, False, None]
    line = uuid.uuid4().hex[:10]
    # The page's queue, not its shorter /call address: only the queue says why a clip was not made.
    req = urllib.request.Request(f"{HOST}/queue/join", json.dumps(
        {"data": data, "fn_index": 0, "session_hash": line, "trigger_id": 16, "event_data": None}).encode(),
        {"content-type": "application/json"})
    ask(req).read()
    with ask(f"{HOST}/queue/data?session_hash={line}", timeout=600) as r:
        for got in r:
            got = got.decode().strip()
            if not got.startswith("data:"):
                continue
            got = json.loads(got[5:])
            if got.get("msg") == "process_completed":
                out = got.get("output") or {}
                if not got.get("success"):
                    raise RuntimeError(out.get("error") or got.get("title") or "the page gave no reason")
                video = out["data"][0]
                return (video.get("video") or video)["url"]
    raise RuntimeError("the page closed the line without a clip")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("series")
    ap.add_argument("scenes")
    ap.add_argument("--seconds", type=float, default=5)
    ap.add_argument("--steps", type=int, default=4)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--use", action="store_true", help="put clips that were looked at into the film")
    a = ap.parse_args()
    slug = os.path.basename(a.series)[:-5]
    series = json.load(open(a.series))
    os.makedirs(OUT, exist_ok=True)
    for one in a.scenes.split(","):
        e, s = map(int, one.split("."))
        name = f"{slug}-e{e}-s{s}"
        clip = os.path.join(OUT, f"{name}.mp4")
        if a.use:
            shutil.copyfile(clip, os.path.join(STATE, f"{name}.motion.mp4"))
            print(f"{one} goes into the film")
            continue
        motion = series["episodes"][e - 1]["scenes"][s - 1].get("motion")
        if not motion:
            sys.exit(f'{one} has no "motion" line')
        t = time.time()
        try:
            url = make(os.path.join(STATE, f"{name}.jpg"), motion, a.seconds, a.steps, a.seed)
        except (RuntimeError, urllib.error.URLError) as err:
            sys.exit(f"{one} not made: {err}")
        with ask(url, timeout=120) as r, open(clip + ".part", "wb") as f:
            shutil.copyfileobj(r, f)
        os.replace(clip + ".part", clip)
        print(f"{one} made in {time.time() - t:.0f} s: {clip}", flush=True)


if __name__ == "__main__":
    main()
