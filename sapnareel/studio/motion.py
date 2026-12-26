#!/usr/bin/env python3
"""KahaniTV Studio: one still picture -> a moving 3D shot (2.5D parallax), no GPU needed.

Depth Anything V2 Small (Apache-2.0, ONNX on the CPU) tells near from far; the camera then really moves
(dolly in/out or a sideways truck), so the foreground slides faster than the mountains behind it.
Optional atmosphere on top: drifting fog, dust in the light, rising embers, lamp flicker, warm glow.

  python3 motion.py --image in.jpg --out clip.mp4 --seconds 12 --camera zoom-in --fx fog,dust --depth-model model.onnx

Needs numpy, opencv-python-headless, onnxruntime, and ffmpeg on the PATH.
"""
import argparse
import math
import os
import subprocess

import cv2
import numpy as np

W, H, FPS = 1080, 1920, 30
CLEAR = 0.3  # a touch of clarity after the camera move, which costs a little sharpness


def depth_map(img, model_path, cache):
    """Relative closeness 0 (far) .. 1 (near), smoothed, same size as img. Cached next to the picture."""
    if cache and os.path.exists(cache):
        return np.load(cache)
    import onnxruntime as ort

    h, w = img.shape[:2]
    scale = 518 / min(h, w)
    nh, nw = int(round(h * scale / 14)) * 14, int(round(w * scale / 14)) * 14
    x = cv2.resize(cv2.cvtColor(img, cv2.COLOR_BGR2RGB), (nw, nh), interpolation=cv2.INTER_CUBIC).astype(np.float32) / 255
    x = (x - np.array([0.485, 0.456, 0.406], np.float32)) / np.array([0.229, 0.224, 0.225], np.float32)
    sess = ort.InferenceSession(model_path, providers=["CPUExecutionProvider"])
    out = sess.run(None, {sess.get_inputs()[0].name: x.transpose(2, 0, 1)[None]})[0]
    d = out.reshape(out.shape[-2:]).astype(np.float32)
    d = cv2.resize(d, (w, h), interpolation=cv2.INTER_CUBIC)
    lo, hi = np.percentile(d, 2), np.percentile(d, 98)
    d = np.clip((d - lo) / max(hi - lo, 1e-6), 0, 1)
    # Soft edges: a hard depth step tears the picture; a soft one stretches it gently.
    d = cv2.GaussianBlur(d, (0, 0), sigmaX=w / 90)
    if cache:
        part = f"{cache}.{os.getpid()}.npy"  # the title card films the same picture at the same moment
        np.save(part, d)
        os.replace(part, cache)
    return d


