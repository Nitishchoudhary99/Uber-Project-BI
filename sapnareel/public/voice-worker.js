// Free AI narration, made on the creator's own phone or computer: no server, no API key, no bill.
//   Voice model: Kokoro-82M (Apache-2.0), run with ONNX Runtime Web (MIT).
//   Words -> speech sounds: eSpeak NG (GPL-3.0) in the piper-phonemize WebAssembly build (MIT).
// The files (about 125 MB) are downloaded once and kept in the browser's cache.
//
// Messages in:  { id, text, lang: "hi" | "en", voice: "female" | "male" }
// Messages out: { id, type: "progress", loaded, total } while downloading,
//               { id, type: "done", wav: ArrayBuffer, seconds } | { id, type: "error", message }
/* global ort, createPiperPhonemize */
importScripts("/vendor/ort/ort.wasm.min.js", "/vendor/piper/piper_phonemize.js");

const REPO = "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231";
const VOICES = {
  hi: { female: "hf_alpha", male: "hm_omega" },
  en: { female: "af_heart", male: "am_michael" },
};
const CACHE = "kahanitv-voice-v1";
const RATE = 24000;
const MAX_TOKENS = 500; // the model takes up to 510 sounds at a time
const GAP = Math.round(RATE * 0.15); // short pause between pieces of a long narration

// Sizes are only for the progress bar (the real size is used once known).
const FILES = {
  model: { url: `${REPO}/onnx/model_quantized.onnx`, size: 92361116 },
  vocab: { url: `${REPO}/tokenizer.json`, size: 3497 },
  ortWasm: { url: "/vendor/ort/ort-wasm-simd-threaded.wasm", size: 14848852 },
  espeakWasm: { url: "/vendor/piper/piper_phonemize.wasm", size: 635212 },
  espeakData: { url: "/vendor/piper/piper_phonemize.data", size: 18077249 },
};
const voiceFile = (name) => ({ url: `${REPO}/voices/${name}.bin`, size: 522240 });

let ready = null; // Promise of { session, vocab, phonemizer }
const voiceData = new Map();
let current = null; // id of the request whose download progress is reported

self.onmessage = async (e) => {
  const { id, text, lang, voice } = e.data;
  current = id;
  try {
    const out = await speak(String(text || ""), lang === "hi" ? "hi" : "en", voice === "male" ? "male" : "female");
    self.postMessage({ id, type: "done", wav: out.wav, seconds: out.seconds }, [out.wav]);
  } catch (err) {
    self.postMessage({ id, type: "error", message: err?.message || String(err) });
  }
};

// ---------- Downloads, kept in the browser cache ----------

const progress = { loaded: new Map(), total: new Map() };
function report() {
  let loaded = 0;
  let total = 0;
  for (const [k, t] of progress.total) {
    total += t;
    loaded += progress.loaded.get(k) || 0;
  }
  self.postMessage({ id: current, type: "progress", loaded, total });
}

async function cached(file) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(file.url);
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  progress.total.set(file.url, file.size);
  const res = await fetch(file.url);
  if (!res.ok) throw new Error(`Could not download the voice files (${res.status}). Check the internet and try again.`);
  const size = Number(res.headers.get("content-length")) || file.size;
  progress.total.set(file.url, size);
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  let last = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    progress.loaded.set(file.url, got);
    if (Date.now() - last > 250) { last = Date.now(); report(); }
  }
  const bytes = new Uint8Array(got);
  let at = 0;
  for (const p of parts) { bytes.set(p, at); at += p.length; }
  await cache.put(file.url, new Response(bytes, { headers: { "content-type": "application/octet-stream" } })).catch(() => {});
  progress.loaded.set(file.url, size);
  report();
  return bytes;
}

function load() {
  ready ??= (async () => {
    const [model, vocabBytes, ortWasm, espeakWasm, espeakData] = await Promise.all(
      [FILES.model, FILES.vocab, FILES.ortWasm, FILES.espeakWasm, FILES.espeakData].map(cached)
    );
    const vocab = JSON.parse(new TextDecoder().decode(vocabBytes)).model.vocab;

    ort.env.wasm.wasmPaths = "/vendor/ort/";
    ort.env.wasm.wasmBinary = ortWasm;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });

    const lines = [];
    const phonemizer = await createPiperPhonemize({
      print: (line) => lines.push(line),
      printErr: () => {},
      wasmBinary: espeakWasm,
      getPreloadedPackage: () => espeakData.buffer,
      locateFile: (f) => `/vendor/piper/${f}`,
    });
    phonemizer.lines = lines;
    return { session, vocab, phonemizer };
  })();
  ready.catch(() => { ready = null; }); // a failed download can be tried again
  return ready;
}

