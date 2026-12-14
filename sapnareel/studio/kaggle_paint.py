# KahaniTV Studio pictures on a free Kaggle GPU: FLUX.2 klein 4B (Black Forest Labs, Apache-2.0), the same model
# film.mjs uses on Cloudflare, with the same prompts and reference pictures, so faces and style stay the same.
# kaggle.mjs paint fills in JOB: {base, jobs: [{name, prompt, refs: [names]}]}, in painting order (cast first).
# A ref is read from this run's output if painted here, else from base/<name>.jpg (the committed pictures).
# Each picture becomes /kaggle/working/<name>.jpg at 768x1344.
import json, os, subprocess, sys, time, io, urllib.request
JOB = json.loads(os.environ.get("KAHANITV_JOB") or "__JOB__")
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U", "git+https://github.com/huggingface/diffusers.git", "transformers", "accelerate"], check=True)
import torch
from PIL import Image
from diffusers import Flux2KleinPipeline
t0 = time.time()
dt = torch.bfloat16
pipe = Flux2KleinPipeline.from_pretrained("black-forest-labs/FLUX.2-klein-4B", torch_dtype=dt)
pipe.enable_model_cpu_offload()  # T4 has 16 GB; the 4B transformer and its text encoder take turns on it
print(f"[{time.time()-t0:6.0f}s] model ready on {torch.cuda.device_count()} GPU(s)", flush=True)
OUT = "/kaggle/working"
def ref(name):
    p = f"{OUT}/{name}.jpg"
    if os.path.exists(p): return Image.open(p).convert("RGB")
    with urllib.request.urlopen(f"{JOB['base']}/{name}.jpg") as r: return Image.open(io.BytesIO(r.read())).convert("RGB")
def run(prompt, refs, seed):
    kw = dict(prompt=prompt, width=768, height=1344, num_inference_steps=4, generator=torch.Generator("cpu").manual_seed(seed))
    if refs: kw["image"] = refs
    return pipe(**kw).images[0]
budget = JOB.get("budget_s", 11 * 3600)
for i, j in enumerate(JOB["jobs"]):
    if time.time() - t0 > budget: print("time budget used up", flush=True); break
    try:
        refs = [ref(r) for r in j.get("refs", [])]
        img = run(j["prompt"], refs, 1000 + i)
        img.save(f"{OUT}/{j['name']}.jpg", quality=92)
        print(f"[{time.time()-t0:6.0f}s] {j['name']}", flush=True)
    except Exception as e:
        print(f"[{time.time()-t0:6.0f}s] {j['name']} FAILED: {e}", flush=True)
print("all done", flush=True)