def fbm(w, h, seed, octaves=4, base=6):
    """Smooth random clouds (sum of blurred noise), values 0..1."""
    rng = np.random.default_rng(seed)
    acc = np.zeros((h, w), np.float32)
    amp, total = 1.0, 0.0
    for o in range(octaves):
        cells = base * (2 ** o)
        n = rng.random((max(2, cells * h // w), cells)).astype(np.float32)
        acc += amp * cv2.resize(n, (w, h), interpolation=cv2.INTER_CUBIC)
        total += amp
        amp *= 0.5
    acc /= total
    return np.clip((acc - acc.min()) / (acc.max() - acc.min() + 1e-6), 0, 1)


class Particles:
    def __init__(self, n, seed, kind):
        rng = np.random.default_rng(seed)
        self.kind = kind
        self.x = rng.random(n) * W
        self.y = rng.random(n) * H
        self.r = rng.uniform(1.2, 3.6 if kind == "dust" else 4.5, n)
        self.phase = rng.random(n) * 6.283
        self.speed = rng.uniform(0.3, 1.0, n)
        self.rng = rng

    def draw(self, t):
        layer = np.zeros((H, W, 3), np.float32)
        if self.kind == "dust":  # slow floating motes
            x = (self.x + 14 * t * self.speed + 18 * np.sin(t * 0.6 + self.phase)) % W
            y = (self.y - 9 * t * self.speed + 12 * np.cos(t * 0.5 + self.phase)) % H
            glow = 0.35 + 0.35 * np.sin(t * 2.2 * self.speed + self.phase) ** 2
            color = np.array([0.85, 0.93, 1.0])
        else:  # embers rise and flicker
            x = (self.x + 25 * np.sin(t * 1.3 * self.speed + self.phase)) % W
            y = (self.y - 120 * t * self.speed) % H
            glow = 0.4 + 0.6 * np.abs(np.sin(t * 7 * self.speed + self.phase))
            color = np.array([0.25, 0.55, 1.0])  # BGR orange
        for xi, yi, ri, gi in zip(x, y, self.r, glow):
            cv2.circle(layer, (int(xi), int(yi)), int(max(1, ri)), (color * gi).tolist(), -1, lineType=cv2.LINE_AA)
        return cv2.GaussianBlur(layer, (0, 0), 1.6)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--image", required=True)
    ap.add_argument("--graded", help="the same picture in the series' colours: this one is filmed, --image gives the depth")
    ap.add_argument("--vignette", action="store_true", help="darker towards the corners (like ffmpeg's vignette=PI/8)")
    ap.add_argument("--out", required=True)
    ap.add_argument("--seconds", type=float, required=True)
    ap.add_argument("--camera", default="zoom-in")
    ap.add_argument("--fx", default="")
    ap.add_argument("--dim", action="store_true", help="title cards: the sharp picture, darker behind the words")
    ap.add_argument("--depth-model", required=True)
    ap.add_argument("--seed", type=int, default=7)
    a = ap.parse_args()
    cv2.setNumThreads(2)  # film.mjs films several scenes at once

    img = cv2.imread(a.image, cv2.IMREAD_COLOR)
    h0, w0 = img.shape[:2]
    cw = min(w0, int(h0 * 9 / 16))  # 9:16
    img = img[:, (w0 - cw) // 2:(w0 - cw) // 2 + cw]
    # A sharpened picture (….hd.jpg, see sharpen.py) shares the depth map of the picture it came from.
    depth = depth_map(img, a.depth_model, os.path.splitext(a.image)[0].removesuffix(".hd") + ".depth.npy")
    if depth.shape != img.shape[:2]:
        depth = cv2.resize(depth, (img.shape[1], img.shape[0]), interpolation=cv2.INTER_LINEAR)
    if a.graded:
        img = cv2.imread(a.graded, cv2.IMREAD_COLOR)[:, (w0 - cw) // 2:(w0 - cw) // 2 + cw]
    src = img.astype(np.float32)
    h, w = src.shape[:2]
    depth = cv2.GaussianBlur(depth.astype(np.float32), (0, 0), max(2.0, depth.shape[1] / 90))  # soft depth edges: no tearing
    d0 = float(np.median(depth))  # the focus plane stays put; nearer and farther move apart

    fx = {f.strip() for f in a.fx.split(",") if f.strip()}
    n = max(1, int(round(a.seconds * FPS)))
    gx, gy = np.meshgrid((np.arange(W, dtype=np.float32) + 0.5) / W - 0.5, (np.arange(H, dtype=np.float32) + 0.5) / H - 0.5)
    fog = fbm(W * 2, H, a.seed) if "fog" in fx else None
    dust = Particles(140, a.seed, "dust") if "dust" in fx else None
    embers = Particles(70, a.seed + 1, "embers") if "embers" in fx else None
    glow = None
    if "glow" in fx:
        yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
        glow = np.exp(-(((xx - W * 0.75) / (W * 0.6)) ** 2 + ((yy - H * 0.25) / (H * 0.45)) ** 2))[..., None] * np.array([0.55, 0.8, 1.0], np.float32)

    enc = subprocess.Popen(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{W}x{H}",
         "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", a.out],
        stdin=subprocess.PIPE,
    )
    # Behind the title the picture stays sharp (a blurred one looked like a bad video): only a soft dark band for the words.
    band = np.exp(-(((np.arange(H, dtype=np.float32) + 0.5) / H - 0.55) / 0.17) ** 4)
    shade = (0.86 - 0.50 * band)[:, None, None]
    corners = None
    if a.vignette:
        yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
        corners = cv2.merge([np.cos(math.pi / 8 * np.hypot(xx - W / 2, yy - H / 2) / math.hypot(W / 2, H / 2)) ** 4] * 3)
    cam = a.camera
    for i in range(n):
        t = i / FPS
        p = i / max(1, n - 1)
        sway_x = 0.004 * math.sin(t * 0.7)  # a breath of hand-held drift
        sway_y = 0.003 * math.sin(t * 0.53 + 1)
        if cam in ("zoom-in", "zoom-out"):
            q = p if cam == "zoom-in" else 1 - p
            zoom = 1.06 + 0.10 * q
            push = 0.06 * q  # dolly (gentle: strong parallax tears edges): near things grow faster than far ones
            cx, cy = sway_x, sway_y
            shift = 0.0
        else:
            q = p if cam == "pan-right" else 1 - p
            zoom = 1.12 + 0.03 * p
            push = 0.0
            cx, cy = (q - 0.5) * 0.06 + sway_x, sway_y
            shift = (q - 0.5) * 0.035  # truck: near things slide more than far ones
        # First pass: where each output pixel lands without parallax, to read its depth there.
        bx = (0.5 + cx + gx / zoom) * w
        by = (0.5 + cy + gy / zoom) * h
        dd = cv2.remap(depth, bx, by, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT) - d0
        z = zoom * (1 + push * dd)
        mx = (0.5 + cx + gx / z - shift * dd) * w
        my = (0.5 + cy + gy / z) * h
        frame = cv2.remap(src, mx, my, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REFLECT)
        frame = cv2.addWeighted(frame, 1 + CLEAR, cv2.GaussianBlur(frame, (0, 0), 1.1), -CLEAR, 0)

        if fog is not None:
            off = int((t * 40) % W)
            layer = fog[:, off:off + W]
            far = 1 - cv2.remap(depth, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
            a_ = 0.09 * far * far * (0.3 + 1.2 * layer)  # a breath of fog far away only: more of it looks like a blurred picture
            frame = frame * (1 - a_[..., None]) + 215 * a_[..., None]
        if glow is not None:
            # light falls on what is there (added flat it was a milky veil over the dark parts)
            frame = frame * (1 + 0.32 * glow * (0.85 + 0.15 * math.sin(t * 0.9))) + 5 * glow
        if "flicker" in fx:
            frame = frame * (1 + 0.035 * math.sin(t * 9.1) + 0.025 * math.sin(t * 23.7 + 1.3))
        if dust is not None:
            frame = frame + 255 * dust.draw(t)
        if embers is not None:
            frame = frame + 255 * embers.draw(t)
        if a.dim:
            frame = frame * shade
        if corners is not None:
            frame = cv2.multiply(frame.astype(np.float32, copy=False), corners)
        enc.stdin.write(np.clip(frame, 0, 255).astype(np.uint8).tobytes())
    enc.stdin.close()
    if enc.wait() != 0:
        raise SystemExit("ffmpeg failed")


if __name__ == "__main__":
    main()
