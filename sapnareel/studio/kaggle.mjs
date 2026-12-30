#!/usr/bin/env node
// KahaniTV Studio: makes real moving clips on a free Kaggle GPU (kaggle_motion.py), then fetches them.
//
//   KAGGLE_USER=name KAGGLE_API_TOKEN=... node kaggle.mjs push series/aakhri-chitthi.json 1.1,1.2 [--steps 30 --frames 81]
//   KAGGLE_USER=name KAGGLE_API_TOKEN=... node kaggle.mjs paint series/kali-gufa.json 3-6   (pictures, kaggle_paint.py)
//   KAGGLE_USER=name KAGGLE_API_TOKEN=... node kaggle.mjs status
//   KAGGLE_USER=name KAGGLE_API_TOKEN=... node kaggle.mjs fetch series/aakhri-chitthi.json
//
// The pictures are read from this public GitHub repository (studio/series/<series>-pictures/eN-sM.jpg).
// Clips are saved as studio/.state/<series>-eN-sM.motion.mp4; film.mjs uses them when present.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { picturePrompt } from "./picprompt.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API = "https://www.kaggle.com/api/v1/kernels.KernelsApiService";
const USER = process.env.KAGGLE_USER;
const TOKEN = process.env.KAGGLE_API_TOKEN;
const SLUG = process.env.KAGGLE_SLUG || "kahanitv-motion";
// The branch that holds the present pictures: on main there may be older ones (the clips of 30 Dec 2026 were made from those).
const RAW = process.env.PICTURES_BASE
  || `https://raw.githubusercontent.com/nitishchoudhary99/uber-project-bi/${process.env.PICTURES_BRANCH || "main"}/sapnareel/studio/series`;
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

/** fetch that waits as long as Kaggle asks (Retry-After) when it says "too many requests". */
async function patient(url, options) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, options);
    if (res.status !== 429 || i === (cmd === "status" || url.startsWith(API) ? 0 : 4)) return res; // a question to the API can wait for the next round, a file cannot
    await new Promise((r) => setTimeout(r, (Math.min(120, Number(res.headers.get("retry-after")) || 30) + 2) * 1000));
  }
}

