# Third-party files

| File | What | License | Source |
| --- | --- | --- | --- |
| `hls.light.min.mjs` | hls.js 1.7.5, light build: streams episodes in pieces (`public/stream.js`) | Apache-2.0 | https://github.com/video-dev/hls.js (npm `hls.js`) |

## For the free AI voice

These run in the browser of the person who makes a story (see `public/voice-worker.js`).

| Files | What | License | Source |
| --- | --- | --- | --- |
| `ort/ort.wasm.min.js`, `ort/ort-wasm-simd-threaded.mjs`, `ort/ort-wasm-simd-threaded.wasm` | ONNX Runtime Web 1.31.1 | MIT | https://github.com/microsoft/onnxruntime (npm `onnxruntime-web`) |
| `piper/piper_phonemize.js`, `piper/piper_phonemize.wasm` | piper-phonemize WebAssembly build | MIT | https://github.com/wide-video/piper-phonemize (npm `@diffusionstudio/piper-wasm` 1.0.0) |
| inside `piper/piper_phonemize.wasm` and `piper/piper_phonemize.data` | eSpeak NG (program and language data) | GPL-3.0-or-later | https://github.com/rhasspy/espeak-ng · https://github.com/espeak-ng/espeak-ng |

Downloaded by the browser at run time (not stored in this repository):

| What | License | Source |
| --- | --- | --- |
| Kokoro-82M v1.0 voice model (ONNX, `model_quantized.onnx`) and voices `hf_alpha`, `hm_omega`, `af_heart`, `am_michael` | Apache-2.0 | https://huggingface.co/hexgrad/Kokoro-82M · https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX |

eSpeak NG is distributed here unmodified, as built by the projects above; its full source code is at the links given and its license text is in `piper/COPYING-espeak-ng.txt`.
