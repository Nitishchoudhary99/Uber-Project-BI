#!/usr/bin/env python3
"""Wrong lettering on a sign (the picture model writes "ON AAR" for ON AIR) is painted out; the rest of the picture stays.

  python3 signs.py series/raat-gyarah-baje.json 7-20            finds letters in the scene pictures and paints the signs out
  python3 signs.py series/raat-gyarah-baje.json 7-20 --look     only says what is written where

Letters are found by RapidOCR (Apache-2.0), at normal size and enlarged. The hole is filled by LaMa (Apache-2.0).
Pictures waiting in series/repaint.json are left alone: they get a new picture. The old picture is kept in
.state/old-pictures, and qc_ok is taken away, so the normal check judges the changed picture like a new one.
Needs: pip install rapidocr-onnxruntime. Letters that belong to the story (a note, a ticket) stay: --skip 9.2,12.4 leaves the
picture alone, --lit 14.7,15.1 takes only glowing red signs out of it. A sign the reader misses is named by hand, in
thousandths of the picture: --box 3.2:640:285:780:325,16.6:770:845:955:965 (only these places are painted over then).
"""
import json
import os
import shutil
import sys
import urllib.request

import cv2
import numpy as np
import onnxruntime as ort
from rapidocr_onnxruntime import RapidOCR

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, ".state")
LAMA = os.path.join(STATE, "models", "lama_fp32.onnx")
THREADS = int(os.environ.get("SIGN_THREADS", "2"))
net = None


