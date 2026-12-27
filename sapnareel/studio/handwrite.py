#!/usr/bin/env python3
"""Real Hindi handwriting on a painted picture: the painter can only draw letters that mean nothing.

  python3 handwrite.py in.jpg out.jpg words.json

words.json: {"corners": [[x,y] top left, top right, bottom right, bottom left of the surface in the picture],
             "size": [w,h] of the flat surface the words are laid out on,
             "wipe": [{"area": [[x,y], ...] in the picture, "pen": thickness of the old strokes in px}],  (optional)
             "lines": [{"text", "x", "y", "size", "color": [r,g,b], "strength": 0..1, "rough": 0..1, "drip": px, "turn": degrees,
                        "print": true (a newspaper's printed letters: Noto Serif Devanagari Bold, straight and even),
                        "seven": true (the seven bars of a digital clock, only 0-9 and :), "glow": 0..1 (lit letters shine on what is around)},
                       {"box": [x, y, w, h], "color", "strength"} (a plain surface under the words, such as a clock's display
                        "daub": px (thick wet paint or mud put on with a finger: uneven edges, a shine and a shadow)}]}

The words are laid out flat, bent into the surface's perspective and mixed with its own light, shadow and grain. The
picture is then judged like every other one; nothing here marks it as good. Font: Kalam (OFL, fonts/Kalam-OFL.txt).
"""
import json
import os
import random
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

FONT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fonts", "Kalam-Regular.ttf")
PRINT = "/usr/share/fonts/truetype/noto/NotoSerifDevanagari-Bold.ttf"
UP = 3  # laid out three times as large, so the letters stay sharp after bending


def bend(corners, w, h):
    """The eight numbers that take a point of the picture to a point of the flat surface."""
    a, b = [], []
    for (x, y), (u, v) in zip(corners, [(0, 0), (w, 0), (w, h), (0, h)]):
        a += [[x, y, 1, 0, 0, 0, -u * x, -u * y], [0, 0, 0, x, y, 1, -v * x, -v * y]]
        b += [u, v]
    return np.linalg.solve(np.array(a, float), np.array(b, float))


def wipe(pic, area, pen):
    """Takes meaningless dark strokes off light paper and keeps the paper's light, folds and grain."""
    k = 2 * int(pen) + 1
    clean = pic.filter(ImageFilter.MaxFilter(k)).filter(ImageFilter.GaussianBlur(pen * .8)).filter(ImageFilter.MinFilter(k))
    clean = np.asarray(clean.filter(ImageFilter.GaussianBlur(pen * .6)), float)
    paper = np.asarray(pic, float)
    grain = paper - np.asarray(pic.filter(ImageFilter.GaussianBlur(1.5)), float)
    quiet = float(np.median(np.abs(grain.mean(2)))) * 1.4
    clean += np.random.default_rng(5).normal(0, max(.8, min(4, quiet)), clean.shape[:2])[..., None]
    mask = Image.new("L", pic.size, 0)
    ImageDraw.Draw(mask).polygon([tuple(q) for q in area], fill=255)
    mask = np.asarray(mask.filter(ImageFilter.GaussianBlur(2.5)), float)[..., None] / 255
    return Image.fromarray(np.clip(paper * (1 - mask) + clean * mask, 0, 255).astype("uint8"))


BARS = {"0": "abcdef", "1": "bc", "2": "abged", "3": "abgcd", "4": "fgbc", "5": "afgcd", "6": "afgedc", "7": "abc", "8": "abcdefg", "9": "abcdfg"}


def clock(draw, text, x, y, h):
    """Digits as on a digital clock: seven slanted bars each."""
    w, t = h * .54, h * .14
    for c in text:
        at = lambda u, v: (x + u + (h - v) * .08, y + v)
        if c == ":":
            x += h * .07
            for v in (h * .3, h * .7):
                draw.polygon([at(0, v - t * .6), at(t * 1.2, v - t * .6), at(t * 1.2, v + t * .6), at(0, v + t * .6)], fill=255)
            x += t * 1.2 + h * .16
            continue
        for bar in BARS[c]:
            g = t * .62
            if bar in "agd":
                v = {"a": t / 2, "g": h / 2, "d": h - t / 2}[bar]
                pts = [(g, v), (g + t / 2, v - t / 2), (w - g - t / 2, v - t / 2), (w - g, v), (w - g - t / 2, v + t / 2), (g + t / 2, v + t / 2)]
            else:
                u = t / 2 if bar in "fe" else w - t / 2
                a, b = (g, h / 2 - g * .4) if bar in "fb" else (h / 2 + g * .4, h - g)
                pts = [(u, a), (u + t / 2, a + t / 2), (u + t / 2, b - t / 2), (u, b), (u - t / 2, b - t / 2), (u - t / 2, a + t / 2)]
            draw.polygon([at(*q) for q in pts], fill=255)
        x += w + h * .16


