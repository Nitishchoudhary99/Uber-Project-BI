#!/usr/bin/env node
// KahaniTV Studio: makes real moving clips on a free Kaggle GPU (kaggle_motion.py), then fetches them.
//
//   KAGGLE_USER=name KAGGLE_API_TOKEN=... node kaggle.mjs push series/aakhri-chitthi.json 1.1,1.2 [--steps 30 --frames 81]
//   KAGGLE_USER=name KAGGLE_API_TOKEN=... node kaggle.mjs status
//   KAGGLE_USER=name KAGGLE_API_TOKEN=... node kaggle.mjs fetch series/aakhri-chitthi.json
//
// The pictures are read from this public GitHub repository (studio/series/<series>-pictures/eN-sM.jpg).
// Clips are saved as studio/.state/<series>-eN-sM.motion.mp4; film.mjs uses them when present.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = "https://www.kaggle.com/api/v1/kernels.KernelsApiService";
const USER = process.env.KAGGLE_USER;
const TOKEN = process.env.KAGGLE_API_TOKEN;
const SLUG = process.env.KAGGLE_SLUG || "kahanitv-motion";
const RAW = process.env.PICTURES_BASE || "https://raw.githubusercontent.com/nitishchoudhary99/uber-project-bi/main/sapnareel/studio/series";
const [cmd, file, list] = process.argv.slice(2);
// GPU type, e.g. NvidiaTeslaP100 when the T4 queue is long; default: Kaggle's choice (T4).
const MACHINE = process.argv.includes("--machine") ? process.argv[process.argv.indexOf("--machine") + 1] : null;
const opt = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
if (!USER || !TOKEN || !cmd) {
  console.error("Set KAGGLE_USER and KAGGLE_API_TOKEN; commands: push <series.json> <e.s,...> | status | fetch <series.json>");
  process.exit(2);
}

async function call(method, body) {
  const res = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method}: ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text || "{}");
}

const STATUS = ["queued", "running", "complete", "error", "cancelRequested", "cancelAcknowledged", "newScript"];