async function call(method, body) {
  const res = await patient(`${API}/${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  // "Too many requests": how long Kaggle wants us to wait is written down, so that the next question comes after that.
  if (res.status === 429) fs.appendFileSync(path.join(HERE, ".state", "kaggle-429.log"), `${new Date().toISOString()} ${method} ${SLUG} ${JSON.stringify(Object.fromEntries([...res.headers].filter(([k]) => /retry|limit|quota/i.test(k))))}\n`);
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
    // --tries N: the same movement N times with other seeds, one after the other in the file; the best one is cut out.
    const tries = opt("tries", 1);
    if (!shots && tries > 1) return { name: `e${e}-s${s}`, motion, shots: Array(tries).fill(motion), image_url: `${RAW}/${slug}-pictures/e${e}-s${s}.jpg` };
    return { name: `e${e}-s${s}`, motion, shots, image_url: `${RAW}/${slug}-pictures/e${e}-s${s}.jpg` };
  });
  const job = { scenes, steps: opt("steps", 30), frames: opt("frames", 81), width: opt("width", 480), height: opt("height", 832), seed: opt("seed", 42),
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
      const man = String(c?.voice || "").startsWith("hm");
      parts.push({ text: text.trim(), desc, ref: c ? c.voice_ref || (man ? "rohit" : "rani") : "divya" });
    });
    // The feeling of the scene: its own mood, or the episode's (a horror story is told with fear in the voice).
    scenes.push({ name: `e${e}-s${i + 1}`, parts, mood: sc.mood || (series.episodes[e - 1].mood === "horror" ? "dar" : undefined) });
  });
  // --only 4.2,5.4: just these scenes (a voice the auto check did not like); --seed N: another take of the voice.
  const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1].split(",").map((r) => `e${r.replace(".", "-s")}`) : null;
  if (only) scenes.splice(0, scenes.length, ...scenes.filter((x) => only.includes(x.name)));
  // --local DIR: speak on this machine's CPU instead of the Kaggle GPU (when Kaggle is busy or stuck).
  // --human: Divya cloned by Chatterbox with real feeling (human_voice.py). The default for new voices: HUMAN_VOICE=1.
  const human = process.argv.includes("--human") || process.env.HUMAN_VOICE === "1";
  const VOICES = [...new Set(scenes.flatMap((x) => x.parts.map((p) => p.ref)))];
  if (human && process.argv.includes("--local")) {
    const refs = Object.fromEntries(VOICES.map((v) => [v, path.join(HERE, "voices", `${v}.flac`)]));
    execFileSync(process.env.HUMAN_PYTHON || "python3", [path.join(HERE, "human_voice.py")], { stdio: "inherit", env: {
      // While films are made on the same machine, waiting threads must sleep, not spin: a step of the voice took 2.5 s with
      // four spinning threads and 0.23 s with two that sleep (0.32 s with four). The sound is the same.
      OMP_NUM_THREADS: "2", OMP_WAIT_POLICY: "PASSIVE", GOMP_SPINCOUNT: "0", ...process.env,
      VOICE_OUT: path.resolve(process.argv[process.argv.indexOf("--local") + 1]), KAHANITV_JOB: JSON.stringify({ scenes, refs, seed: opt("seed", 7), takes: opt("takes", 4) }) } });
    process.exit(0);
  }
  if (human) {
    const base = `https://raw.githubusercontent.com/nitishchoudhary99/uber-project-bi/${process.env.VOICES_BRANCH || "main"}/sapnareel/studio/voices`;
    const refs = Object.fromEntries(VOICES.map((v) => [v, `${base}/${v}.flac`]));
    const text = fs.readFileSync(path.join(HERE, "human_voice.py"), "utf8").replace('"__JOB__"', JSON.stringify(JSON.stringify({ scenes, refs, seed: opt("seed", 7), takes: opt("takes", 4) })));
    // On Kaggle's processors, not the GPU: slower, but there is no queue and no weekly limit.
    const r = await call("SaveKernel", { slug: `${USER}/${SLUG}`, newTitle: SLUG, text, language: "python", kernelType: "script",
      isPrivate: true, enableGpu: process.argv.includes("--gpu"), enableInternet: true });
    if (r.error || !r.url) throw new Error(`Kaggle refused the push: ${JSON.stringify(r)}`);
    console.log("pushed:", r.url, "version", r.versionNumber, `(${scenes.length} voices)`);
    process.exit(0);
  }
  if (process.argv.includes("--local")) {
    execFileSync("python3", [path.join(HERE, "kaggle_voice.py")], { stdio: "inherit", env: { ...process.env, VOICE_OUT: process.argv[process.argv.indexOf("--local") + 1], KAHANITV_JOB: JSON.stringify({ scenes, gender, seed: opt("seed", 7) }) } });
    process.exit(0);
  }
  const text = fs.readFileSync(path.join(HERE, "kaggle_voice.py"), "utf8").replace('"__JOB__"', JSON.stringify(JSON.stringify({ scenes, gender, seed: opt("seed", 7) })));
  const r = await call("SaveKernel", { slug: `${USER}/${SLUG}`, newTitle: SLUG, text, language: "python", kernelType: "script",
    isPrivate: true, enableGpu: true, enableInternet: true });
  if (r.error || !r.url) throw new Error(`Kaggle refused the push: ${JSON.stringify(r)}`);
  console.log("pushed:", r.url, "version", r.versionNumber, `(${scenes.length} voices)`);
} else if (cmd === "paint") {
  // paint <series.json> <first-last>: every picture these episodes still miss (cast portraits first), on the Kaggle
  // GPU with the same model and prompts as film.mjs. fetch puts them in series/<series>-pictures/, where film.mjs
  // picks them up instead of asking Cloudflare.
  const series = JSON.parse(fs.readFileSync(file, "utf8"));
  const slug = path.basename(file, ".json");
  const keep = path.join(path.dirname(path.resolve(file)), `${slug}-pictures`);
  const [a, b] = list.split("-").map(Number);
  const have = (name) => fs.existsSync(path.join(keep, `${name}.jpg`));
  const refName = (r) => (/^\d+\.\d+$/.test(r) ? `e${r.replace(".", "-s")}` : `cast-${r}`);
  const jobs = [], seen = new Set();
  const add = (name, scene) => {
    if (have(name) || seen.has(name)) return;
    for (const r of scene.refs || []) if (!/^\d+\.\d+$/.test(r) && series.cast?.[r]) add(`cast-${r}`, series.cast[r]);
    seen.add(name);
    jobs.push({ name, prompt: picturePrompt(series, scene).prompt, refs: (scene.refs || []).map(refName) });
  };
  for (let e = a; e <= (b || a); e++) series.episodes[e - 1].scenes.forEach((sc, i) => add(`e${e}-s${i + 1}`, sc));
  // The series poster's art (film.mjs paints it with episode 1), same prompt as film.mjs.
  if (a === 1 && series.poster) add("poster-art", { ...series.poster,
    image_prompt: `${series.poster.image_prompt}, movie poster key art, the upper third left dark and empty for the title` });
  if (!jobs.length) { console.log("Nothing to paint."); process.exit(0); }
  const base = process.env.PICTURES_BASE || `https://raw.githubusercontent.com/nitishchoudhary99/uber-project-bi/${process.env.PICTURES_BRANCH || "main"}/sapnareel/studio/series/${slug}-pictures`;
  const text = fs.readFileSync(path.join(HERE, "kaggle_paint.py"), "utf8").replace('"__JOB__"', JSON.stringify(JSON.stringify({ base, jobs })));
  const r = await call("SaveKernel", { slug: `${USER}/${SLUG}`, newTitle: SLUG, text, language: "python", kernelType: "script",
    isPrivate: true, enableGpu: true, enableInternet: true, ...(MACHINE ? { machineShape: MACHINE } : {}) });
  if (r.error || !r.url) throw new Error(`Kaggle refused the push: ${JSON.stringify(r)}`);
  console.log("pushed:", r.url, "version", r.versionNumber, `(${jobs.length} pictures)`);
} else if (cmd === "repaint") {
  // repaint <slug:e.s,slug:e.s,...> [--gpu]: scenes of series/repaint.json with their new description, any series
  // together. "fetch --repaint" lays them in .state/repaint/<slug>/, where repaint.py takes them from.
  const todo = JSON.parse(fs.readFileSync(path.join(HERE, "series", "repaint.json"), "utf8"));
  const raw = `https://raw.githubusercontent.com/nitishchoudhary99/uber-project-bi/${process.env.PICTURES_BRANCH || "main"}/sapnareel/studio/series`;
  // --takes 3: three pictures of every scene (<name>--t1.jpg ...), the best one is chosen by eye.
  const takes = opt("takes", 1);
  const jobs = file.split(",").flatMap((x) => Array.from({ length: takes }, (_, t) => [x, t + 1])).map(([x, t]) => {
    const [slug, key] = x.split(":");
    const { prompt, refs, looks } = todo[slug][key];
    const series = JSON.parse(fs.readFileSync(path.join(HERE, "series", `${slug}.json`), "utf8"));
    const [e, s] = key.split(".").map(Number);
    return { name: `${slug}--e${e}-s${s}${takes > 1 ? `--t${t}` : ""}`, prompt: picturePrompt(series, { image_prompt: prompt, refs, looks }).prompt,
      refs: refs.map((r) => `${raw}/${slug}-pictures/cast-${r}.jpg`), seed: 2000 + opt("seed", 0) * 100 + e * 10 + s + (t - 1) * 1009 };
  });
  const gpu = process.argv.includes("--gpu");
  const job = { jobs, sizes: [[640, 1120], [512, 896]], budget_s: opt("budget", 11 * 3600) };
  const text = fs.readFileSync(path.join(HERE, "kaggle_paint.py"), "utf8").replace('"__JOB__"', JSON.stringify(JSON.stringify(job)));
  const r = await call("SaveKernel", { slug: `${USER}/${SLUG}`, newTitle: SLUG, text, language: "python", kernelType: "script",
    isPrivate: true, enableGpu: gpu, enableInternet: true, ...(MACHINE ? { machineShape: MACHINE } : {}) });
  if (r.error || !r.url) throw new Error(`Kaggle refused the push: ${JSON.stringify(r)}`);
  console.log("pushed:", r.url, "version", r.versionNumber, `(${jobs.length} pictures)`);
} else if (cmd === "status") {
  const r = await call("GetKernelSessionStatus", { userName: USER, kernelSlug: SLUG });
  console.log(typeof r.status === "number" ? STATUS[r.status] : r.status || "queued", r.failureMessage || "");
} else if (cmd === "fetch") {
  const slug = path.basename(file || "", ".json");
  const r = await call("ListKernelSessionOutput", { userName: USER, kernelSlug: SLUG });
  if (r.log) fs.writeFileSync(path.join(HERE, ".state", `kaggle-${SLUG}.log`), typeof r.log === "string" ? r.log : JSON.stringify(r.log));
  for (const f of r.files || []) {
    const name = f.fileName || f.file_name;
    const again = name.match(/^([\w-]+?)--(e\d+-s\d+(?:--t\d)?\.jpg)$/);
    if (again) { // painted again: waits until repaint.py takes the old picture away
      const out = path.join(HERE, ".state", "repaint", again[1], again[2]);
      if (fs.existsSync(out)) continue;
      const res = await patient(f.url);
      if (!res.ok) { console.log(`  ${name}: download failed (${res.status})`); continue; }
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
      console.log("  got", out);
      continue;
    }
    if (!/^(e\d+-s\d+|cast-[\w-]+|poster-art)\.(mp4|wav|jpg|json)$/.test(name)) continue;
    const to = process.argv.includes("--to") ? process.argv[process.argv.indexOf("--to") + 1] : null;
    if (to && fs.existsSync(path.join(to, name))) continue; // a voice that is here (recorded on this machine meanwhile) stays
    const res = await patient(f.url);
    if (!res.ok) { console.log(`  ${name}: download failed (${res.status})`); continue; }
    if (name.endsWith(".jpg")) { // pictures go where film.mjs keeps them; one already there is not replaced
      const keep = path.join(path.dirname(path.resolve(file)), `${slug}-pictures`, name);
      if (fs.existsSync(keep)) continue;
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.writeFileSync(keep, Buffer.from(await res.arrayBuffer()));
      console.log("  got", keep);
      continue;
    }
    // voices: <slug>-eN-sM.wav; with --to DIR they wait there as eN-sM.wav and the present ones stay
    const dir = process.argv.includes("--to") ? process.argv[process.argv.indexOf("--to") + 1] : null;
    if (dir) fs.mkdirSync(dir, { recursive: true });
    const out = dir ? path.join(dir, name) : path.join(HERE, ".state", `${slug}-${name.replace(".mp4", ".motion.mp4")}`);
    fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
    console.log("  got", out);
  }
} else {
  console.error("Unknown command", cmd);
  process.exit(2);
}
