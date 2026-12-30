#!/usr/bin/env node
// KahaniTV Studio: turns a series script (studio/series/*.json) into finished vertical films (1080x1920 MP4),
// one per episode: AI pictures (Cloudflare Workers AI, Flux 2 klein, with earlier pictures as references so
// the characters keep their faces), the free AI narration (voice.mjs), slow camera moves, cross-fades,
// Hindi/English subtitles, a soft music bed, title and end cards, film grain.
//
//   CF_ACCOUNT_ID=... CF_API_TOKEN=... node film.mjs series/aakhri-chitthi.json [--episodes 1,2]
//
// Needs ffmpeg (with libass) and a Devanagari font such as Noto Sans Devanagari (apt install fonts-noto-core).
// Everything is kept in studio/.state/, so a re-run only makes what is missing.
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { speak } from "./voice.mjs";
import { geminiSpeak, geminiPaint } from "./gemini.mjs";
import { picturePrompt } from "./picprompt.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--") && a.endsWith(".json"));
if (!file) {
  console.error("Usage: node film.mjs series/<name>.json [--episodes 1,2]");
  process.exit(2);
}
const series = JSON.parse(fs.readFileSync(file, "utf8"));
const slug = path.basename(file, ".json");
const PREP = args.includes("--prep");
const pick = args.includes("--episodes") ? args[args.indexOf("--episodes") + 1].split(",").map(Number) : null;
const STATE = path.join(HERE, ".state");
const WORK = path.join(STATE, args.includes("--flat") ? "film" : "film3d", slug);
fs.mkdirSync(WORK, { recursive: true });

const MODEL = "@cf/black-forest-labs/flux-2-klein-4b";
let cfOff = process.env.PICTURES === "gemini"; // true once Cloudflare's free daily images run out
const W = 1080, H = 1920, FPS = 30;
const XF = 0.3; // cross-fade seconds: short, because two pictures over each other look like a blurred one
const LEAD = 0.6; // picture before the voice starts
const TAIL = series.pause ?? 0.9; // picture after the voice ends (the next cross-fade eats part of it)
const SPEED = series.voice_speed ?? 1; // narration speed, below 1 is slower

const ff = (...a) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...a], { stdio: ["ignore", "inherit", "inherit"] });
const sh = (bin, a) => execFileSync(bin, a, { encoding: "utf8" }).trim();
const pic = (e, s) => path.join(STATE, `${slug}-e${e}-s${s}.jpg`);
const castPic = (key) => path.join(STATE, `${slug}-cast-${key}.jpg`);
/** A ref is "episode.scene" (an earlier picture) or a cast key (a clean portrait of one character). */
const refFile = (r) => (/^\d+\.\d+$/.test(r) ? pic(...r.split(".").map(Number)) : castPic(r));
const wav = (e, s) => path.join(STATE, `${slug}-e${e}-s${s}.wav`);
const secondsOf = (f) => Number(sh("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]));

// ---------- 1. Pictures ----------

// Every picture is also kept (smaller) in series/<series>-pictures/, which is committed: a fresh checkout reuses
// them instead of painting again, and kaggle.mjs reads them from there.
const KEEP = path.join(path.dirname(path.resolve(file)), `${slug}-pictures`);
const kept = (out) => path.join(KEEP, path.basename(out).slice(slug.length + 1));

/**
 * Cloudflare is out for the day: paint what episode `e` is missing on the free Kaggle GPU (kaggle.mjs paint),
 * one Kaggle notebook per series. True once the pictures are back in series/<series>-pictures/.
 */
async function kagglePaint(e) {
  const env = { ...process.env, KAGGLE_SLUG: `kahanitv-paint-${slug}`.slice(0, 50),
    PICTURES_BRANCH: process.env.PICTURES_BRANCH || "ccr-74969fd4-ff9ez3" };
  const run = (...a) => execFileSync("node", [path.join(HERE, "kaggle.mjs"), ...a], { env, encoding: "utf8" });
  if (process.env.LOCAL_VOICE === "1") return false; // Kaggle is stuck: don't wait hours in its queue
  try {
    if (!/pushed/.test(run("paint", file, `${e}-${e}`))) return false;
    for (let t = 0; t < 120; t++) { // up to 2 hours in the queue and painting
      await new Promise((r) => setTimeout(r, 60000));
      const st = run("status");
      if (/complete/.test(st)) { run("fetch", file); return true; }
      if (/error|cancel/.test(st)) return false;
    }
  } catch (err) { console.error(`  Kaggle painting failed: ${String(err.message).slice(0, 200)}`); }
  return false;
}

async function paint(e, s, scene, out = pic(e, s), label = `${e}.${s}`) {
  if (fs.existsSync(out)) return;
  if (fs.existsSync(kept(out))) {
    fs.copyFileSync(kept(out), out);
    return;
  }
  for (const r of scene.refs || []) if (!/^\d+\.\d+$/.test(r) && series.cast?.[r]) await paint(0, 0, series.cast[r], castPic(r), `cast ${r}`);
  const refs = (scene.refs || []).map(refFile);
  const { prompt, body, who } = picturePrompt(series, scene);
  // Cloudflare charges by 512 px tile, in and out. So: paint at 512x896 (2 tiles instead of 6) and send each
  // cast portrait as one 512x512 face crop (1 tile instead of 6), then upscale here. About a third of the neurons
  // per picture, so three times the pictures from the same free daily allowance, faces kept.
  const form = new FormData();
  form.append("prompt", prompt);
  form.append("width", "512");
  form.append("height", "896");
  refs.forEach((r, i) => {
    const small = `${out}.ref${i}.jpg`;
    const face = path.basename(r).includes("-cast-");
    ff("-i", r, "-vf", face ? "scale=512:-2,crop=512:512:0:0" : "scale=512:896:force_original_aspect_ratio=decrease", "-q:v", "3", small);
    form.append(`input_image_${i}`, new Blob([fs.readFileSync(small)], { type: "image/jpeg" }), path.basename(r));
    fs.rmSync(small);
  });
  for (let attempt = 1; ; attempt++) {
    if (cfOff) { // Cloudflare's free images are used up today: our own Gemini key paints instead
      const img = await geminiPaint(prompt, refs, fs);
      const tmp = out + ".g.png";
      let by = "Gemini";
      if (img) fs.writeFileSync(tmp, img);
      else if (process.env.KAGGLE_USER && (e > 0 || label === "poster" || label.startsWith("cast ")) && await kagglePaint(e || 1) && fs.existsSync(kept(out))) {
        fs.copyFileSync(kept(out), out); // painted on the Kaggle GPU with the same model, prompt and references
        console.log(`  picture ${label} (Kaggle)`);
        return;
      } else if (refs.length || !scene.image_prompt) {
        // Characters must keep their faces, and only Cloudflare / Gemini can follow the reference pictures.
        // So a scene with people (or a cast portrait) waits for Cloudflare's free images to come back
        // (00:00 UTC, 05:30 IST) instead of being painted by the local model with strangers' faces.
        const now = new Date();
        const wake = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 5);
        console.error(`  picture ${label} has characters: waiting for Cloudflare until ${new Date(wake).toISOString()}`);
        await new Promise((r) => setTimeout(r, wake - Date.now()));
        cfOff = false;
        continue;
      } else if (process.env.LOCAL_PAINT) { // scenery only, always free: a picture model on this machine
        by = "local";
        const short = `${body}.${who} ${series.style}, cinematic film still, dramatic natural lighting, highly detailed`;
        const [bin, ...pre] = process.env.LOCAL_PAINT.split(" ");
        execFileSync(bin, [...pre, short, tmp], { stdio: ["ignore", "ignore", "inherit"] });
      } else throw new Error("Cloudflare's daily image limit is used up and Gemini could not paint either; set LOCAL_PAINT or run again after 05:30 IST.");
      ff("-i", tmp, "-vf", "scale=768:1344:force_original_aspect_ratio=increase:flags=lanczos,crop=768:1344", "-q:v", "2", out);
      fs.rmSync(tmp);
      fs.mkdirSync(KEEP, { recursive: true });
      ff("-i", out, "-q:v", "3", kept(out));
      console.log(`  picture ${label} (${by})`);
      return;
    }
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/ai/run/${MODEL}`, {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.CF_API_TOKEN}` },
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.result?.image) {
      fs.writeFileSync(out + ".s.jpg", Buffer.from(data.result.image, "base64"));
      ff("-i", out + ".s.jpg", "-vf", "scale=768:1344:flags=lanczos,unsharp=5:5:0.6:5:5:0", "-q:v", "2", out);
      fs.rmSync(out + ".s.jpg");
      fs.mkdirSync(KEEP, { recursive: true });
      ff("-i", out, "-q:v", "3", kept(out));
      console.log(`  picture ${label}`);
      return;
    }
    const msg = JSON.stringify(data.errors || data).slice(0, 300);
    if (/4006|daily free allocation/i.test(msg)) {
      console.error("Cloudflare's free image limit is used up today: switching to Gemini.");
      cfOff = true;
      continue;
    }
    if (attempt >= 3) throw new Error(`Picture ${label} failed (${res.status}): ${msg}`);
    await new Promise((r) => setTimeout(r, 3000 * attempt));
  }
}

