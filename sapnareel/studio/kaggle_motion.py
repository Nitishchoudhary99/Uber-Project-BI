# KahaniTV Studio, runs on a free Kaggle GPU (T4): scene picture + "motion" line -> a short moving clip.
# Model: Wan 2.2 TI2V-5B (Apache-2.0) through diffusers. studio/kaggle.mjs fills in JOB and pushes this
# file as a Kaggle script; the clips land in /kaggle/working/<scene>.mp4 and are fetched from there.
import json
import os

os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
import subprocess
import sys
import time
import urllib.request

JOB = json.loads(os.environ.get("KAHANITV_JOB") or "__JOB__")
OUT = "/kaggle/working"
t0 = time.time()


def log(*a):
    print(f"[{time.time() - t0:7.1f}s]", *a, flush=True)


subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U", "diffusers>=0.35", "transformers", "accelerate",
                "ftfy", "imageio", "imageio-ffmpeg"], check=True)
import torch  # noqa: E402
from diffusers import AutoencoderKLWan, WanImageToVideoPipeline  # noqa: E402
from diffusers.utils import export_to_video  # noqa: E402
from PIL import Image  # noqa: E402

log("GPUs:", [torch.cuda.get_device_name(i) for i in range(torch.cuda.device_count())])
MODEL = "Wan-AI/Wan2.2-TI2V-5B-Diffusers"
# float16: on a T4 (no native bfloat16) only float16 gets the memory-efficient attention kernel;
# bfloat16 falls back to plain attention and runs out of memory (seen Dec 2026).
dtype = getattr(torch, JOB.get("dtype") or "float16")
vae = AutoencoderKLWan.from_pretrained(MODEL, subfolder="vae", torch_dtype=torch.float32)
pipe = WanImageToVideoPipeline.from_pretrained(MODEL, vae=vae, torch_dtype=dtype)
pipe.enable_model_cpu_offload()
log("model ready, dtype", dtype)

W, H = JOB.get("width", 480), JOB.get("height", 832)
NEG = ("blurry, low quality, distorted face, deformed hands, extra fingers, extra people, morphing, flicker, "
       "text, watermark, subtitles, static image, frozen")
done = []
for sc in JOB["scenes"]:
    name = sc["name"]
    if time.time() - t0 > JOB.get("budget_s", 10 * 3600):
        log("time budget used up; stopping before", name)
        break
    path = f"/kaggle/temp/{name}.jpg"
    os.makedirs("/kaggle/temp", exist_ok=True)
    urllib.request.urlretrieve(sc["image_url"], path)
    img = Image.open(path).convert("RGB")
    # Centre-crop to the clip's shape, then resize.
    r = W / H
    iw, ih = img.size
    if iw / ih > r:
        nw = int(ih * r)
        img = img.crop(((iw - nw) // 2, 0, (iw - nw) // 2 + nw, ih))
    else:
        nh = int(iw / r)
        img = img.crop((0, (ih - nh) // 2, iw, (ih - nh) // 2 + nh))
    img = img.resize((W, H), Image.LANCZOS)
    t = time.time()
    frames = pipe(
        image=img,
        prompt=f"{sc['motion']}. Cinematic film shot, natural realistic motion, steady camera, consistent faces.",
        negative_prompt=NEG,
        height=H,
        width=W,
        num_frames=JOB.get("frames", 81),
        guidance_scale=JOB.get("guidance", 5.0),
        num_inference_steps=JOB.get("steps", 30),
        generator=torch.Generator("cpu").manual_seed(JOB.get("seed", 42)),
    ).frames[0]
    import numpy as np
    arr = np.asarray(frames, dtype=np.float32)
    if not np.isfinite(arr).all() or arr.mean() < 0.02:
        log(f"clip {name} came out broken (NaN or black, mean {np.nanmean(arr):.3f}); skipped")
        continue
    export_to_video(frames, f"{OUT}/{name}.mp4", fps=JOB.get("fps", 24))
    done.append({"name": name, "seconds": round(time.time() - t, 1)})
    log(f"clip {name} done in {time.time() - t:.0f}s")
    json.dump(done, open(f"{OUT}/done.json", "w"))
log("all done:", done)
