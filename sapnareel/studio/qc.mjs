// Quality Check, studio side: applies the fixes approved on #/admin/quality, re-makes those episodes
// and puts them back in the app.
//
//   STUDIO_KEY=... CF_ACCOUNT_ID=... CF_API_TOKEN=... node qc.mjs [--dry]
//   (KAHANITV_URL defaults to https://kahanitv.docbrisk.com)
//
// For each approved fix:
//   narration    the scene's narration in series/<slug>.json is replaced; that scene's voice and clips
//                are made again
//   audio/video  the whole episode is made again (fresh clips, voice kept, new score)
// Then: node film.mjs, python3 app_import.py --video, the video goes straight on to Google Drive (so the
// database never fills up), and the fixes are marked done. --dry only shows what would change.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const BASE = (process.env.KAHANITV_URL || "https://kahanitv.docbrisk.com").replace(/\/$/, "");
const KEY = process.env.STUDIO_KEY;
const DRY = process.argv.includes("--dry");
const here = path.dirname(new URL(import.meta.url).pathname);
process.chdir(here);

if (!KEY) {
  console.error("Set STUDIO_KEY (the same as the app's STUDIO_KEY secret).");
  process.exit(1);
}

async function studio(p, method = "GET", body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { "x-studio-key": KEY, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${p}: ${res.status} ${data.error || ""}`);
  return data;
}

/** Which series file an app story belongs to, from series/<slug>-app.json (episode -> story id). */
function findEpisode(storyId) {
  for (const f of fs.readdirSync("series").filter((n) => n.endsWith("-app.json"))) {
    const map = JSON.parse(fs.readFileSync(path.join("series", f), "utf8"));
    for (const [ep, id] of Object.entries(map)) if (id === storyId) return { slug: f.replace(/-app\.json$/, ""), episode: Number(ep) };
  }
  return null;
}

const rm = (p) => fs.rmSync(p, { recursive: true, force: true });
const pad = (n) => String(n).padStart(2, "0");

async function flushToDrive() {
  for (let fails = 0; ;) {
    const r = await studio("/api/studio/import-step", "POST", {}).catch((e) => ({ error: e.message }));
    if (r.error) {
      if (++fails > 5) throw new Error(`Drive flush failed: ${r.error}`);
      await new Promise((ok) => setTimeout(ok, 20000));
      continue;
    }
    if (r.done && r.left === 0) return;
  }
}

const { fixes } = await studio("/api/studio/qc-fixes");
if (!fixes.length) {
  console.log("No approved fixes waiting.");
  process.exit(0);
}

// Group by episode.
const jobs = new Map();
for (const f of fixes) {
  const where = findEpisode(f.story_id);
  if (!where) {
    console.log(`skip fix ${f.id}: ${f.title} is not a studio series (no series/*-app.json lists it)`);
    continue;
  }
  const k = `${where.slug}#${where.episode}`;
  if (!jobs.has(k)) jobs.set(k, { ...where, fixes: [] });
  jobs.get(k).fixes.push(f);
}

for (const job of jobs.values()) {
  const file = path.join("series", `${job.slug}.json`);
  const series = JSON.parse(fs.readFileSync(file, "utf8"));
  const ep = series.episodes[job.episode - 1];
  const scenes = new Set();
  let full = false;
  for (const f of job.fixes) {
    if (f.kind === "narration") {
      const s = ep.scenes[f.scene - 1];
      if (!s) {
        console.log(`skip fix ${f.id}: episode ${job.episode} has no scene ${f.scene}`);
        continue;
      }
      console.log(`${job.slug} e${job.episode} s${f.scene}: ${f.problem}\n  was: ${s.narration}\n  now: ${f.fix}`);
      s.narration = f.fix;
      scenes.add(f.scene);
    } else {
      console.log(`${job.slug} e${job.episode}: ${f.kind} — ${f.problem} → ${f.fix}`);
      full = true;
    }
  }
  if (DRY || (!scenes.size && !full)) continue;

  fs.writeFileSync(file, JSON.stringify(series, null, 1) + "\n");
  const st = `.state/film3d/${job.slug}/e${job.episode}`;
  if (full) rm(st), rm(`.state/${job.slug}-e${job.episode}-score.wav`);
  for (const s of scenes) {
    rm(`.state/${job.slug}-e${job.episode}-s${s}.wav`);
    rm(`${st}/c${pad(s)}.mp4`);
    rm(`${st}/c${pad(s)}m.mp4`);
  }
  // The next episode opens with this one's last scene (recap), so it changes too when that scene does.
  const last = ep.scenes.length;
  const redoNext = series.recap && scenes.has(last) && series.episodes[job.episode];
  const episodes = redoNext ? [job.episode, job.episode + 1] : [job.episode];
  for (const e of episodes) {
    rm(`.state/${job.slug}-episode-${e}.mp4`);
    if (e !== job.episode) rm(`.state/film3d/${job.slug}/e${e}/r00.mp4`); // its "previously" clip, timed to the new voice
    execFileSync("node", ["film.mjs", file, "--episodes", String(e)], { stdio: "inherit" });
    if (!fs.existsSync(`.state/${job.slug}-episode-${e}.mp4`)) throw new Error(`episode ${e} was not made`);
    execFileSync("python3", ["app_import.py", file, String(e), "--video"], { stdio: "inherit" });
    await flushToDrive();
  }
  for (const f of job.fixes) await studio(`/api/studio/qc-fixes/${f.id}/done`, "POST", {});
  console.log(`${job.slug} episode ${job.episode}: re-made, in the app, ${job.fixes.length} fix(es) done.`);
}