// ---------- 2. Film ----------

const assTime = (t) => {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, s = Math.floor(cs / 100) % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
};
const assText = (t) => t.replace(/[{}\\]/g, "");

/** Narration cut into short subtitle lines (by clause, then about 7 words), timed by length. */
function subtitleLines(text, start, seconds) {
  const clauses = text.replace(/\s+/g, " ").split(/(?<=[,।.!?…])\s+/).filter(Boolean);
  const lines = [];
  for (const c of clauses) {
    const words = c.split(" ");
    const n = Math.ceil(words.length / 7);
    const per = Math.ceil(words.length / n);
    for (let i = 0; i < words.length; i += per) lines.push(words.slice(i, i + per).join(" "));
  }
  const weight = (l) => [...l].length + 6; // a little time for every line, plus its length
  const total = lines.reduce((a, l) => a + weight(l), 0);
  let t = start;
  return lines.map((l) => {
    const d = (seconds * weight(l)) / total;
    const out = { from: t, to: t + d, text: l.replace(/[,।]$/, "") };
    t += d;
    return out;
  });
}

// 3D motion (motion.py): Depth Anything V2 Small, Apache-2.0. "--flat" uses the plain 2D zoom/pan instead.
const DEPTH_URL = "https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/4472b7362082ad9968fee890ca0f1e5aca36b93d/onnx/model.onnx";
const DEPTH = path.join(process.env.KAHANITV_VOICE_CACHE || path.join(HERE, ".cache"), "depth-anything-v2-small.onnx");
const FLAT = args.includes("--flat");
const HUMAN = process.env.HUMAN_VOICE === "1"; // Divya as a person tells it (human_voice.py), see kaggle.mjs voice --human

async function depthModel() {
  if (FLAT || fs.existsSync(DEPTH)) return;
  console.log("Downloading the depth model (99 MB, once)…");
  const res = await fetch(DEPTH_URL);
  if (!res.ok) throw new Error(`Depth model download failed (${res.status})`);
  fs.mkdirSync(path.dirname(DEPTH), { recursive: true });
  fs.writeFileSync(`${DEPTH}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${DEPTH}.part`, DEPTH);
}

// Every picture is made crisp before it is filmed (sharpen.py: Real-ESRGAN's small general model, BSD-3-Clause).
const SHARP_URL = "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/";
const [SHARP, LIGHT] = ["realesr-general-x4v3.pth", "realesr-general-wdn-x4v3.pth"].map((f) => path.join(path.dirname(DEPTH), f));