if (cmd === "push") {
  const series = JSON.parse(fs.readFileSync(file, "utf8"));
  const slug = path.basename(file, ".json");
  const scenes = list.split(",").map((r) => {
    const [e, s] = r.split(".").map(Number);
    const sc = series.episodes[e - 1].scenes[s - 1];
    if (!sc) throw new Error(`Scene ${r} does not exist.`);
    // A scene without its own "motion" line gets gentle, natural movement of its picture.
    const motion = sc.motion || `${sc.image_prompt}. Subtle natural movement: breathing, blinking, hair and cloth stirring, `
      + `flickering light, drifting dust and mist; slow cinematic camera ${String(sc.camera || "push-in").replace(/-/g, " ")}.`;
    // Full-motion scenes: 4 shots in a row; without written shots the scene's movement continues in four steps.
    const shots = sc.shots || (process.argv.includes("--full")
      ? [motion, `${motion} The movement continues naturally.`, `The camera slowly moves closer; ${motion}`, `${motion} The light slowly fades.`]
      : undefined);
    return { name: `e${e}-s${s}`, motion, shots, image_url: `${RAW}/${slug}-pictures/e${e}-s${s}.jpg` };
  });
  const job = { scenes, steps: opt("steps", 30), frames: opt("frames", 81), width: opt("width", 480), height: opt("height", 832),
    budget_s: opt("budget", 10.5 * 3600) };
  if (process.argv.includes("--fast")) Object.assign(job, { model: "FastVideo/FastWan2.2-TI2V-5B-FullAttn-Diffusers",
    steps: opt("steps", 3), guidance: 1.0 });
  const text = fs.readFileSync(path.join(HERE, "kaggle_motion.py"), "utf8").replace('"__JOB__"', JSON.stringify(JSON.stringify(job)));
  const r = await call("SaveKernel", { slug: `${USER}/${SLUG}`, newTitle: SLUG, text, language: "python", kernelType: "script",
    isPrivate: true, enableGpu: true, enableInternet: true, ...(MACHINE ? { machineShape: MACHINE } : {}) });
  if (r.error || !r.url) throw new Error(`Kaggle refused the push: ${JSON.stringify(r)}`);
  console.log("pushed:", r.url, "version", r.versionNumber, `(${scenes.length} clips)`);
} else if (cmd === "voice") {
  // voice <series.json> <first-last>: every scene's voice on the Kaggle GPU (kaggle_voice.py), same parts as film.mjs.
  const series = JSON.parse(fs.readFileSync(file, "utf8"));
  const [a, b] = list.split("-").map(Number);
  const gender = series.voice === "ai-male" ? "male" : "female";
  const NARR = series.parler_desc || "Divya speaks very slowly and softly, like an emotional storyteller, with natural pauses, very clear audio with no background noise.";
  const scenes = [];
  for (let e = a; e <= (b || a); e++) series.episodes[e - 1].scenes.forEach((sc, i) => {
    const whos = [].concat(sc.who || []);
    const bits = whos.length ? sc.narration.split(/'([^']+)'/) : [sc.narration];
    const parts = [];
    bits.forEach((text, k) => {
      if (!text.trim() || !/[\p{L}\p{N}]/u.test(text)) return;
      const c = k % 2 ? series.cast?.[whos[Math.min((k - 1) / 2, whos.length - 1)]] : null;
      const desc = c ? c.parler_desc || `${String(c.voice || "").startsWith("hm") ? "Rohit" : "Rani"} speaks slowly and naturally with real emotion, very clear audio with no background noise.` : NARR;
      parts.push({ text: text.trim(), desc });
    });
    scenes.push({ name: `e${e}-s${i + 1}`, parts });
  });
  // --only 4.2,5.4: just these scenes (a voice the auto check did not like); --seed N: another take of the voice.
  const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1].split(",").map((r) => `e${r.replace(".", "-s")}`) : null;
  if (only) scenes.splice(0, scenes.length, ...scenes.filter((x) => only.includes(x.name)));
  const text = fs.readFileSync(path.join(HERE, "kaggle_voice.py"), "utf8").replace('"__JOB__"', JSON.stringify(JSON.stringify({ scenes, gender, seed: opt("seed", 7) })));
  const r = await call("SaveKernel", { slug: `${USER}/${SLUG}`, newTitle: SLUG, text, language: "python", kernelType: "script",
    isPrivate: true, enableGpu: true, enableInternet: true });
  if (r.error || !r.url) throw new Error(`Kaggle refused the push: ${JSON.stringify(r)}`);
  console.log("pushed:", r.url, "version", r.versionNumber, `(${scenes.length} voices)`);
} else if (cmd === "status") {
  const r = await call("GetKernelSessionStatus", { userName: USER, kernelSlug: SLUG });
  console.log(typeof r.status === "number" ? STATUS[r.status] : r.status || "queued", r.failureMessage || "");
} else if (cmd === "fetch") {
  const slug = path.basename(file, ".json");
  const r = await call("ListKernelSessionOutput", { userName: USER, kernelSlug: SLUG });
  if (r.log) fs.writeFileSync(path.join(HERE, ".state", `kaggle-${SLUG}.log`), typeof r.log === "string" ? r.log : JSON.stringify(r.log));
  for (const f of r.files || []) {
    const name = f.fileName || f.file_name;
    if (!/^e\d+-s\d+\.(mp4|wav)$/.test(name)) continue;
    const res = await fetch(f.url);
    if (!res.ok) { console.log(`  ${name}: download failed (${res.status})`); continue; }
    const out = path.join(HERE, ".state", `${slug}-${name.replace(".mp4", ".motion.mp4")}`); // voices: <slug>-eN-sM.wav
    fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
    console.log("  got", out);
  }
} else {
  console.error("Unknown command", cmd);
  process.exit(2);
}