async function voiceStyles(name) {
  if (!voiceData.has(name)) {
    const bytes = await cached(voiceFile(name));
    voiceData.set(name, new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));
  }
  return voiceData.get(name);
}

// ---------- Text -> speech sounds -> audio ----------

function sentences(text) {
  const clean = text.replace(/\s+/g, " ").replace(/[।॥]/g, ".").trim();
  return (clean.match(/[^.!?…]+(?:[.!?…]+["'”’)]*|$)/g) || []).map((s) => s.trim()).filter(Boolean);
}

function phonemes(phonemizer, parts, lang) {
  phonemizer.lines.length = 0;
  phonemizer.callMain(["-l", lang === "hi" ? "hi" : "en-us", "--input", JSON.stringify(parts.map((text) => ({ text }))), "--espeak_data", "/espeak-ng-data"]);
  return phonemizer.lines.map((line) => {
    const ps = JSON.parse(line).phonemes.join("");
    // Hindi goes to the model exactly as eSpeak writes it (that is how its Hindi voices learned);
    // English gets the same small fixes the official Kokoro web library makes.
    return lang === "hi" ? ps : ps
      .replace(/ʲ/g, "j").replace(/r/g, "ɹ").replace(/x/g, "k").replace(/ɬ/g, "l")
      .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, " ")
      .replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, "z")
      .replace(/(?<=nˈaɪn)ti(?!ː)/g, "di");
  });
}

/** Sentences packed into pieces the model can take at once; an over-long sentence is cut at spaces. */
function pieces(list) {
  const out = [];
  let cur = "";
  const push = (s) => {
    if (!cur) cur = s;
    else if ([...cur].length + 1 + [...s].length <= MAX_TOKENS) cur += ` ${s}`;
    else { out.push(cur); cur = s; }
  };
  for (const s of list) {
    if ([...s].length <= MAX_TOKENS) { push(s); continue; }
    let part = "";
    for (const word of s.split(" ")) {
      if ([...part].length + 1 + [...word].length > MAX_TOKENS && part) { push(part); part = word; }
      else part = part ? `${part} ${word}` : word;
    }
    if (part) push(part);
  }
  if (cur) out.push(cur);
  return out;
}

async function speak(text, lang, voice) {
  const parts = sentences(text).slice(0, 60);
  if (!parts.length) throw new Error("Nothing to read.");
  const { session, vocab, phonemizer } = await load();
  const styles = await voiceStyles(VOICES[lang][voice]);
  const chunks = [];
  for (const ps of pieces(phonemes(phonemizer, parts, lang))) {
    const ids = [...ps].filter((c) => c in vocab).map((c) => vocab[c]);
    if (!ids.length) continue;
    const n = Math.min(ids.length, 509);
    const res = await session.run({
      input_ids: new ort.Tensor("int64", BigInt64Array.from([0, ...ids, 0], BigInt), [1, ids.length + 2]),
      style: new ort.Tensor("float32", styles.slice(n * 256, n * 256 + 256), [1, 256]),
      speed: new ort.Tensor("float32", new Float32Array([1]), [1]),
    });
    chunks.push(res[session.outputNames[0]].data);
  }
  if (!chunks.length) throw new Error("Nothing to read.");
  const length = chunks.reduce((a, c) => a + c.length, 0) + GAP * (chunks.length - 1);
  const audio = new Float32Array(length);
  let at = 0;
  for (const c of chunks) { audio.set(c, at); at += c.length + GAP; }
  // A very long narration is stored at 16 kHz so one scene stays under the server's size limit.
  const rate = 44 + length * 2 > 1_850_000 ? 16000 : RATE;
  return { wav: wavFile(rate === RATE ? audio : resample(audio, RATE, rate), rate), seconds: length / RATE };
}

function resample(src, from, to) {
  const out = new Float32Array(Math.floor((src.length * to) / from));
  for (let i = 0; i < out.length; i++) {
    const x = (i * from) / to;
    const j = Math.floor(x);
    out[i] = src[j] + ((src[j + 1] ?? src[j]) - src[j]) * (x - j);
  }
  return out;
}

function wavFile(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}