async function sharpModel() {
  for (const f of [SHARP, LIGHT]) {
    if (fs.existsSync(f)) continue;
    const res = await fetch(SHARP_URL + path.basename(f));
    if (!res.ok) throw new Error(`Sharpening model download failed (${res.status})`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(`${f}.part`, Buffer.from(await res.arrayBuffer()));
    fs.renameSync(`${f}.part`, f);
  }
}

/** The crisp copy of a picture (….hd.jpg) or motion clip (….hd.mp4). */
const hd = (f) => f.replace(/(\.motion)?\.(jpg|mp4)$/, "$1.hd.$2");

/** Makes the crisp copies that are missing or older than their picture, all in one go. */
function sharpen(files) {
  const todo = [...new Set(files)].filter((f) => fs.existsSync(f) && !(fs.existsSync(hd(f)) && fs.statSync(hd(f)).mtimeMs >= fs.statSync(f).mtimeMs));
  if (todo.length) execFileSync("python3", [path.join(HERE, "sharpen.py"), "--model", SHARP, "--light", LIGHT, ...todo.map((f) => `${f}=${hd(f)}`)], { stdio: ["ignore", "inherit", "inherit"] });
}

// The series' colours and the darker corners go into each scene's clip: the colours once into the still picture (colour
// balance frame by frame took half of the final pass), the corners in motion.py.
// OPEN: contrast in the middle and the lights, while the shadows keep their drawing. The plain contrast used before turned up
// to half of a dark picture into flat black, and corners at PI/5 took another quarter of the light: on a phone that looks blurred.
// The lift at 0.08-0.12 gives back what the corners take: a night picture whose own black sits at 20 of 255 went flat without it.
const OPEN = "curves=all='0/0 0.04/0.036 0.08/0.092 0.12/0.137 0.3/0.335 0.55/0.61 0.8/0.87 1/1'";
const GRADE = `${OPEN},${series.grade || "eq=saturation=1.05"}`;
const VIGNETTE = "vignette=PI/8";

// Scenes waiting to be filmed: several at once, one after the other left most of the machine idle.
const waiting = [];
const AT_ONCE = Number(process.env.SCENES_AT_ONCE || Math.max(1, os.cpus().length - 1));

async function filmWaiting() {
  const one = async () => {
    for (let job; (job = waiting.shift());) {
      const part = job.out.replace(/\.mp4$/, ".part.mp4"); // a clip that was cut off must not pass for a finished one
      const code = await new Promise((done) => spawn("python3", [...job.args, "--out", part], { stdio: ["ignore", "inherit", "inherit"] }).on("close", done));
      if (code) throw new Error(`motion.py failed (${code}) for ${job.out}`);
      fs.renameSync(part, job.out);
      fs.rmSync(job.graded);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, one));
}

function sceneClip(image, seconds, camera, out, { dim = false, fx = [], now = false } = {}) {
  sharpen([image]);
  image = hd(image);
  if (!FLAT) {
    const graded = out.replace(/\.mp4$/, "-g.png");
    ff("-i", image, "-vf", `scale=out_range=tv,format=yuv444p,${GRADE},format=bgr24`, "-frames:v", "1", graded);
    const args = [path.join(HERE, "motion.py"), "--image", image, "--graded", graded, "--vignette", "--seconds", seconds.toFixed(3),
      "--camera", camera, "--fx", fx.join(","), "--depth-model", DEPTH, ...(dim ? ["--dim"] : [])];
    if (now) {
      execFileSync("python3", [...args, "--out", out], { stdio: ["ignore", "inherit", "inherit"] });
      fs.rmSync(graded);
    } else waiting.push({ args, graded, out });
    return;
  }
  const n = Math.round(seconds * FPS);
  const p = `(on/${n})`;
  const move = {
    "zoom-in": [`1+0.14*${p}`, "iw/2-(iw/zoom/2)", "ih/2-(ih/zoom/2)"],
    "zoom-out": [`1.14-0.14*${p}`, "iw/2-(iw/zoom/2)", "ih/2-(ih/zoom/2)"],
    "pan-right": ["1.12", `(iw-iw/zoom)*${p}`, "ih/2-(ih/zoom/2)"],
    "pan-left": ["1.12", `(iw-iw/zoom)*(1-${p})`, "ih/2-(ih/zoom/2)"],
  }[camera] || ["1+0.08*" + p, "iw/2-(iw/zoom/2)", "ih/2-(ih/zoom/2)"];
  const vf = [
    "crop=ih*9/16:ih", // 9:16
    `scale=${W * 3}:${H * 3}:flags=lanczos`, // zoom from a big frame, so the slow move does not shake
    `zoompan=z='${move[0]}':x='${move[1]}':y='${move[2]}':d=${n}:s=${W}x${H}:fps=${FPS}`,
    dim ? "eq=brightness=-0.18" : null,
    GRADE,
    VIGNETTE,
    "format=yuv420p",
  ].filter(Boolean).join(",");
  ff("-i", image, "-vf", vf, "-frames:v", String(n), "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", out);
}

/**
 * A scene with a real-motion clip: the 3D camera move on the sharp picture first, then a dissolve into the
 * clip (which starts from that same picture), played a little slower so it fills more of the narration.
 */
function motionScene(image, moving, seconds, sc, out) {
  const SLOW = 0.75;
  const DIS = 0.3; // short, and with both pictures exactly on each other (align.py): 0.6 s of two sizes at once looked blurred
  sharpen([moving]);
  moving = hd(moving);
  const clipLen = secondsOf(moving) / SLOW;
  const motionPart = out.replace(/\.mp4$/, "-clip.mp4");
  const clip = (place = "") => ff("-i", moving, "-vf", `setpts=PTS/${SLOW},fps=${FPS},crop='min(iw,ih*9/16)':'min(ih,iw*16/9)',${place}scale=${W}:${H}:flags=lanczos,unsharp=5:5:0.6,${GRADE},${VIGNETTE},format=yuv420p`,
    "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", motionPart);
  clip();
  if (seconds <= clipLen + 1) {
    ff("-i", motionPart, "-vf", `tpad=stop_mode=clone:stop_duration=${seconds}`, "-t", seconds.toFixed(3),
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", out);
    return;
  }
  const stillLen = seconds - clipLen + DIS;
  const still = out.replace(/\.mp4$/, "-still.mp4");
  sceneClip(image, stillLen, "zoom-out", still, { fx: sc.fx, now: true });
  // The camera move ends a little closer than the clip begins: the clip is cut to the same part of the picture.
  const [last, first] = ["-last.png", "-first.png"].map((x) => out.replace(/\.mp4$/, x));
  ff("-sseof", (-DIS / 2 - 0.05).toFixed(2), "-i", still, "-frames:v", "1", last);
  ff("-ss", (DIS / 2).toFixed(2), "-i", motionPart, "-frames:v", "1", first);
  const [z, x, y] = sh("python3", [path.join(HERE, "align.py"), last, first]).split(" ").map(Number);
  [last, first].forEach((f) => fs.rmSync(f));
  if (z > 1.002) clip(`crop=iw/${z}:ih/${z}:iw*${x}:ih*${y},`);
  ff("-i", still, "-i", motionPart, "-filter_complex",
    `[0:v][1:v]xfade=transition=fade:duration=${DIS}:offset=${(stillLen - DIS).toFixed(3)},format=yuv420p[v]`,
    "-map", "[v]", "-t", seconds.toFixed(3), "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", out);
}

const CHORDS = {
  mystery: [[110, 130.81, 164.81], [87.31, 130.81, 174.61]],
  sad: [[110, 130.81, 164.81], [98, 146.83, 196]],
  romantic: [[87.31, 110, 130.81], [130.81, 164.81, 196]],
  happy: [[130.81, 164.81, 196], [98, 123.47, 146.83]],
  calm: [[130.81, 164.81, 196], [87.31, 110, 130.81]],
  adventure: [[98, 123.47, 146.83], [110, 130.81, 164.81]],
  epic: [[73.42, 110, 146.83], [87.31, 130.81, 174.61]],
  horror: [[55, 58.27, 82.41], [51.91, 55, 77.78]], // low clusters a semitone apart: unease
};

/** A soft pad that drifts between two chords: original, made from sine waves, free to use. */
function musicExpr(mood) {
  const [a, b] = CHORDS[mood] || CHORDS.calm;
  const tone = (fs) => fs.map((f) => `sin(2*PI*${f}*t)+0.35*sin(4*PI*${f}*t)`).join("+");
  const w = "(0.5+0.5*sin(2*PI*t/20))";
  const pad = `0.05*(0.8+0.2*sin(2*PI*t/7))*(${w}*(${tone(a)})+(1-${w})*(${tone(b)}))`;
  if (mood !== "horror") return pad;
  // A slow heartbeat under the drone: two soft low thumps every 1.6 s.
  const beat = "0.22*sin(2*PI*48*t)*(exp(-28*mod(t,1.6))+0.7*exp(-28*mod(t-0.28,1.6))*gte(mod(t,1.6),0.28))";
  return `${pad}+${beat}`;
}

// Scene sounds made from filtered noise (original, free): keyed by the scene's fx.
const AMBIENCE = {
  rain: { input: "anoisesrc=c=pink:a=0.5:r=48000", filter: "highpass=f=500,lowpass=f=9000,volume=0.22,aecho=0.6:0.4:60:0.2" },
  fog: { input: "anoisesrc=c=brown:a=0.9:r=48000", filter: "bandpass=f=420:w=380,tremolo=f=0.12:d=0.7,volume=0.35" },
  dust: { input: "anoisesrc=c=brown:a=0.5:r=48000", filter: "lowpass=f=260,volume=0.12" },
  // Heard from the narration as well as fx: night insects, wind, a crowd.
  night: { input: "aevalsrc='0.5*sin(2*PI*4300*t)*gt(sin(2*PI*28*t),0.2)*gt(sin(2*PI*0.6*t+sin(2*PI*0.13*t)),0.1)|0.5*sin(2*PI*4100*t)*gt(sin(2*PI*31*t+1),0.2)*gt(sin(2*PI*0.5*t+2),0.1)':s=48000", filter: "highpass=f=2500,volume=0.05" },
  wind: { input: "anoisesrc=c=pink:a=0.6:r=48000", filter: "bandpass=f=700:w=600,tremolo=f=0.18:d=0.8,volume=0.18" },
  crowd: { input: "anoisesrc=c=pink:a=0.6:r=48000", filter: "bandpass=f=900:w=900,tremolo=f=3:d=0.35,tremolo=f=0.4:d=0.4,volume=0.10" },
};
const AMB_WORDS = {
  rain: /बारिश|बरसात|बूँद|बूंद/,
  night: /रात|जंगल|झींगुर|अंधेरी रात/,
  wind: /हवा|आंधी|आँधी|तूफ़ान|तूफान/,
  crowd: /भीड़|बाज़ार|बाजार|मेला|लोगों की आवाज़/,
};
/** The scene's sounds: its fx plus what the narration describes (at most two, so it never gets busy). */
function sceneSounds(sc) {
  const set = new Set((sc.fx || []).filter((f) => AMBIENCE[f]));
  for (const [k, re] of Object.entries(AMB_WORDS)) if (re.test(sc.narration || "")) set.add(k);
  return [...set].slice(0, 2);
}

// Each scene's feeling picks its own music: fear, sorrow, love, anger, joy. sc.mood wins over the words.
const SCENE_MOODS = {
  dar: /डर|डरा|चीख|साया|परछाई|भूत|आत्मा|चुड़ैल|लाश|ख़ून|खून|सिहर|काँप|कांप|सन्नाटा|फुसफुस/,
  gussa: /गुस्स|ग़ुस्स|क्रोध|चिल्ला|थप्पड़|नफ़रत|नफरत|बदला|धमकी/,
  dukh: /आँसू|आंसू|रो |रोने|रोई|रोया|दुख|दुःख|मौत|बिछड़|अकेल|टूट गय|टूट गई|याद आ/,
  pyaar: /प्यार|प्रेम|मोहब्बत|इश्क|दिल|मुस्कुरा|हाथ थाम|गले लगा/,
  khushi: /खुश|ख़ुश|हँस|हंस|जश्न|शादी|त्योहार|दिवाली|होली/,
};
const MOOD_PROMPTS = {
  dar: "dark Indian horror score, low drones, eerie strings, distant temple bells, tension, no drums",
  gussa: "intense Indian cinematic tension music, heavy tabla, low strings, rising, dramatic",
  dukh: "sad Indian film music, slow bansuri flute and sarangi, soft strings, heartbreaking",
  pyaar: "romantic Indian film music, gentle sitar and bansuri, soft piano, warm strings, tender",
  khushi: "joyful Indian folk music, light tabla, sitar and shehnai, warm and bright",
};
function sceneMood(sc) {
  if (sc.mood && MOOD_PROMPTS[sc.mood]) return sc.mood;
  for (const [k, re] of Object.entries(SCENE_MOODS)) if (re.test(sc.narration || "")) return k;
  return null;
}
/** A mood's score, made once per series with MusicGen and shared by all its episodes. */
/**
 * Music made once per prompt and shared: an episode or series asking for the same music gets the same loop
 * (STATE/music-<hash>.wav) instead of half an hour of MusicGen on the CPU again.
 */
// Busy prompts (tabla, heartbeat drums, shehnai) came out cluttered under the voice. Every score is asked for
// as a quiet underscore: few instruments, slow, no drums or vocals, so it sits behind the story.
const UNDERSCORE = ", minimal soft ambient underscore for a spoken story, sparse, slow, no drums, no percussion, no vocals, gentle";
function makeMusic(prompt, f) {
  prompt = prompt.replace(/,?\s*(heavy |tense |light |heartbeat )?(tabla|drum|drums|percussion)\b[^,]*/gi, "") + UNDERSCORE;
  const shared = path.join(STATE, `music-${crypto.createHash("sha1").update(prompt).digest("hex").slice(0, 12)}.wav`);
  if (!fs.existsSync(shared)) {
    const [py, script] = process.env.MUSICGEN.split(" ");
    execFileSync(py, ["-I", script, prompt, `${shared}.part.wav`, "30"], { stdio: ["ignore", "ignore", "inherit"] });
    fs.renameSync(`${shared}.part.wav`, shared); // gen.py makes it a seamless loop
  }
  fs.copyFileSync(shared, f);
}

function moodScore(mood) {
  const f = path.join(STATE, `${slug}-mood-${mood}.wav`);
  if (fs.existsSync(f)) return f;
  if (!process.env.MUSICGEN) return null;
  try {
    makeMusic(MOOD_PROMPTS[mood], f);
    return f;
  } catch (err) { console.error(`  ${mood} score failed: ${err.message.slice(0, 100)}`); return null; }
}
// The cliffhanger hit: a deep falling boom with a breath of noise, as the last scene cuts to the end card.
const STINGER = { input: "aevalsrc='0.9*sin(2*PI*(62-30*t)*t)*exp(-2.2*t)+0.25*sin(2*PI*(124-50*t)*t)*exp(-4*t)':s=48000:d=3", filter: "lowpass=f=900,volume=1.4", hit: true };

const MUSIC_PROMPTS = {
  horror: "dark cinematic horror film score, low drones, eerie strings, distant temple bells, slow tension, no drums",
  mystery: "cinematic mystery film score, soft piano, sustained strings, sarangi, slow and haunting, misty mood",
  drama: "emotional cinematic Indian film score, gentle piano and sarangi, warm strings, slow and tender, melancholic",
  calm: "soft ambient cinematic piano and strings, peaceful, slow",
};

/** The episode's score: made once with MusicGen (env MUSICGEN = "python script.py") from ep.music, series.music or the mood. */
function scoreFile(e, ep) {
  const f = path.join(STATE, `${slug}-e${e}-score.wav`);
  if (fs.existsSync(f)) return f;
  if (!process.env.MUSICGEN) return null;
  const prompt = ep.music || series.music || MUSIC_PROMPTS[ep.mood] || MUSIC_PROMPTS.calm;
  try {
    makeMusic(prompt, f);
    return f;
  } catch (err) { console.error(`  score failed, using the pad: ${err.message.slice(0, 100)}`); return null; }
}

// Horror: the score plays only where the scene is frightening (or sc.music is "on"); calm scenes keep just
// their room sound, so the fear lands when it comes. Other moods: music throughout unless sc.music is "off".
const DREAD = /डर|डरा|चीख|अंधेर|अँधेर|साया|साए|परछाई|खून|ख़ून|लाश|भूत|आत्मा|चुड़ैल|श्राप|शाप|तांत्रिक|भैरव|कांप|काँप|सन्नाटा|सिहर|फुसफुस|अचानक|मौत|मर |मरी|कंकाल|हड्डी|चिल्ला|रोने की आवाज़|ठंडी हवा|109|एक सौ नौ|पीछे से|कोई है/;
function musicOn(sc, ep) {
  if (sc.music === "on") return true;
  if (sc.music === "off") return false;
  return ep.mood === "horror" ? DREAD.test(sc.narration) : true;
}
/** A volume curve that rises into each music range and falls out of it (1.5 s, or a range's own [a, b, in, out]). */
function musicGate(ranges, total) {
  if (!ranges.length) return "volume=0,";
  const r = (a, b, i = 1.5, o = 1.5) => `min(1,max(0,(t-${a.toFixed(2)})/${i}))*min(1,max(0,(${b.toFixed(2)}-t)/${o}))`;
  return `volume='min(1,${ranges.map(([a, b, i, o]) => r(a, b, i, o)).join("+")})':eval=frame,`;
}

async function film(e, ep) {
  const dir = path.join(WORK, `e${e}-open`); // scene clips from the crisp pictures, in the series' colours (autofix.py knows this name)
  const look = crypto.createHash("sha1").update([GRADE, VIGNETTE, fs.readFileSync(path.join(HERE, "motion.py"))].join("|")).digest("hex");
  const seen = path.join(dir, "look.txt"); // clips made in other colours or with another camera are never used again
  if (!fs.existsSync(seen) || fs.readFileSync(seen, "utf8") !== look) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(seen, look);
  sharpen([...(series.recap && e > 1 ? [pic(e - 1, series.episodes[e - 2].scenes.length)] : []), ...ep.scenes.map((_, i) => pic(e, i + 1))]);
  const clips = [];
  const events = [];
  const voices = [];
  const scary = []; // [from, to] of scenes where the score plays (horror: only the frightening ones)
  const moods = {}; // mood -> [from, to] of scenes whose feeling has its own music
  const amb = []; // scene sounds (rain, wind, room) at their places on the timeline
  let at = 0; // where the next clip starts on the timeline

  const [seriesName, epName] = ep.title.includes(" — ") ? ep.title.split(" — ") : [series.series, ep.title];
  const last = e === series.episodes.length;
  const tail = ep.pause ?? TAIL; // an episode of its own length may have shorter pauses (a film is 240 s at most)

  // A scene clip is kept only while it is newer than its picture, voice and motion clip: a redone picture must reach the film.
  const fresh = (clip, ...from) => fs.existsSync(clip) && from.every((f) => fs.statSync(f).mtimeMs <= fs.statSync(clip).mtimeMs);

  // "Previously": the last scene of the episode before, with its own narration (series.recap).
  if (series.recap && e > 1) {
    const prev = series.episodes[e - 2].scenes;
    const p = prev.length;
    const voice = secondsOf(wav(e - 1, p));
    const seconds = LEAD + voice + tail + XF;
    const out = path.join(dir, "r00.mp4");
    if (!fresh(out, wav(e - 1, p), pic(e - 1, p))) sceneClip(pic(e - 1, p), seconds, "zoom-out", out, { fx: prev[p - 1].fx });
    clips.push({ file: out, seconds });
    events.push(`Dialogue: 0,${assTime(0.2)},${assTime(seconds - XF)},Small,,0,0,0,,{\\fad(400,400)}पिछले एपिसोड में…`);
    voices.push({ file: wav(e - 1, p), start: LEAD });
    for (const l of subtitleLines(prev[p - 1].narration, LEAD, voice)) {
      events.push(`Dialogue: 0,${assTime(l.from)},${assTime(l.to)},Sub,,0,0,0,,${assText(l.text)}`);
    }
    at = seconds - XF;
  }

  // Title card over the first picture.
  const TITLE = 4;
  const t0 = at;
  sceneClip(pic(e, 1), TITLE + XF, "zoom-in", path.join(dir, "c00.mp4"), { dim: true, fx: ep.scenes[0].fx });
  clips.push({ file: path.join(dir, "c00.mp4"), seconds: TITLE + XF });
  events.push(`Dialogue: 0,${assTime(t0 + 0.3)},${assTime(t0 + TITLE)},Small,,0,0,0,,{\\fad(400,400)}एपिसोड ${e}`);
  events.push(`Dialogue: 0,${assTime(t0 + 0.3)},${assTime(t0 + TITLE)},Title,,0,0,0,,{\\fad(600,400)}${assText(seriesName)}`);
  events.push(`Dialogue: 0,${assTime(t0 + 0.8)},${assTime(t0 + TITLE)},Sub2,,0,0,0,,{\\fad(500,400)}${assText(epName)}`);
  scary.push([Math.max(0, t0 - 0.5), t0 + TITLE + 1]); // the series' theme under the title card
  at += TITLE;

  ep.scenes.forEach((sc, i) => {
    const s = i + 1;
    const voice = secondsOf(wav(e, s));
    const seconds = LEAD + voice + tail + XF;
    const out = path.join(dir, `c${String(s).padStart(2, "0")}.mp4`);
    const moving = path.join(STATE, `${slug}-e${e}-s${s}.motion.mp4`); // a real-motion clip from kaggle.mjs, if made
    if (fs.existsSync(moving)) {
      const outM = out.replace(/\.mp4$/, "m.mp4");
      if (!fresh(outM, wav(e, s), moving)) motionScene(pic(e, s), moving, seconds, sc, outM);
      clips.push({ file: outM, seconds });
    } else {
      if (!fresh(out, wav(e, s), pic(e, s))) sceneClip(pic(e, s), seconds, sc.camera, out, { fx: sc.fx });
      clips.push({ file: out, seconds });
    }
    const start = at + LEAD;
    voices.push({ file: wav(e, s), start });
    const md = musicOn(sc, ep) && sceneMood(sc);
    const last1 = s === ep.scenes.length;
    // The last scene's music stops dead just before the end card: the silence, then the hit.
    const range = last1 ? [at, at + seconds - XF - 0.35, 1.5, 0.08] : [at, at + seconds];
    if (md && !(md === "dar" && ep.mood === "horror") && moodScore(md)) (moods[md] ||= []).push(range);
    else if (musicOn(sc, ep)) scary.push(range);
    for (const f of sceneSounds(sc)) amb.push({ src: AMBIENCE[f], start: at, len: seconds });
    for (const l of subtitleLines(sc.narration, start, voice)) {
      events.push(`Dialogue: 0,${assTime(l.from)},${assTime(l.to)},Sub,,0,0,0,,${assText(l.text)}`);
    }
    at += seconds - XF;
  });

  // End card.
  const END = 4.5;
  sceneClip(pic(e, ep.scenes.length), END, "zoom-out", path.join(dir, "c99.mp4"), { dim: true, fx: ep.scenes.at(-1).fx });
  clips.push({ file: path.join(dir, "c99.mp4"), seconds: END });
  const endText = last ? "समाप्त" : "अगले एपिसोड में…";
  events.push(`Dialogue: 0,${assTime(at + 0.5)},${assTime(at + END - 0.2)},Title,,0,0,0,,{\\fad(500,500)}${endText}`);
  events.push(`Dialogue: 0,${assTime(at + 1)},${assTime(at + END - 0.2)},Small,,0,0,0,,{\\fad(500,500)}KahaniTV`);
  const total = at + END;
  await filmWaiting();
  scary.push([at + 0.9, total + 2, 1.2, 1.5]); // and under the end card ("next episode…"), after the hit
  if (!last) amb.push({ src: STINGER, start: at - 0.05, len: 3 });
  // A very quiet room tone under the whole episode, so the gaps between lines are never dead silence
  // (the Quality Check flags 2.5 s or more of silence). It ducks under the voice like the music.
  amb.push({ src: { input: "anoisesrc=c=brown:a=0.3:r=48000", filter: "lowpass=f=180,highpass=f=35,volume=0.06" }, start: 0, len: total });

  const ass = path.join(dir, "subs.ass");
  fs.writeFileSync(ass, `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Sub,Noto Sans Devanagari,58,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,4,2,2,90,90,330,1
Style: Title,Noto Serif Devanagari,120,&H00D8F0FF,&H00FFFFFF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,3,4,5,60,60,0,1
Style: Sub2,Noto Sans Devanagari,64,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,2,8,80,80,1080,1
Style: Small,Noto Sans Devanagari,54,&H0080C8FF,&H00FFFFFF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,2,2,2,60,60,640,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join("\n")}
`);

  // Scenes joined with cross-fades, then grain and subtitles.
  const inputs = clips.flatMap((c) => ["-i", c.file]);
  let chain = "";
  let prev = "[0:v]";
  let offset = 0;
  for (let k = 1; k < clips.length; k++) {
    offset += clips[k - 1].seconds - XF;
    const label = k === clips.length - 1 ? "[vx]" : `[v${k}]`;
    chain += `${prev}[${k}:v]xfade=transition=fade:duration=${XF}:offset=${offset.toFixed(3)}${label};`;
    prev = label;
  }
  const assPath = ass.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
  chain += `[vx]noise=alls=3:allf=t,fade=t=in:d=0.6,fade=t=out:st=${(total - 1).toFixed(2)}:d=1,ass='${assPath}':shaping=complex,format=yuv420p[v];`;

  // Narration at its places, music bed underneath.
  const n0 = clips.length;
  const vin = voices.flatMap((v) => ["-i", v.file]);
  voices.forEach((v, k) => {
    const ms = Math.round(v.start * 1000);
    chain += `[${n0 + k}:a]aresample=48000,adelay=${ms}|${ms}[a${k}];`;
  });
  const m = n0 + voices.length;
  const score = scoreFile(e, ep);
  // A real score (MusicGen) loops softly under the episode; without one, the old synth pad.
  // Each mood's score crossfades in over its scenes while the main score fades out (the gates overlap by 1.5 s).
  const moodTracks = score ? Object.entries(moods).map(([md, r]) => ({ file: moodScore(md), ranges: r })) : [];
  if (!score) for (const r of Object.values(moods)) scary.push(...r);
  // Phone speakers: the music keeps out of the deep bass (it would rattle) and leaves room around the voice.
  // The story is the voice: music stays a quiet bed under it (listeners found it too loud at 0.8).
  const MUSIC_LEVEL = Number(process.env.MUSIC_LEVEL || 0.3);
  const PHONE = "highpass=f=85,equalizer=f=2800:t=q:w=1.4:g=-3.5";
  chain += score
    ? `[${m}:a]aresample=48000,volume=${MUSIC_LEVEL},${musicGate(scary, total)}afade=t=in:d=3,afade=t=out:st=${(total - 4).toFixed(2)}:d=4,${PHONE}[mus0];`
    : `[${m}:a]lowpass=f=1400,aecho=0.8:0.6:180|420:0.25|0.15,afade=t=in:d=3,afade=t=out:st=${(total - 3).toFixed(2)}:d=3[mus0];`;
  const mm = m + 1;
  moodTracks.forEach((t, k) => {
    chain += `[${mm + k}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${(MUSIC_LEVEL * 0.9).toFixed(2)},${musicGate(t.ranges, total)}${PHONE}[mt${k}];`;
  });
  // Scene sounds: each fades in and out with its scene (the hit starts at full strength).
  const ma = mm + moodTracks.length;
  amb.forEach((a, k) => {
    const ms = Math.round(a.start * 1000);
    const fade = a.src.hit ? "" : `afade=t=in:d=1.2,afade=t=out:st=${(a.len - 1.5).toFixed(2)}:d=1.5,`;
    chain += `[${ma + k}:a]${a.src.filter},${fade}aresample=48000,aformat=channel_layouts=stereo,adelay=${ms}|${ms}[am${k}];`;
  });
  const beds = ["[mus0]", ...moodTracks.map((_, k) => `[mt${k}]`), ...amb.map((_, k) => `[am${k}]`)];
  chain += beds.length > 1 ? `${beds.join("")}amix=inputs=${beds.length}:normalize=0[mus];` : "[mus0]anull[mus];";
  // Voice: clean low rumble, a little warmth and presence, soft de-essing and compression, a touch of air
  // (the AI voice is made at 24 kHz, so it has no top end of its own) and a small room so it doesn't sound dry.
  // The human voice (human_voice.py) needs none of that: every effect measured made it sound less like a person.
  chain += `${voices.map((_, k) => `[a${k}]`).join("")}amix=inputs=${voices.length}:normalize=0,`
    + (HUMAN ? "highpass=f=70,acompressor=threshold=-22dB:ratio=2:attack=15:release=220:makeup=1.5,asplit=2[nar][key0];[key0]apad[key];" : "highpass=f=75,equalizer=f=200:t=q:w=1:g=2,equalizer=f=3200:t=q:w=1.2:g=2.5,deesser=i=0.4,"
    + "acompressor=threshold=-20dB:ratio=3:attack=8:release=160:makeup=2,aexciter=amount=0.6:drive=6:freq=6500,"
    + "aecho=0.9:0.5:28|47:0.10|0.06,asplit=2[nar][key0];[key0]apad[key];");
  // Music and effects step back while someone speaks (side-chain ducking), then come up again in the gaps.
  // The key is padded with silence so the music runs on under the end card after the last line.
  chain += "[mus][key]sidechaincompress=threshold=0.012:ratio=14:attack=15:release=900[duck];";
  // Phones: -14 LUFS like YouTube / Instagram, peaks kept under -1.5 dB.
  chain += `[nar][duck]amix=inputs=2:normalize=0:duration=longest,atrim=0:${total.toFixed(2)},loudnorm=I=-14:TP=-1.5:LRA=9,aresample=48000[a]`;

  const out = path.join(STATE, `${slug}-episode-${e}.mp4`);
  ff(
    ...inputs, ...vin,
    ...(score ? ["-stream_loop", "-1", "-t", total.toFixed(2), "-i", score] : ["-f", "lavfi", "-t", total.toFixed(2), "-i", `aevalsrc='${musicExpr(ep.mood)}':s=48000:c=stereo`]),
    ...moodTracks.flatMap((t) => ["-stream_loop", "-1", "-t", total.toFixed(2), "-i", t.file]),
    ...amb.flatMap((a) => ["-f", "lavfi", "-t", a.len.toFixed(2), "-i", a.src.input]),
    "-filter_complex", chain,
    "-map", "[v]", "-map", "[a]", "-t", total.toFixed(2),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-profile:v", "high", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", out
  );
  console.log(`  film: ${out} (${Math.round(total)} s)`);
  return out;
}

// ---------- Run ----------

const needPictures = series.episodes.some((ep, i) => (!pick || pick.includes(i + 1)) && ep.scenes.some((_, s) => !fs.existsSync(pic(i + 1, s + 1))));
if (needPictures && (!process.env.CF_ACCOUNT_ID || !process.env.CF_API_TOKEN)) {
  console.error("Set CF_ACCOUNT_ID and CF_API_TOKEN (a token with Workers AI access) to make the pictures.");
  process.exit(2);
}
/**
 * A scene's voice: the narrator reads it, and when the scene names who speaks (sc.who: a cast key, or one per quote),
 * each 'quoted' line is spoken in that character's own voice (cast.voice, voice_speed, pitch).
 */
async function parlerSpeak(text, desc) {
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(process.env.PARLER_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, desc }) });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      console.error("parler:", res.status, (await res.text()).slice(0, 200));
    } catch (err) { console.error("parler:", err.message); }
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error("Parler voice server not answering; not mixing voices in one episode");
}

