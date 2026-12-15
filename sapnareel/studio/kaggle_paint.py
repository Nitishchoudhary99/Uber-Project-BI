# KahaniTV Studio pictures on a free Kaggle GPU: FLUX.2 klein 4B (Black Forest Labs, Apache-2.0), the same model
# film.mjs uses on Cloudflare, with the same prompts and reference pictures, so faces and style stay the same.
# kaggle.mjs paint fills in JOB: {base, jobs: [{name, prompt, refs: [names]}]}, in painting order (cast first).
# A ref is read from this run's output if painted here, else from base/<name>.jpg (the committed pictures).
# Each picture becomes /kaggle/working/<name>.jpg at 768x1344 (painted at 512x896, as on Cloudflare).
import json, os, subprocess, sys, time, io, urllib.request
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
JOB = json.loads(os.environ.get("KAHANITV_JOB") or "__JOB__")
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U", "git+https://github.com/huggingface/diffusers.git", "transformers", "accelerate"], check=True)
import torch
from PIL import Image, ImageFilter
from diffusers import Flux2KleinPipeline
t0 = time.time()
dt = torch.bfloat16
pipe = Flux2KleinPipeline.from_pretrained("black-forest-labs/FLUX.2-klein-4B", torch_dtype=dt)
pipe.enable_model_cpu_offload()
pipe.vae.enable_tiling()  # T4 has 16 GB; the 4B transformer and its text encoder take turns on it
print(f"[{time.time()-t0:6.0f}s] model ready on {torch.cuda.device_count()} GPU(s)", flush=True)
OUT = "/kaggle/working"
def ref(name):
    # Like film.mjs: a cast portrait goes in as one 512x512 face crop, a scene picture at most 512x896.
    p = f"{OUT}/{name}.jpg"
    if os.path.exists(p): im = Image.open(p).convert("RGB")
    else:
        with urllib.request.urlopen(f"{JOB['base']}/{name}.jpg") as r: im = Image.open(io.BytesIO(r.read())).convert("RGB")
    if name.startswith("cast-"):
        im = im.resize((512, round(im.height * 512 / im.width)), Image.LANCZOS)
        return im.crop((0, 0, 512, min(512, im.height)))
    im.thumbnail((512, 896), Image.LANCZOS)
    return im
def run(prompt, refs, seed):
    kw = dict(prompt=prompt, width=512, height=896, num_inference_steps=4, generator=torch.Generator("cpu").manual_seed(seed))
    if refs: kw["image"] = refs
    return pipe(**kw).images[0]
budget = JOB.get("budget_s", 11 * 3600)
for i, j in enumerate(JOB["jobs"]):
    if time.time() - t0 > budget: print("time budget used up", flush=True); break
    try:
        refs = [ref(r) for r in j.get("refs", [])]
        img = run(j["prompt"], refs, 1000 + i)
        # Painted at 512x896 like on Cloudflare (a T4 runs out of memory at full size), then upscaled like film.mjs.
        img = img.resize((768, 1344), Image.LANCZOS).filter(ImageFilter.UnsharpMask(radius=2, percent=60, threshold=0))
        img.save(f"{OUT}/{j['name']}.jpg", quality=92)
        print(f"[{time.time()-t0:6.0f}s] {j['name']}", flush=True)
    except Exception as e:
        print(f"[{time.time()-t0:6.0f}s] {j['name']} FAILED: {e}", flush=True)
        torch.cuda.empty_cache()
print("all done", flush=True)
