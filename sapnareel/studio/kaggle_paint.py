# KahaniTV Studio pictures on a free Kaggle GPU: FLUX.2 klein 4B (Black Forest Labs, Apache-2.0), the same model
# film.mjs uses on Cloudflare, with the same prompts and reference pictures, so faces and style stay the same.
# kaggle.mjs paint fills in JOB: {base, jobs: [{name, prompt, refs: [names]}]}, in painting order (cast first).
# A ref is read from this run's output if painted here, else from base/<name>.jpg (the committed pictures).
# Each picture becomes /kaggle/working/<name>.jpg at 768x1344 (painted at 512x896 as on Cloudflare, or at JOB.sizes).
# Runs without a GPU too: slower, but without its queue and weekly limit.
import json, os, subprocess, sys, threading, time, io, urllib.request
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
# First every prompt goes through the text encoder (its layers after the 27th are not used), then only the picture model
# stays in memory: one on each GPU, both painting at the same time. (Swapping the two models in and out for each picture
# took 95 s a picture, and once the memory was full nothing after it could be painted.) Without a GPU the same in full
# precision: these processors have no half precision of their own.
from transformers import AutoTokenizer, Qwen3ForCausalLM
KIND = torch.bfloat16 if GPU else torch.float32
if not GPU: torch.set_num_threads(os.cpu_count())
tok = AutoTokenizer.from_pretrained(MODEL, subfolder="tokenizer")
enc = Qwen3ForCausalLM.from_pretrained(MODEL, subfolder="text_encoder", dtype=KIND, low_cpu_mem_usage=True).eval()
enc.model.layers = enc.model.layers[:28]
gc.collect()
if GPU: enc.to("cuda:0")
say("text encoder ready,", os.cpu_count(), "processors")
with torch.no_grad():
    words = {j["name"]: Flux2KleinPipeline._get_qwen3_prompt_embeds(enc, tok, j["prompt"]).cpu() for j in JOB["jobs"]}
del enc
gc.collect()
if GPU: torch.cuda.empty_cache()
say("prompts read")
PLACES = [f"cuda:{i}" for i in range(torch.cuda.device_count())] if GPU else ["cpu"]
PIPES = []
for place in PLACES:
    pipe = Flux2KleinPipeline.from_pretrained(MODEL, text_encoder=None, tokenizer=None, torch_dtype=KIND).to(place)
    pipe.vae.enable_tiling()
    pipe.set_progress_bar_config(disable=True)
    PIPES.append(pipe)
say("model ready on", ", ".join(PLACES))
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
def run(pipe, name, refs, seed):
    for n, (w, h) in enumerate(SIZES):
        kw = dict(prompt_embeds=words[name].to(pipe.device), width=w, height=h, num_inference_steps=4, guidance_scale=1.0, generator=torch.Generator("cpu").manual_seed(seed))
        if refs: kw["image"] = refs
        try: return pipe(**kw).images[0]
        except torch.cuda.OutOfMemoryError as e:
            why = str(e)[:120]
        gc.collect(); torch.cuda.empty_cache()  # outside the except: until it ends, the error keeps the pictures in memory
        say(name, "does not fit at", w, h, why)
    raise RuntimeError("no size fits")
budget = JOB.get("budget_s", 11 * 3600)
waiting = [dict(j, seed=j.get("seed", 1000 + i)) for i, j in enumerate(JOB["jobs"])]
names, over, lock = {j["name"] for j in waiting}, set(), threading.Condition()
def take():
    """The next picture whose reference pictures, if they are painted here too, are finished."""
    with lock:
        while waiting:
            if time.time() - t0 > budget: say("time budget used up"); waiting.clear(); break
            for n, j in enumerate(waiting):
                if all(r not in names or r in over for r in j.get("refs", [])): return waiting.pop(n)
            lock.wait(5)
def painter(pipe):
    while (j := take()):
        try:
            img = run(pipe, j["name"], [ref(r) for r in j.get("refs", [])], j["seed"])
            # Upscaled like film.mjs does; the nearer the painted size is to this one, the crisper the picture.
            img = img.resize((768, 1344), Image.LANCZOS).filter(ImageFilter.UnsharpMask(radius=2, percent=60, threshold=0))
            img.save(f"{OUT}/{j['name']}.jpg", quality=92)
            say(j["name"])
        except Exception as e:
            say(j["name"], "FAILED:", e)
        with lock: over.add(j["name"]); lock.notify_all()
T = [threading.Thread(target=painter, args=(p,)) for p in PIPES]
for t in T: t.start()
for t in T: t.join()
print("all done", flush=True)
