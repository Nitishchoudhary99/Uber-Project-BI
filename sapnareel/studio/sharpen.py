#!/usr/bin/env python3
"""KahaniTV Studio: crisp full-HD pictures and clips from the painted ones (no GPU needed).

The painters give about 512-768 pixels across, with a fine speckle; a 1080 film stretched that, and it looked blurred.
This cleans and redraws the detail with Real-ESRGAN's small general model (realesr-general-x4v3, BSD-3-Clause):
about 14 s for a picture, faces stay the same. The model comes in two strengths; half of each takes the speckle away
and leaves skin, cloth and stone their own texture (the strong one alone gave faces like plastic).

  python3 sharpen.py --model x4v3.pth [--light wdn-x4v3.pth] in.jpg=out.jpg [in2.jpg=out2.jpg ...]
  python3 sharpen.py --model x4v3.pth in.mp4=out.mp4        a real-motion clip (480x832), frame by frame
"""
import os
import subprocess
import sys

import cv2
import numpy as np
import torch
from torch import nn

SIZE = (1536, 2688)  # of a picture: room for the camera to move in a 1080x1920 film


class Net(nn.Module):  # SRVGGNetCompact
    def __init__(self, nf=64, nc=32, up=4):
        super().__init__()
        self.up = up
        body = [nn.Conv2d(3, nf, 3, 1, 1), nn.PReLU(nf)]
        for _ in range(nc):
            body += [nn.Conv2d(nf, nf, 3, 1, 1), nn.PReLU(nf)]
        self.body = nn.ModuleList(body + [nn.Conv2d(nf, 3 * up * up, 3, 1, 1)])

    def forward(self, x):
        y = x
        for layer in self.body:
            y = layer(y)
        return nn.functional.pixel_shuffle(y, self.up) + nn.functional.interpolate(x, scale_factor=self.up, mode="nearest")


def load(path, light=None):
    net = Net()
    read = lambda f: (lambda d: d.get("params", d))(torch.load(f, map_location="cpu", weights_only=True))
    d = read(path)
    if light:
        soft = read(light)
        d = {k: 0.5 * d[k] + 0.5 * soft[k] for k in d}
    net.load_state_dict(d)
    return net.eval()


def crisp(net, img, across, size):
    """img (BGR) seen at `across` pixels wide, where its real detail is, then redrawn four times bigger."""
    x = cv2.resize(img, (across, round(img.shape[0] * across / img.shape[1])), interpolation=cv2.INTER_AREA)
    t = torch.from_numpy(x[:, :, ::-1].copy()).permute(2, 0, 1)[None].float() / 255
    with torch.inference_mode():
        y = net(t)[0].clamp(0, 1)
    y = (y * 255).round().byte().permute(1, 2, 0).numpy()[:, :, ::-1]
    return cv2.resize(y, size, interpolation=cv2.INTER_AREA)


def firm(big, img):
    """A misty or murky picture comes out of the redraw with softer edges than it was painted with: they are brought back."""
    import qc  # the film check measures with the same ruler
    small = lambda x: cv2.resize(cv2.cvtColor(x, cv2.COLOR_BGR2GRAY), (720, 1280), interpolation=cv2.INTER_AREA)
    f = big.astype(np.float32)
    fine, k, out = f - cv2.GaussianBlur(f, (0, 0), 2.5), 0.0, big
    while qc.edges(small(out), small(img)) < 0.95 and k < 0.6:  # 0.6: more would draw bright lines around things
        k += 0.15
        out = np.clip(f + k * fine, 0, 255).astype(np.uint8)
    return out


def clip(net, src, out):
    cap = cv2.VideoCapture(src)
    enc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", "1080x1920", "-r", str(cap.get(cv2.CAP_PROP_FPS)),
                            "-i", "-", "-c:v", "libx264", "-preset", "medium", "-crf", "15", "-pix_fmt", "yuv420p", "-f", "mp4", out], stdin=subprocess.PIPE)
    while True:
        ok, f = cap.read()
        if not ok:
            break
        h, w = f.shape[:2]
        cw = min(w, int(h * 9 / 16))
        f = f[:, (w - cw) // 2:(w - cw) // 2 + cw]
        enc.stdin.write(crisp(net, f, f.shape[1], (1080, 1920)).tobytes())
    enc.stdin.close()
    if enc.wait():
        raise SystemExit("ffmpeg failed")


def main():
    arg = lambda name: sys.argv[sys.argv.index(name) + 1] if name in sys.argv else None
    net = load(arg("--model"), arg("--light"))
    for job in [a for a in sys.argv[1:] if "=" in a]:
        src, out = job.split("=", 1)
        tmp = out + ".part" + os.path.splitext(out)[1]
        if src.endswith(".mp4"):
            clip(load(arg("--model")), src, tmp)  # a clip's speckle is from video compression: the strong model
        else:
            img = cv2.imread(src, cv2.IMREAD_COLOR)
            assert img is not None, src
            size = SIZE if img.shape[0] > img.shape[1] else SIZE[::-1]
            big = crisp(net, img, min(img.shape[1], 768 if img.shape[0] > img.shape[1] else 1344), size)
            cv2.imwrite(tmp, firm(big, img) if size == SIZE else big, [cv2.IMWRITE_JPEG_QUALITY, 94])
        os.replace(tmp, out)


if __name__ == "__main__":
    main()