/** Divya's voice (series.parler_desc) for one missing scene, made on the free Kaggle GPU; true once it is here. */
async function kaggleVoice(out) {
  const m = /-e(\d+)-s(\d+)\.wav$/.exec(out);
  if (!m) return false;
  const env = { ...process.env, KAGGLE_SLUG: `kahanitv-voice-${slug}`.slice(0, 50) };
  const run = (...a) => execFileSync("node", [path.join(HERE, "kaggle.mjs"), ...a], { env, encoding: "utf8" });
  if (process.env.LOCAL_VOICE === "1") {
    // Kaggle busy or stuck: the same voice on this machine's CPU (a few minutes a scene).
    const dir = fs.mkdtempSync(path.join(HERE, ".state", "lv-"));
    try {
      run("voice", file, `${m[1]}-${m[1]}`, "--only", `${m[1]}.${m[2]}`, "--seed", String(7 + Math.floor(Math.random() * 90)), "--local", dir);
      fs.copyFileSync(path.join(dir, `e${m[1]}-s${m[2]}.wav`), out);
    } catch (err) { console.error(`  local voice failed: ${String(err.message).slice(0, 200)}`); }
    fs.rmSync(dir, { recursive: true, force: true });
    return fs.existsSync(out);
  }
  try {
    for (let t = 0; t < 120 && /running|queued/.test(run("status")); t++) await new Promise((r) => setTimeout(r, 60000));
    run("voice", file, `${m[1]}-${m[1]}`, "--only", `${m[1]}.${m[2]}`, "--seed", String(7 + Math.floor(Math.random() * 90)));
    await new Promise((r) => setTimeout(r, 90000));
    for (let t = 0; t < 120 && /running|queued/.test(run("status")); t++) await new Promise((r) => setTimeout(r, 30000));
    run("fetch", file);
  } catch (err) { console.error(`  Kaggle voice failed: ${String(err.message).slice(0, 200)}`); }
  return fs.existsSync(out);
}

