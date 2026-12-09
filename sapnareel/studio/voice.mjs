// The same free AI narrator as the app (public/voice-worker.js), run in Node for the studio tool:
// Kokoro-82M (Apache-2.0) with onnxruntime-node, and eSpeak NG via the piper-phonemize build in public/vendor/piper.
// The model (about 95 MB) is downloaded once into studio/.cache.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PIPER = path.join(HERE, "..", "public", "vendor", "piper");
const CACHE = process.env.KAHANITV_VOICE_CACHE || path.join(HERE, ".cache");

// Keep these in step with public/voice-worker.js.
const REPO = "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231";
const VOICES = { hi: { female: "hf_alpha", male: "hm_omega" }, en: { female: "af_heart", male: "am_michael" } };
const RATE = 24000;
const MAX_TOKENS = 500;
const GAP = Math.round(RATE * 0.15);

async function cached(rel) {
  const file = path.join(CACHE, rel);
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  process.stderr.write(`Downloading ${rel}…\n`);
  const res = await fetch(`${REPO}/${rel}`);
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${rel}`);
  fs.writeFileSync(`${file}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${file}.part`, file);
  return file;
}

let ready = null;
function load() {
  ready ??= (async () => {
    const ort = require("onnxruntime-node");
    const session = await ort.InferenceSession.create(await cached("onnx/model_quantized.onnx"));
    const vocab = JSON.parse(fs.readFileSync(await cached("tokenizer.json"), "utf8")).model.vocab;
    // The emscripten build is CommonJS; this package is an ES module, so load it from a .cjs copy.
    const cjs = path.join(CACHE, "piper_phonemize.cjs");
    fs.mkdirSync(CACHE, { recursive: true });
    fs.copyFileSync(path.join(PIPER, "piper_phonemize.js"), cjs);
    const lines = [];
    const phonemizer = await require(cjs)({ print: (l) => lines.push(l), printErr: () => {}, locateFile: (f) => path.join(PIPER, f) });
    phonemizer.lines = lines;
    return { ort, session, vocab, phonemizer };
  })();
  return ready;
}

function sentences(text) {
  const clean = text.replace(/\s+/g, " ").replace(/[।॥]/g, ".").trim();
  return (clean.match(/[^.!?…]+(?:[.!?…]+["'”’)]*|$)/g) || []).map((s) => s.trim()).filter(Boolean);
}

function phonemes(phonemizer, parts, lang) {
  phonemizer.lines.length = 0;
  phonemizer.callMain(["-l", lang === "hi" ? "hi" : "en-us", "--input", JSON.stringify(parts.map((text) => ({ text }))), "--espeak_data", "/espeak-ng-data"]);
  return phonemizer.lines.map((line) => {
    const ps = JSON.parse(line).phonemes.join("");
    return lang === "hi" ? ps : ps
      .replace(/ʲ/g, "j").replace(/r/g, "ɹ").replace(/x/g, "k").replace(/ɬ/g, "l")
      .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, " ")
      .replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, "z")
      .replace(/(?<=nˈaɪn)ti(?!ː)/g, "di");
  });
}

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

/** Narration for `text` as WAV bytes. lang "hi" | "en", voice "female" | "male" or a voice name such as hf_beta, speed 1 = normal. */
export async function speak(text, { lang = "hi", voice = "female", speed = 1 } = {}) {
  const parts = sentences(String(text || "")).slice(0, 60);
  if (!parts.length) throw new Error("Nothing to read.");
  const { ort, session, vocab, phonemizer } = await load();
  const vbuf = fs.readFileSync(await cached(`voices/${VOICES[lang][voice] || voice}.bin`));
  const styles = new Float32Array(vbuf.buffer, vbuf.byteOffset, vbuf.byteLength / 4);
  const chunks = [];
  for (const ps of pieces(phonemes(phonemizer, parts, lang))) {
    const ids = [...ps].filter((c) => c in vocab).map((c) => vocab[c]);
    if (!ids.length) continue;
    const n = Math.min(ids.length, 509);
    const res = await session.run({
      input_ids: new ort.Tensor("int64", BigInt64Array.from([0, ...ids, 0], BigInt), [1, ids.length + 2]),
      style: new ort.Tensor("float32", styles.slice(n * 256, n * 256 + 256), [1, 256]),
      speed: new ort.Tensor("float32", new Float32Array([speed]), [1]),
    });
    chunks.push(res[session.outputNames[0]].data);
  }
  if (!chunks.length) throw new Error("Nothing to read.");
  const length = chunks.reduce((a, c) => a + c.length, 0) + GAP * (chunks.length - 1);
  const audio = new Float32Array(length);
  let at = 0;
  for (const c of chunks) { audio.set(c, at); at += c.length + GAP; }
  return { wav: wavFile(audio, RATE), seconds: length / RATE };
}

function wavFile(samples, rate) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36);
  buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), 44 + i * 2);
  }
  return buf;
}
