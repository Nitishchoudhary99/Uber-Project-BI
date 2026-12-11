import sys, torch, scipy.io.wavfile as w
from transformers import AutoProcessor, MusicgenForConditionalGeneration
p=AutoProcessor.from_pretrained("facebook/musicgen-small"); m=MusicgenForConditionalGeneration.from_pretrained("facebook/musicgen-small")
prompt, out, secs = sys.argv[1], sys.argv[2], float(sys.argv[3])
x=p(text=[prompt],padding=True,return_tensors="pt")
a=m.generate(**x,max_new_tokens=int(secs*50),do_sample=True,guidance_scale=3.5)
import numpy as np
sr=m.config.audio_encoder.sampling_rate; x=a[0,0].numpy().astype(np.float32); n=int(4*sr)
# seamless loop: the last 4 s fade into the first 4 s; the file then starts at 4 s
r=np.linspace(0,1,n,dtype=np.float32); x=np.concatenate([x[n:-n], x[-n:]*(1-r)+x[:n]*r])
x=x/max(1e-6,np.abs(x).max())*0.7
w.write(out,sr,(x*32767).astype(np.int16))