async function sceneVoice(sc, out) {
  // Divya's voice comes from the Kaggle GPU; this machine's voice server is not always running.
  if (series.parler_desc && process.env.KAGGLE_USER && await kaggleVoice(out)) return;
  const whos = [].concat(sc.who || []);
  const parts = whos.length ? sc.narration.split(/'([^']+)'/) : [sc.narration];
  const files = [];
  for (const [k, text] of parts.entries()) {
    if (!text.trim() || !/[\p{L}\p{N}]/u.test(text)) continue;
    const c = k % 2 ? series.cast?.[whos[Math.min((k - 1) / 2, whos.length - 1)]] : null;
    // Gemini's voice first (each character's gemini_voice, the narrator's series.gemini_voice), else the free voice.
    // One voice engine for every scene: Gemini's free voice runs out partway through a day, and an episode
    // half in Gemini's voice and half in the free one sounds like two narrators. So Gemini only on request.
    const g = process.env.GEMINI_VOICE === "1" && await geminiSpeak(text, { voice: c ? c.gemini_voice || "Puck" : series.gemini_voice || "Charon", style: c?.gemini_style || series.gemini_style || "" });
    // PARLER_URL: the Indic Parler-TTS voice server (parler_voice.py), a slow warm storyteller; c.parler_desc /
    // series.parler_desc describe each voice in words.
    const pv = !g && process.env.PARLER_URL && await parlerSpeak(text, c
      ? c.parler_desc || `${String(c.voice || "").startsWith("hm") ? "Rohit" : "Rani"} speaks slowly and naturally with real emotion, very clear audio with no background noise.`
      : series.parler_desc);
    const bytes = g || pv || (await speak(text, { lang: series.lang, voice: c?.voice || gender, speed: SPEED * (c?.voice_speed ?? 1) })).wav;
    const f = `${out}.${k}.wav`;
    fs.writeFileSync(f, bytes);
    if (!g && !pv && c?.pitch && c.pitch !== 1) {
      // A lower or higher voice, same speed: resample, then stretch back.
      ff("-i", f, "-af", `asetrate=24000*${c.pitch},aresample=24000,atempo=${(1 / c.pitch).toFixed(4)}`, `${f}.p.wav`);
      fs.renameSync(`${f}.p.wav`, f);
    }
    files.push(f);
  }
  if (files.length === 1) fs.renameSync(files[0], out);
  else {
    // A short breath between the narrator and the speaker.
    const inputs = files.flatMap((f) => ["-i", f]);
    const chain = files.map((_, i) => `[${i}:a]apad=pad_dur=0.25[p${i}]`).join(";")
      + ";" + files.map((_, i) => `[p${i}]`).join("") + `concat=n=${files.length}:v=0:a=1[a]`;
    ff(...inputs, "-filter_complex", chain, "-map", "[a]", out);
    for (const f of files) fs.unlinkSync(f);
  }
}

