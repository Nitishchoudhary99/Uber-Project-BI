# KahaniTV Studio pictures on a free Kaggle GPU: FLUX.2 klein 4B (Black Forest Labs, Apache-2.0), the same model
# film.mjs uses on Cloudflare, with the same prompts and reference pictures, so faces and style stay the same.
# kaggle.mjs paint fills in JOB: {base, jobs: [{name, prompt, refs: [names]}]}, in painting order (cast first).
# A ref is read from this run's output if painted here, else from base/<name>.jpg (the committed pictures).
# Each picture becomes /kaggle/working/<name>.jpg at 768x1344 (painted at 512x896 as on Cloudflare, or at JOB.sizes).
# Runs without a GPU too: slower, but without its queue and weekly limit.
import json, os, subprocess, sys, threading, time
JOB = json.loads(os.environ.get("KAHANITV_JOB") or "__JOB__")
subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U", "git+https://github.com/huggingface/diffusers.git", "transformers", "accelerate"], check=True)
import gc, torch
from diffusers import Flux2KleinPipeline
t0 = time.time()
MODEL = "black-forest-labs/FLUX.2-klein-4B"
GPU = torch.cuda.is_available()
say = lambda *a: print(f"[{time.time()-t0:6.0f}s]", *a, flush=True)
OUT = "/kaggle/working"
# First every prompt goes through the text encoder (its layers after the 27th are not used). Then each GPU gets a program
# of its own that keeps only the picture model in memory. (Swapping both models in and out took 95 s a picture; two GPUs
# in one program disturbed each other's memory.) Without a GPU the same in full precision, in one program.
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
enc.to("cpu")
del enc
gc.collect()
if GPU: torch.cuda.empty_cache()
say("prompts read,", f"{torch.cuda.mem_get_info(0)[0] / 2**30:.1f} GB free" if GPU else "")
PAINTER = r'''import gc, io, json, os, sys, time, urllib.request
import torch
import torch.nn.functional as F
from PIL import Image, ImageFilter
from diffusers import Flux2KleinPipeline
D, OUT, MODEL, t0, me = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4]), sys.argv[5]
JOB, words = json.load(open(f"{D}/job.json")), torch.load(f"{D}/words.pt")
GPU = torch.cuda.is_available()
SIZES = [tuple(x) for x in JOB.get("sizes") or [(512, 896)]]  # tried in this order: the next one when memory runs out
say = lambda *a: print(f"[{time.time()-t0:6.0f}s] {me}", *a, flush=True)
if GPU and torch.cuda.get_device_capability()[0] < 8:
    # Before the 8th generation (Kaggle's T4) the memory-saving attention does not know bfloat16, and the plain one asks for
    # 3.6 GB at once. Queries and keys are normalised, so half precision is enough for this one step.
    plain = F.scaled_dot_product_attention
    def attention(query, key, value, *a, **kw):
        if query.dtype != torch.bfloat16: return plain(query, key, value, *a, **kw)
        return plain(query.half(), key.half(), value.clamp(-65000, 65000).half(), *a, **kw).to(torch.bfloat16)
    F.scaled_dot_product_attention = attention
if not GPU: torch.set_num_threads(os.cpu_count())
pipe = Flux2KleinPipeline.from_pretrained(MODEL, text_encoder=None, tokenizer=None, torch_dtype=torch.bfloat16 if GPU else torch.float32)
if GPU: pipe.to("cuda")
pipe.vae.enable_tiling()
pipe.set_progress_bar_config(disable=True)
say("model ready", f"{torch.cuda.mem_get_info()[0] / 2**30:.1f} GB free" if GPU else "")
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
def run(name, refs, seed):
    for w, h in SIZES:
        kw = dict(prompt_embeds=words[name].to(pipe.device), width=w, height=h, num_inference_steps=4, guidance_scale=1.0, generator=torch.Generator("cpu").manual_seed(seed))
        if refs: kw["image"] = refs
        try: return pipe(**kw).images[0]
        except torch.cuda.OutOfMemoryError as e: why = str(e)[:120]
        gc.collect(); torch.cuda.empty_cache()  # outside the except: until it ends, the error keeps the pictures in memory
        say(name, "does not fit at", w, h, why)
    raise RuntimeError("no size fits")
def claim(name):
    try: os.close(os.open(f"{D}/{name}.taken", os.O_CREAT | os.O_EXCL)); return True
    except FileExistsError: return False
names, over = {j["name"] for j in JOB["jobs"]}, lambda n: os.path.exists(f"{D}/{n}.over")
left, broken = [dict(j, seed=j.get("seed", 1000 + i)) for i, j in enumerate(JOB["jobs"])], 0
while left:
    if time.time() - t0 > JOB.get("budget_s", 11 * 3600): say("time budget used up"); break
    # the next picture whose reference pictures, if they are painted here too, are finished
    n = next((n for n, j in enumerate(left) if all(r not in names or over(r) for r in j.get("refs", []))), None)
    if n is None: time.sleep(3); continue
    j = left.pop(n)
    if not claim(j["name"]): continue
    try:
        img = run(j["name"], [ref(r) for r in j.get("refs", [])], j["seed"])
        if max(b - a for a, b in img.getextrema()) < 20: raise RuntimeError("an empty picture")
        # Upscaled like film.mjs does; the nearer the painted size is to this one, the crisper the picture.
        img = img.resize((768, 1344), Image.LANCZOS).filter(ImageFilter.UnsharpMask(radius=2, percent=60, threshold=0))
        img.save(f"{OUT}/{j['name']}.jpg", quality=92)
        say(j["name"]); broken = 0
    except Exception as e:
        say(j["name"], "FAILED:", str(e)[:300]); broken += 1
    open(f"{D}/{j['name']}.over", "w").close()
    if broken == 3: say("three failures in a row, this one stops"); sys.exit(1)
'''
D = "/tmp/paint"
os.makedirs(D, exist_ok=True)
json.dump(JOB, open(f"{D}/job.json", "w"))
torch.save(words, f"{D}/words.pt")
open(f"{D}/painter.py", "w").write(PAINTER)
n = torch.cuda.device_count() if GPU else 1
P = [subprocess.Popen([sys.executable, f"{D}/painter.py", D, OUT, MODEL, str(t0), f"{'GPU' if GPU else 'CPU'} {i}:"],
                      env=dict(os.environ, CUDA_VISIBLE_DEVICES=str(i)) if GPU else None, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) for i in range(n)]
def tell(p):
    for line in p.stdout: print(line, end="", flush=True)
T = [threading.Thread(target=tell, args=(p,)) for p in P]
for t in T: t.start()
for t in T: t.join()
print("all done", flush=True)
