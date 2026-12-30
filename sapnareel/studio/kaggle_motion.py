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
# "fast": FastWan 2.2 (FastVideo, Apache-2.0), the same model distilled to ~3 steps without guidance, ~10x faster.
VIDEO_MODEL = JOB.get("model") or MODEL
# float16: on a T4 (no native bfloat16) only float16 gets the memory-efficient attention kernel;
# bfloat16 falls back to plain attention and runs out of memory (seen Dec 2026).
dtype = getattr(torch, JOB.get("dtype") or "float16")
NEG = ("blurry, low quality, distorted face, deformed hands, extra hand, third hand, extra fingers, extra people, morphing, flicker, "
       "text, watermark, subtitles, static image, frozen")
prompt_of = lambda sc: f"{sc['motion']}. Cinematic film shot, natural realistic motion, steady camera, consistent faces."

# 1. The text encoder (UMT5, ~11 GB) alone on the second GPU, in bfloat16 (float16 overflows in T5 models):
#    every scene's prompt is turned into embeddings first, then the encoder is freed.
#    (One T4 cannot hold the encoder and the 5B video model together; that ran out of memory, Dec 2026.)
two = torch.cuda.device_count() > 1
enc_dev = "cuda:1" if two else "cuda:0"
tp = WanImageToVideoPipeline.from_pretrained(MODEL, transformer=None, vae=None, torch_dtype=torch.bfloat16)
tp.text_encoder.to(enc_dev)
embeds = {}
with torch.no_grad():
    for sc in JOB["scenes"]:
      # A scene may be several shots in a row (sc["shots"]), each continuing from the last frame of the one before.
      for k, m in enumerate(sc.get("shots") or [sc["motion"]]):
        pe, ne = tp.encode_prompt(prompt=prompt_of({"motion": m}), negative_prompt=NEG, do_classifier_free_guidance=True,
                                  device=enc_dev, dtype=torch.float32)
        embeds[(sc["name"], k)] = (pe.to("cpu", dtype), ne.to("cpu", dtype))
del tp
torch.cuda.empty_cache()
log("prompts encoded")

# 2. The video model and the VAE, VAE in tiles. Two GPUs: the video model is split over both (a third on the first, which also
#    holds the VAE; the rest on the second), because 704x1280 does not fit on one T4 (it missed 1 GB, 30 Dec 2026).
#    One GPU: model and VAE take turns on it (CPU offload).
vae = AutoencoderKLWan.from_pretrained(MODEL, subfolder="vae", torch_dtype=torch.float32)
if two:
    from diffusers import WanTransformer3DModel
    tr = WanTransformer3DModel.from_pretrained(VIDEO_MODEL, subfolder="transformer", torch_dtype=dtype, device_map="auto",
                                               max_memory={0: "4.5GiB", 1: "9GiB", "cpu": "1GiB"})
    parts = list(getattr(tr, "hf_device_map", {}).values())
    log("video model over the GPUs:", {str(d): parts.count(d) for d in set(parts)})
    pipe = WanImageToVideoPipeline.from_pretrained(VIDEO_MODEL, transformer=tr, vae=vae, text_encoder=None, tokenizer=None, torch_dtype=dtype)
    pipe.vae.to("cuda:0")
else:
    pipe = WanImageToVideoPipeline.from_pretrained(VIDEO_MODEL, vae=vae, text_encoder=None, tokenizer=None, torch_dtype=dtype)
    pipe.enable_model_cpu_offload(gpu_id=0)
try:
    pipe.vae.enable_tiling()
except Exception as err:  # older diffusers
    log("no VAE tiling:", err)
log("model ready, dtype", dtype)

W, H = JOB.get("width", 480), JOB.get("height", 832)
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
    import numpy as np
    shots = sc.get("shots") or [sc["motion"]]
    allf = []
    for k in range(len(shots)):
        if k and time.time() - t0 > JOB.get("budget_s", 10 * 3600):
            log("time budget used up inside", name)
            break
        pe, ne = embeds[(name, k)]
        while True:
            try:
                frames = pipe(
                    image=img.resize((W, H), Image.LANCZOS),
                    prompt_embeds=pe.to("cuda:0"),
                    negative_prompt_embeds=ne.to("cuda:0"),
                    height=H,
                    width=W,
                    num_frames=JOB.get("frames", 81),
                    guidance_scale=JOB.get("guidance", 5.0),
                    num_inference_steps=JOB.get("steps", 30),
                    generator=torch.Generator("cpu").manual_seed(JOB.get("seed", 42) + k),
                ).frames[0]
                break
            except torch.OutOfMemoryError as err:  # one size smaller, rather than a whole session for nothing
                small = [s for s in ((640, 1152), (576, 1024), (480, 832)) if s[0] < W]
                log(f"{W}x{H} does not fit:", str(err)[:160])
                if not small:
                    raise
                W, H = small[0]
            torch.cuda.empty_cache()
        arr = np.asarray(frames, dtype=np.float32)
        if not np.isfinite(arr).all() or arr.mean() < 0.02:
            log(f"shot {name}#{k} came out broken (NaN or black, mean {np.nanmean(arr):.3f}); stopping this scene")
            break
        allf += list(frames[1:] if k and JOB.get("chain") else frames)
        if JOB.get("chain"):
            # Each shot continues from the last frame (drifts after 2-3 shots: faces change, odd objects appear).
            last = frames[-1]
            img = last if isinstance(last, Image.Image) else Image.fromarray((np.clip(np.asarray(last), 0, 1) * 255).astype("uint8"))
        # Otherwise every shot starts again from the painted picture with its own movement: cuts, but no drift.
        log(f"shot {name}#{k} done ({time.time() - t:.0f}s so far)")
        # Saved after every shot, so a time-out still leaves the shots made so far.
        export_to_video(allf, f"{OUT}/{name}.mp4", fps=JOB.get("fps", 24))
    if not allf:
        continue
    done.append({"name": name, "shots": k + 1, "seconds": round(time.time() - t, 1)})
    json.dump(done, open(f"{OUT}/done.json", "w"))
log("all done:", done)
