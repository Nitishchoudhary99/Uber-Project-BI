#!/usr/bin/env node
// KahaniTV Studio: puts a series written by the team (studio/series/*.json) on KahaniTV.
// For each episode: create the story from the script (no AI writing), paint every scene on the server,
// make the narration here with the free AI voice, upload it, and publish. Safe to run again: it resumes
// from studio/.state/<series>.json, so a stop (for example the daily AI limit) loses nothing.
//
//   cd sapnareel/studio && npm install
//   KAHANITV_URL=https://kahanitv.docbrisk.com STUDIO_TOKEN=... node upload.mjs series/aakhri-chitthi.json
//
// Options: --voice-only (only make the voice WAVs into studio/.state, to listen before uploading)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { speak } from "./voice.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) {
  console.error("Usage: node upload.mjs series/<name>.json [--voice-only]");
  process.exit(2);
}
const voiceOnly = args.includes("--voice-only");
const series = JSON.parse(fs.readFileSync(file, "utf8"));
const slug = path.basename(file, ".json");
const stateDir = path.join(HERE, ".state");
const stateFile = path.join(stateDir, `${slug}.json`);
fs.mkdirSync(stateDir, { recursive: true });
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { episodes: [] };
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

const BASE = (process.env.KAHANITV_URL || "").replace(/\/$/, "");
const TOKEN = process.env.STUDIO_TOKEN || "";
if (!voiceOnly && (!BASE || !TOKEN)) {
  console.error("Set KAHANITV_URL and STUDIO_TOKEN.");
  process.exit(2);
}

async function api(method, url, body, type = "application/json") {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { "content-type": type } : {}) },
    body: body == null ? undefined : type === "application/json" ? JSON.stringify(body) : body,
  });
  const data = await res.json().catch(() => ({}));
  // Making a story answers 200 at once (kept alive while it works) and sends a failure as { error, status }.
  const status = res.ok && typeof data.error === "string" && Number.isInteger(data.status) ? data.status : res.status;
  if (!res.ok || status !== res.status) throw new Error(`${method} ${url}: ${status} ${data.error || ""}`.trim());
  return data;
}

const gender = series.voice === "ai-male" ? "male" : "female";
let total = 0;

for (const [n, ep] of series.episodes.entries()) {
  const st = (state.episodes[n] ??= {});
  if (st.done) { console.log(`Episode ${n + 1}: already published (${st.id})`); continue; }
  console.log(`Episode ${n + 1}: ${ep.title}`);

  // 1. Narration, made here (kept in .state so a re-run does not redo it).
  const wavs = [];
  for (const [i, sc] of ep.scenes.entries()) {
    const out = path.join(stateDir, `${slug}-e${n + 1}-s${i + 1}.wav`);
    if (!fs.existsSync(out)) {
      const { wav, seconds } = await speak(sc.narration, { lang: series.lang, voice: gender });
      fs.writeFileSync(out, wav);
      console.log(`  voice ${i + 1}/${ep.scenes.length}: ${seconds.toFixed(1)} s`);
    }
    total += (fs.statSync(out).size - 44) / 48000;
    wavs.push(out);
  }
  if (voiceOnly) continue;

  // 2. The story, from our own script.
  if (!st.id) {
    const prev = n > 0 ? state.episodes[n - 1]?.id : null;
    const script = { title: ep.title, mood: ep.mood, scenes: ep.scenes };
    const story = await api("POST", "/api/stories", prev
      ? { continue_of: prev, mood: ep.mood, script }
      : { script, mood: ep.mood, lang: series.lang, voice: series.voice, format: series.format, style: series.style });
    st.id = story.id;
    st.images = [];
    st.audio = [];
    save();
    console.log(`  story ${st.id}`);
  }

  // 3. Pictures (server, Workers AI) and 4. narration upload.
  for (let i = 0; i < ep.scenes.length; i++) {
    if (!st.images[i]) {
      const r = await api("POST", `/api/stories/${st.id}/scenes/${i}/render`);
      st.images[i] = r.image_key;
      save();
      console.log(`  picture ${i + 1}/${ep.scenes.length}`);
    }
    if (!st.audio[i]) {
      const r = await api("PUT", `/api/stories/${st.id}/scenes/${i}/audio?voice=${series.voice}`, fs.readFileSync(wavs[i]), "audio/wav");
      st.audio[i] = r.audio_key;
      save();
    }
  }

  // 5. Publish.
  await api("POST", `/api/stories/${st.id}/finish`);
  st.done = true;
  save();
  console.log(`  published: ${BASE}/#/watch/${st.id}`);
}
console.log(`Narration: ${Math.round(total)} s in all.`);