def main(src, out, words):
    spec = json.load(open(words))
    pic = Image.open(src).convert("RGB")
    for area in spec.get("wipe", []):
        pic = wipe(pic, area["area"], area.get("pen", 5))
    W, H = pic.size
    w, h = (int(v * UP) for v in spec["size"])
    base = np.asarray(pic, float) / 255
    # the surface's own light: words on a dark part of the paper are darker too
    light = np.asarray(pic.convert("L").filter(ImageFilter.GaussianBlur(14)), float) / 255
    fine = np.asarray(pic.convert("L"), float) / 255 - np.asarray(pic.convert("L").filter(ImageFilter.GaussianBlur(3)), float) / 255
    corners = [(x * UP, y * UP) for x, y in spec["corners"]]
    m = bend(corners, w, h)
    rnd = random.Random(7)
    for line in spec["lines"]:
        flat = Image.new("L", (w, h), 0)
        if "box" in line:
            bx, by, bw, bh = (v * UP for v in line["box"])
            ImageDraw.Draw(flat).rectangle([bx, by, bx + bw, by + bh], fill=255)
            line = {"rough": 0, "soft": 1, "strength": 1, **line, "text": "", "size": 10, "x": 0, "y": 0}
        size = int(line["size"] * UP)
        printed = line.get("print")
        font = ImageFont.truetype(PRINT if printed else FONT, size, layout_engine=ImageFont.Layout.RAQM)
        x, y = line["x"] * UP, line["y"] * UP
        if line.get("seven"):
            clock(ImageDraw.Draw(flat), line["text"], x, y, size)
        for word in "" if line.get("seven") or not line["text"] else line["text"].split(" "):  # a hand never keeps the line or the size exactly
            one = Image.new("L", (int(font.getlength(word, language="hi")) + size, size * 3), 0)
            d = ImageDraw.Draw(one)
            d.text((size // 2, size // 2), word, font=font, fill=255, language="hi", stroke_width=int(line.get("bold", 0) * UP))
            drip = line.get("drip", 0) * UP
            if drip:
                a = np.asarray(one)
                xs = [c for c in range(0, a.shape[1], max(1, size // 3)) if a[:, c].max() > 200]
                for c in rnd.sample(xs, min(len(xs), 4)):
                    foot = int(np.nonzero(a[:, c] > 200)[0].max())
                    t = max(2, size // 26)
                    d.line([(c, foot), (c, foot + int(drip * rnd.uniform(.35, 1)))], fill=235, width=t)
            one = one.rotate(line.get("turn", 0) + (0 if printed else rnd.uniform(-1.1, 1.1)), resample=Image.BICUBIC, center=(size // 2, size))
            flat.paste(255, (int(x) - size // 2, int(y + (0 if printed else rnd.uniform(-.03, .03)) * size) - size // 2), one)
            step = font.getlength(word + " ", language="hi") * (1 if printed else rnd.uniform(.97, 1.05))
            x += step
            y -= step * np.tan(np.radians(line.get("turn", 0)))
        mask = flat.transform((W * UP, H * UP), Image.PERSPECTIVE, tuple(m), Image.BICUBIC)
        mask = np.asarray(mask.resize((W, H), Image.LANCZOS).filter(ImageFilter.GaussianBlur(line.get("soft", .45))), float) / 255
        daub, relief = line.get("daub", 0), 0
        if daub:
            soft = lambda a, s: np.asarray(Image.fromarray((np.clip(a, 0, 1) * 255).astype("uint8")).filter(ImageFilter.GaussianBlur(s)), float) / 255
            wave = np.random.default_rng(11).random((H, W))
            wave = soft(wave, daub)
            wave = (wave - wave.mean()) / max(1e-6, wave.std())
            near = soft(mask, daub * .7)
            mask = soft(((near + wave * .1 > .42) & (near > .12)) * 1.0, .8)
            hill = soft(mask * (.75 + .13 * np.clip(wave, -2, 2)), daub * .6)
            gy, gx = np.gradient(hill)
            relief = np.clip(-(gx + gy) * daub * .55, -.5, .7)
        rough = line.get("rough", .25)
        noise = np.random.default_rng(3).random((H // 2 + 1, W // 2 + 1))
        noise = np.asarray(Image.fromarray((noise * 255).astype("uint8")).resize((W, H), Image.BICUBIC).filter(ImageFilter.GaussianBlur(1)), float) / 255
        mask *= np.clip(1 - rough * 2.2 * np.clip(noise - .42, 0, 1) * 2, 0, 1) * line.get("strength", .9)
        color = np.array(line["color"], float) / 255
        ref = max(.05, float(np.median(light[mask > .3]))) if (mask > .3).any() else 1
        ink = np.clip(color[None, None] * np.clip(light / ref, .35, 1.12 if daub else 1.6)[..., None] * (1 + (relief if daub else np.zeros((H, W))))[..., None] + fine[..., None] * .8, 0, 1)
        if line.get("glow"):
            ink = np.broadcast_to(color, base.shape) * (.94 + fine[..., None])
            wide = sum(np.asarray(Image.fromarray((np.clip(mask, 0, 1) * 255).astype("uint8")).filter(ImageFilter.GaussianBlur(r)), float) / 255 for r in (3, 9)) / 2
            base = 1 - (1 - base) * (1 - np.clip(wide * line["glow"], 0, 1)[..., None] * color)
        base = base * (1 - mask[..., None]) + ink * mask[..., None]
    Image.fromarray((np.clip(base, 0, 1) * 255 + .5).astype("uint8")).save(out, quality=95, subsampling=0)


if __name__ == "__main__":
    main(*sys.argv[1:4])