const gender = series.voice === "ai-male" ? "male" : "female";
if (args.includes("--poster-only")) { await poster(); process.exit(0); }
await depthModel();
await sharpModel();
for (const [i, ep] of series.episodes.entries()) {
  const e = i + 1;
  if (pick && !pick.includes(e)) continue;
  console.log(`Episode ${e}: ${ep.title}`);
  const need = ep.scenes.map((sc, j) => [e, j + 1, sc]);
  if (series.recap && e > 1) need.unshift([e - 1, series.episodes[e - 2].scenes.length, series.episodes[e - 2].scenes.at(-1)]);
  for (const [n, s, sc] of need) {
    // --prep: get ahead while Cloudflare is out for the day: voices and scenery now, people later.
    if (PREP && (sc.refs || []).length) { if (!fs.existsSync(wav(n, s))) await sceneVoice(sc, wav(n, s)); continue; }
    await paint(n, s, sc);
    if (!fs.existsSync(wav(n, s))) {
      await sceneVoice(sc, wav(n, s));
    }
  }
  if (!PREP) await film(e, ep);
  if (!PREP && series.poster && e === 1) await poster();
}

/**
 * The series poster (series.poster: image_prompt, refs, tagline): key art painted like a scene, then the title
 * and tagline set on it with libass (proper Devanagari shaping). app_import.py uses it as episode 1's cover.
 */
