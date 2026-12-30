#!/usr/bin/env python3
"""Where a real-motion clip sits on the last frame of the camera move before it: prints "zoom x y".

The clip is cut to that part (crop=iw/zoom:ih/zoom:x*iw:y*ih), so both pictures lie exactly on each other while one
dissolves into the other. Without it the scene looked double, i.e. blurred, for half a second.

  python3 align.py last-frame.png clip-frame.png
"""
import sys
import cv2
import numpy as np

still, clip = (cv2.imread(f, cv2.IMREAD_GRAYSCALE) for f in sys.argv[1:3])
W, H = 540, 960
still, clip = (cv2.GaussianBlur(cv2.resize(p, (W, H), interpolation=cv2.INTER_AREA), (0, 0), 1.5) for p in (still, clip))


def cut(z, x, y):
    m = np.float32([[z, 0, -x * W * z], [0, z, -y * H * z]])
    return cv2.warpAffine(clip, m, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def off(z, x, y):
    room = 1 - 1 / z
    if z < 1 or not (0 <= x <= room + 1e-9 and 0 <= y <= room + 1e-9):
        return 1e9
    return float(np.abs(cut(z, x, y).astype(np.float32) - still.astype(np.float32)).mean())


best = min((off(z, x * (1 - 1 / z), y * (1 - 1 / z)), z, x * (1 - 1 / z), y * (1 - 1 / z))
           for z in np.arange(1.0, 1.2, 0.01) for x in np.linspace(0, 1, 7) for y in np.linspace(0, 1, 7))
step = 0.008
while step > 0.0004:  # finer and finer around the best place
    d, z, x, y = best
    best = min([best] + [(off(z + a * step, x + b * step, y + c * step), z + a * step, x + b * step, y + c * step)
                         for a in (-1, 0, 1) for b in (-1, 0, 1) for c in (-1, 0, 1)])
    if best[0] >= d:
        step /= 2
_, z, x, y = best
print(f"{z:.4f} {x:.4f} {y:.4f}")
print(f"mean difference {off(1, 0, 0):.2f} -> {best[0]:.2f}", file=sys.stderr)