def letters(ocr, img):
    """[[text, sure, x0, y0, x1, y1]]: the whole picture, then its four corners and middle twice as large"""
    h, w = img.shape[:2]
    out = []
    parts = [(0, 0, w, h, 1)] + [(x, y, w * 5 // 8, h * 3 // 8, 2) for y in (0, h * 5 // 16, h * 5 // 8) for x in (0, w * 3 // 8)]
    for x, y, a, b, z in parts:
        c = img[y:y + b, x:x + a]
        for box, text, sure in ocr(cv2.resize(c, None, fx=z, fy=z, interpolation=cv2.INTER_CUBIC) if z > 1 else c)[0] or []:
            p = np.array(box) / z
            n = [text, float(sure), *(p.min(0) + (x, y)), *(p.max(0) + (x, y))]
            if not any(n[2] < o[4] and o[2] < n[4] and n[3] < o[5] and o[3] < n[5] for o in out):
                out.append(n)
    return out


def lit(img, f):
    x0, y0, x1, y1 = [int(max(0, v)) for v in f[2:6]]
    h, s, v = cv2.split(cv2.cvtColor(img[y0:y1 + 1, x0:x1 + 1], cv2.COLOR_BGR2HSV))
    return float((((h < 14) | (h > 163)) & (s > 110) & (v > 90)).mean()) > 0.3


def boards(shape, found):
    """Words that stand together are one board; its rim is about two thirds of a letter wide."""
    h, w = shape[:2]
    R = [[*f[2:6], f[0]] for f in found]
    joined = True
    while joined:
        joined = False
        for i in range(len(R)):
            for j in range(i + 1, len(R)):
                A, B = R[i], R[j]
                g = 0.9 * min(A[3] - A[1], B[3] - B[1])
                if A[0] - g < B[2] and B[0] - g < A[2] and A[1] - g < B[3] and B[1] - g < A[3]:
                    R[i] = [min(A[0], B[0]), min(A[1], B[1]), max(A[2], B[2]), max(A[3], B[3]), A[4] + " " + B[4]]
                    R.pop(j)
                    joined = True
                    break
            if joined:
                break
    m = np.zeros((h, w), np.uint8)
    for x0, y0, x1, y1, t in R:
        lines = 2 if y1 - y0 > 0.62 * (x1 - x0) else 1
        size = (y1 - y0) / lines
        if t.strip() in ("ON", "NO", "CN", "ONE") and lines == 1:  # the word below it was not read
            y1, x0, x1 = y1 + 1.35 * size, x0 - 0.15 * size, x1 + 0.25 * size
        q = 0.62 * size + 4
        m[int(max(0, y0 - q)):int(min(h, y1 + q)), int(max(0, x0 - q)):int(min(w, x1 + q))] = 255
    return m


def erase(img, mask):
    global net
    if net is None:
        if not os.path.exists(LAMA):
            os.makedirs(os.path.dirname(LAMA), exist_ok=True)
            urllib.request.urlretrieve("https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx", LAMA + ".part")
            os.replace(LAMA + ".part", LAMA)
        so = ort.SessionOptions()
        so.intra_op_num_threads = THREADS
        net = ort.InferenceSession(LAMA, so, providers=["CPUExecutionProvider"])
    h, w = mask.shape
    n, _, stats, _ = cv2.connectedComponentsWithStats(mask)
    for x, y, bw, bh, _ in stats[1:n]:
        s = int(min(max(max(bw, bh) * 2.2, 256), h, w))
        x0, y0 = min(max(0, x + bw // 2 - s // 2), w - s), min(max(0, y + bh // 2 - s // 2), h - s)
        c, m = img[y0:y0 + s, x0:x0 + s], mask[y0:y0 + s, x0:x0 + s]
        a = cv2.resize(c, (512, 512), interpolation=cv2.INTER_AREA if s > 512 else cv2.INTER_CUBIC)[:, :, ::-1].astype(np.float32) / 255
        b = (cv2.resize(m, (512, 512), interpolation=cv2.INTER_NEAREST) > 0).astype(np.float32)
        r = net.run(None, {net.get_inputs()[0].name: a.transpose(2, 0, 1)[None], net.get_inputs()[1].name: b[None, None]})[0][0].transpose(1, 2, 0)
        r = cv2.resize(np.clip(r, 0, 255).astype(np.uint8)[:, :, ::-1], (s, s), interpolation=cv2.INTER_CUBIC)
        k = np.maximum(cv2.GaussianBlur((m > 0).astype(np.float32), (0, 0), 2.5), m > 0)[..., None]
        img[y0:y0 + s, x0:x0 + s] = (c * (1 - k) + r * k).astype(np.uint8)
    return img


def keep(img, pic, name, old, file, e, s):
    if not os.path.exists(os.path.join(old, f"{name}.jpg")):
        shutil.copy(pic, os.path.join(old, f"{name}.jpg"))
    cv2.imwrite(pic, img, [1, 95])
    for f in (f"{name}.jpg", f"{name}.hd.jpg", f"{name}.depth.npy"):  # made again from the new picture
        if os.path.exists(os.path.join(STATE, f)):
            os.remove(os.path.join(STATE, f))
    series = json.load(open(file))
    series["episodes"][e - 1]["scenes"][s - 1].pop("qc_ok", None)
    json.dump(series, open(file, "w"), ensure_ascii=False, indent=1)


def main():
    file, (a, _, b) = sys.argv[1], sys.argv[2].partition("-")
    slug = os.path.basename(file).replace(".json", "")
    skip = set(sys.argv[sys.argv.index("--skip") + 1].split(",")) if "--skip" in sys.argv else set()
    skip |= set(json.load(open(os.path.join(HERE, "series", "repaint.json"))).get(slug, {}))
    red = set(sys.argv[sys.argv.index("--lit") + 1].split(",")) if "--lit" in sys.argv else set()
    box = {}
    for b1 in sys.argv[sys.argv.index("--box") + 1].split(",") if "--box" in sys.argv else []:
        k, *at = b1.split(":")
        box.setdefault(k, []).append([int(v) / 1000 for v in at])
    ocr = None if box else RapidOCR(intra_op_num_threads=THREADS, inter_op_num_threads=1)
    old = os.path.join(STATE, "old-pictures")
    os.makedirs(old, exist_ok=True)
    for e in range(int(a), int(b or a) + 1):
        for s in range(1, len(json.load(open(file))["episodes"][e - 1]["scenes"]) + 1):
            pic, name = os.path.join(HERE, "series", f"{slug}-pictures", f"e{e}-s{s}.jpg"), f"{slug}-e{e}-s{s}"
            if f"{e}.{s}" in skip or not os.path.exists(pic) or (box and f"{e}.{s}" not in box):
                continue
            img = cv2.imread(pic)
            if box:
                h, w = img.shape[:2]
                m = np.zeros((h, w), np.uint8)
                for x0, y0, x1, y1 in box[f"{e}.{s}"]:
                    m[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)] = 255
                print(f"{e}.{s} painted over by hand", flush=True)
                keep(erase(img, m), pic, name, old, file, e, s)
                continue
            read = lambda i: [f for f in letters(ocr, i) if f"{e}.{s}" not in red or lit(i, f)]
            found = read(img)
            if not found:
                continue
            print(f"{e}.{s}", [(f[0], round(f[1], 2)) for f in found], flush=True)
            if "--look" in sys.argv:
                continue
            for _ in range(2):  # a second look for what the first one missed
                img = erase(img, boards(img.shape, found))
                found = read(img)
                if not found:
                    break
            if found:
                print(f"{e}.{s} still says", [f[0] for f in found], flush=True)
            keep(img, pic, name, old, file, e, s)


if __name__ == "__main__":
    main()