async function poster() {
  const art = path.join(STATE, `${slug}-poster-art.jpg`);
  const out = path.join(STATE, `${slug}-poster.jpg`);
  await paint(0, 0, { ...series.poster, image_prompt: `${series.poster.image_prompt}, movie poster key art, the upper third left dark and empty for the title` }, art, "poster");
  const accent = series.poster.color || "&H0040C0FF";
  const ass = path.join(STATE, `${slug}-poster.ass`);
  const titleLines = series.poster.title_lines || [series.series]; // a long title may say where it breaks
  fs.writeFileSync(ass, `[Script Info]
ScriptType: v4.00+
PlayResX: 768
PlayResY: 1344

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: T,Noto Serif Devanagari,${series.poster.title_size || 124},&H00FFFFFF,&H00FFFFFF,${accent},&H99000000,1,0,0,0,100,100,0,0,1,4,6,8,40,40,${series.poster.title_size ? 70 : 150},1
Style: L,Noto Sans Devanagari,40,&H00F0F0F0,&H00FFFFFF,&H00000000,&H99000000,0,0,0,0,100,100,0,0,1,2,3,2,60,60,120,1
Style: B,Noto Sans Devanagari,30,${accent},&H00FFFFFF,&H00000000,&H99000000,1,0,0,0,100,100,6,0,1,1,2,2,60,60,60,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${titleLines.map((l, i) => `Dialogue: 0,0:00:00.00,0:00:01.00,T,,0,0,0,,{\\blur2${titleLines.length > 1 ? `\\pos(384,${(series.poster.title_top ?? 40) + Math.round(i * series.poster.title_size * 0.74)})` : ""}}${assText(l)}`).join("\n")}
Dialogue: 0,0:00:00.00,0:00:01.00,L,,0,0,0,,${assText(series.poster.tagline || "")}
Dialogue: 0,0:00:00.00,0:00:01.00,B,,0,0,0,,KAHANITV ORIGINAL  •  ${series.episodes.length} EPISODES
`);
  const assPath = ass.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
  // Darken top and bottom so the words always read, a little grade, then the type.
  ff("-i", art, "-vf", `scale=768:1344,${GRADE},`
    + "geq=lum='lum(X,Y)*(1-0.55*max(0,1-Y/(H*0.38)))*(1-0.6*max(0,(Y-H*0.8)/(H*0.2)))':cb='cb(X,Y)':cr='cr(X,Y)',"
    + `ass='${assPath}'`, "-frames:v", "1", "-q:v", "2", out);
  fs.mkdirSync(KEEP, { recursive: true });
  fs.copyFileSync(out, path.join(KEEP, "poster.jpg"));
  console.log(`  poster: ${out}`);
}
