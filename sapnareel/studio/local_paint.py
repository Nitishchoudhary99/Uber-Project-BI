# Free local picture maker (SDXL-Turbo, runs on CPU) for when the Cloudflare and Gemini image limits are used up.
# Used by film.mjs through LOCAL_PAINT="<python with torch+diffusers> local_paint.py". usage: local_paint.py "<prompt>" out.jpg
import sys, time, torch
from diffusers import AutoPipelineForText2Image, AutoPipelineForImage2Image
from PIL import Image
prompt, out = sys.argv[1], sys.argv[2]
init = sys.argv[3] if len(sys.argv) > 3 else None
t = time.time()
torch.set_num_threads(4)
pipe = AutoPipelineForText2Image.from_pretrained("stabilityai/sdxl-turbo", torch_dtype=torch.float32)
neg = None
if init:
    p2 = AutoPipelineForImage2Image.from_pipe(pipe)
    img = p2(prompt=prompt, image=Image.open(init).convert("RGB").resize((512, 896)), strength=0.75, num_inference_steps=4, guidance_scale=0.0).images[0]
else:
    img = pipe(prompt=prompt, width=512, height=896, num_inference_steps=4, guidance_scale=0.0).images[0]
img.save(out, quality=92)
print(f"done {time.time() - t:.0f}s")
