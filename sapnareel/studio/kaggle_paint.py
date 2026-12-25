# KahaniTV Studio pictures on a free Kaggle GPU: FLUX.2 klein 4B (Black Forest Labs, Apache-2.0), the same model
# film.mjs uses on Cloudflare, with the same prompts and reference pictures, so faces and style stay the same.
# kaggle.mjs paint fills in JOB: {base, jobs: [{name, prompt, refs: [names]}]}, in painting order (cast first).
# A ref is read from this run's output if painted here, else from base/<name>.jpg (the committed pictures).
# Each picture becomes /kaggle/working/<name>.jpg at 768x1344 (painted at 512x896 as on Cloudflare, or at JOB.sizes).
# Runs without a GPU too: slower, but without its queue and weekly limit.
import json, os, subprocess, sys, time, io, urllib.request
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
JOB = json.loads(os.environ.get("KAHANITV_JOB") or "__JOB__")
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U", "git+https://github.com/huggingface/diffusers.git", "transformers", "accelerate"], check=True)
import gc, torch
from PIL import Image, ImageFilter
from diffusers import Flux2KleinPipeline
t0 = time.time()
MODEL = "black-forest-labs/FLUX.2-klein-4B"
GPU = torch.cuda.is_available()
say = lambda *a: print(f"[{time.time()-t0:6.0f}s]", *a, flush=True)
SIZES = [tuple(x) for x in JOB.get("sizes") or [(512, 896)]]  # tried in this order: the next one when memory runs out
words = {}
if GPU:
    pipe = Flux2KleinPipeline.from_pretrained(MODEL, torch_dtype=torch.bfloat16)
    pipe.enable_model_cpu_offload()
else:
    # No GPU: first every prompt through the text encoder (its layers after the 27th are not used), then only the picture
    # model stays in memory. In full precision: these processors have no half precision of their own.
    from transformers import AutoTokenizer, Qwen3ForCausalLM
    torch.set_num_threads(os.cpu_count())
    tok = AutoTokenizer.from_pretrained(MODEL, subfolder="tokenizer")
    enc = Qwen3ForCausalLM.from_pretrained(MODEL, subfolder="text_encoder", dtype=torch.float32, low_cpu_mem_usage=True).eval()
    enc.model.layers = enc.model.layers[:28]
    gc.collect()
    say("text encoder ready,", os.cpu_count(), "processors")
    with torch.no_grad():
        for j in JOB["jobs"]:
            words[j["name"]] = Flux2KleinPipeline._get_qwen3_prompt_embeds(enc, tok, j["prompt"])
    del enc
    gc.collect()
    say("prompts read")
    pipe = Flux2KleinPipeline.from_pretrained(MODEL, text_encoder=None, tokenizer=None, torch_dtype=torch.float32)
pipe.vae.enable_tiling()
say(f"model ready on {torch.cuda.device_count()} GPU(s)")
OUT = "/kaggle/working"
def ref(name):
    # Like film.mjs: a cast portrait goes in as one 512x512 face crop, a scene picture at most 512x896.
    p = f"{OUT}/{name}.jpg"
    if os.path.exists(p): im = Image.open(p).convert("RGB")
    else:
        with urllib.request.urlopen(name if name.startswith("http") else f"{JOB['base']}/{name}.jpg") as r: im = Image.open(io.BytesIO(r.read())).convert("RGB")
    if name.split("/")[-1].startswith("cast-"):
        im = im.resize((512, round(im.height * 512 / im.width)), Image.LANCZOS)
        return im.crop((0, 0, 512, min(512, im.height)))
    im.thumbnail((512, 896), Image.LANCZOS)
    return im
def run(name, prompt, refs, seed):
    for n, (w, h) in enumerate(SIZES):
        kw = dict(width=w, height=h, num_inference_steps=4, guidance_scale=1.0, generator=torch.Generator("cpu").manual_seed(seed))
        kw.update({"prompt_embeds": words[name]} if words else {"prompt": prompt})
        if refs: kw["image"] = refs
        try: return pipe(**kw).images[0]
        except torch.cuda.OutOfMemoryError:
            torch.cuda.empty_cache()
            if n == len(SIZES) - 1: raise
            say(name, "does not fit at", w, h)
budget = JOB.get("budget_s", 11 * 3600)
for i, j in enumerate(JOB["jobs"]):
    if time.time() - t0 > budget: print("time budget used up", flush=True); break
    try:
        refs = [ref(r) for r in j.get("refs", [])]
        img = run(j["name"], j["prompt"], refs, j.get("seed", 1000 + i))
        # Upscaled like film.mjs does; the nearer the painted size is to this one, the crisper the picture.
        img = img.resize((768, 1344), Image.LANCZOS).filter(ImageFilter.UnsharpMask(radius=2, percent=60, threshold=0))
        img.save(f"{OUT}/{j['name']}.jpg", quality=92)
        print(f"[{time.time()-t0:6.0f}s] {j['name']}", flush=True)
    except Exception as e:
        print(f"[{time.time()-t0:6.0f}s] {j['name']} FAILED: {e}", flush=True)
        torch.cuda.empty_cache()
print("all done", flush=True)
