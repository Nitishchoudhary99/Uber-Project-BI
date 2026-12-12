// Quality Check (#/admin/quality): the AI script editor, audio / video checks, and fixes for the studio.
// The audio and video of each episode are measured right here in the admin's browser (no server cost).

import { api, app, esc, mediaUrl, sleep } from "/lib.js";

const SEV = { high: "Must fix", medium: "Should fix", low: "Nice to fix" };
const KIND = {
  plot_hole: "Plot hole", continuity: "Continuity", logic: "Logic", language: "Language", pacing: "Pacing",
  hook: "Hook", cliffhanger: "Cliffhanger", character: "Character", other: "Other",
  loudness: "Loudness", peak: "Clipping", silence: "Silence", black: "Black screen", frozen: "Frozen picture",
  size: "Picture size", length: "Length", bitrate: "File size", audio: "Audio",
};
const badge = (score) => score == null ? `<span class="qc-badge">–</span>`
  : `<span class="qc-badge ${score >= 8 ? "ok" : score >= 6 ? "mid" : "bad"}">${Number(score).toFixed(1)}</span>`;
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export async function qualityView(seriesId) {
  return seriesId ? seriesView(seriesId) : listView();
}

async function listView() {
  app().innerHTML = `<p class="hint">Loading…</p>`;
  let d;
  try {
    d = await api("/api/admin/quality");
  } catch (err) {
    if (!err.redirected) app().innerHTML = `<div class="empty"><h1>Quality Check</h1><p>${esc(err.message)}</p></div>`;
    return;
  }
  const r = d.reviewers;
  app().innerHTML = `
    <section class="account qc">
      <h1>Quality Check</h1>
      <p class="hint">An AI script editor reads every episode for plot holes, continuity, Hindi and hooks, and this browser
        measures each episode's sound and picture. Approved fixes go to the studio, which re-makes the episode.</p>
      <p class="pay-status ${r.claude || r.gemini ? "ok" : "error"}">Script editor: ${r.claude ? `Claude (${esc(r.claude_model)})` : r.gemini ? "Gemini" : "no AI key yet"}
        ${r.claude && r.gemini ? " · Gemini also available" : ""} · <a href="#/setup">AI keys</a></p>
      <div class="qc-list">
        ${d.series.map((s) => `
          <a class="qc-card" href="#/admin/quality/${esc(s.series_id)}">
            <strong>${esc(s.name)}</strong>
            <span class="hint small">${s.episodes} episode${s.episodes === 1 ? "" : "s"} · ${s.videos} video${s.videos === 1 ? "" : "s"}</span>
            <span class="qc-scores">Script ${badge(s.script?.avg)} Sound &amp; picture ${badge(s.media?.avg)}</span>
            <span class="hint small">${s.script ? `lowest script ${Number(s.script.min).toFixed(1)}` : "not reviewed yet"}${s.fixes_open ? ` · ${s.fixes_open} fixes waiting for the studio` : ""}${s.fixes_done ? ` · ${s.fixes_done} fixed` : ""}</span>
          </a>`).join("") || `<p class="hint">No series yet.</p>`}
      </div>
      <p><a class="btn" href="#/admin">Admin dashboard</a></p>
    </section>`;
}

let current = null; // the series on screen

async function seriesView(seriesId, keepOpen) {
  if (!keepOpen) app().innerHTML = `<p class="hint">Loading…</p>`;
  let d, o;
  try {
    [d, o] = await Promise.all([api(`/api/admin/quality/series/${encodeURIComponent(seriesId)}`), api("/api/admin/quality")]);
  } catch (err) {
    if (!err.redirected) app().innerHTML = `<div class="empty"><h1>Quality Check</h1><p>${esc(err.message)}</p></div>`;
    return;
  }
  current = d;
  render(d, o.reviewers, keepOpen);
}

function render(d, reviewers, keepOpen) {
  const open = new Set(keepOpen ? [...document.querySelectorAll(".qc-ep[open]")].map((x) => x.dataset.id) : []);
  const fixFor = (storyId, kind, scene) => d.fixes.find((f) => f.story_id === storyId && f.kind === kind && (f.scene ?? null) === (scene ?? null));
  const scripts = d.episodes.filter((e) => e.script);
  const avg = (list, k) => list.length ? list.reduce((a, e) => a + e[k].score, 0) / list.length : null;
  const medias = d.episodes.filter((e) => e.media);
  const providers = [reviewers.claude && "claude", reviewers.gemini && "gemini"].filter(Boolean);

  const issueRow = (e, i, n) => {
    const scene = e.scenes[(i.scene || 0) - 1];
    const f = fixFor(e.id, "narration", i.scene);
    return `
      <li class="qc-issue sev-${i.severity}">
        <div><b>${SEV[i.severity] || i.severity}</b> · ${KIND[i.kind] || esc(i.kind)}${i.scene ? ` · scene ${i.scene}` : ""}</div>
        <p>${esc(i.problem)}</p>
        ${i.fix_narration && i.scene ? `
          ${scene ? `<p class="qc-old"><span class="hint small">Now:</span> ${esc(scene.narration)}</p>` : ""}
          <label class="hint small" for="fx-${e.id}-${n}">Better (edit if you like):</label>
          <textarea id="fx-${e.id}-${n}" rows="4">${esc(f && f.status === "approved" ? f.fix : i.fix_narration)}</textarea>
          <div class="actions">
            ${f?.status === "done" ? `<span class="pill ok">Re-made ✓</span>` : ""}
            ${f?.status === "approved" ? `<span class="pill">Approved · waiting for the studio</span>` : ""}
            <button class="btn btn-sm ${f ? "" : "btn-primary"}" data-approve="${e.id}" data-scene="${i.scene}" data-n="${n}" data-problem="${esc(i.problem)}">${f ? "Update fix" : "Approve fix"}</button>
          </div>` : ""}
      </li>`;
  };
  const mediaRow = (e, i) => {
    const kind = ["loudness", "peak", "silence", "audio"].includes(i.kind) ? "audio" : "video";
    const f = fixFor(e.id, kind, null);
    return `
      <li class="qc-issue sev-${i.severity}">
        <div><b>${SEV[i.severity] || i.severity}</b> · ${KIND[i.kind] || esc(i.kind)}${i.at != null ? ` · at ${mmss(i.at)}` : ""}</div>
        <p>${esc(i.problem)}</p>
        <p class="hint small">Fix: ${esc(i.fix)}</p>
        <div class="actions">
          ${f ? `<span class="pill ${f.status === "done" ? "ok" : ""}">${f.status === "done" ? "Re-made ✓" : "Queued for the studio"}</span>`
            : `<button class="btn btn-sm" data-remake="${e.id}" data-kind="${kind}" data-problem="${esc(i.problem)}" data-fix="${esc(i.fix)}">Queue re-make</button>`}
        </div>
      </li>`;
  };

  app().innerHTML = `
    <section class="account qc">
      <p><a href="#/admin/quality">← All series</a></p>
      <h1>${esc(d.name)}</h1>
      <div class="tiles">
        <div class="tile"><span class="hint">Script</span><strong>${badge(avg(scripts, "script"))}</strong><span class="hint small">${scripts.length}/${d.episodes.length} reviewed</span></div>
        <div class="tile"><span class="hint">Sound &amp; picture</span><strong>${badge(avg(medias, "media"))}</strong><span class="hint small">${medias.length}/${d.episodes.length} checked</span></div>
        <div class="tile"><span class="hint">Fixes</span><strong>${d.fixes.filter((f) => f.status === "approved").length}</strong><span class="hint small">waiting for the studio</span></div>
      </div>
      <div class="actions qc-run">
        ${providers.length ? `<button class="btn btn-primary" data-run="script">AI script review</button>
          ${providers.length > 1 ? `<select id="qc-provider" aria-label="Reviewer">${providers.map((p) => `<option value="${p}">${p === "claude" ? "Claude" : "Gemini"}</option>`).join("")}</select>` : ""}`
          : `<a class="btn" href="#/setup">Add a Claude or Gemini key first</a>`}
        <button class="btn" data-run="media">Check sound &amp; picture</button>
        <label class="hint small"><input type="checkbox" id="qc-only-new"> only episodes not checked yet</label>
      </div>
      <p class="pay-status" id="qc-status" role="status"></p>
      ${d.notes ? `<div class="qc-notes"><h3>Series notes</h3><p>${esc(d.notes.report.notes)}</p></div>` : ""}
      <div class="qc-eps">
        ${d.episodes.map((e) => `
          <details class="qc-ep" data-id="${e.id}" ${open.has(e.id) ? "open" : ""}>
            <summary>
              <span class="qc-ep-n">${e.episode}</span>
              <span class="qc-ep-t">${esc(e.title.split(" — ").slice(1).join(" — ") || e.title)}</span>
              ${badge(e.script?.score)} ${badge(e.media?.score)}
            </summary>
            <div class="qc-ep-body">
              ${e.script ? `<p><b>Script:</b> ${esc(e.script.summary)}</p>
                ${e.script.report.issues.length ? `<ol class="qc-issues">${e.script.report.issues.map((i, n) => issueRow(e, i, n)).join("")}</ol>` : `<p class="hint">No script problems found.</p>`}`
                : `<p class="hint">Script not reviewed yet.</p>`}
              ${e.media ? `<p><b>Sound &amp; picture:</b> ${esc(e.media.summary)}</p>
                <p class="hint small">${Object.entries(e.media.report.metrics).map(([k, v]) => `${esc(k)} ${esc(v)}`).join(" · ")}</p>
                ${e.media.report.issues.length ? `<ol class="qc-issues">${e.media.report.issues.map((i) => mediaRow(e, i)).join("")}</ol>` : ""}`
                : `<p class="hint">${e.has_video ? "Sound and picture not checked yet." : "No video yet."}</p>`}
              <div class="actions">
                ${providers.length ? `<button class="btn btn-sm" data-one-script="${e.episode}">Review this script</button>` : ""}
                ${e.has_video ? `<button class="btn btn-sm" data-one-media="${e.id}">Check sound &amp; picture</button>` : ""}
                <a class="btn btn-sm" href="#/watch/${e.id}">Watch</a>
              </div>
            </div>
          </details>`).join("")}
      </div>
    </section>`;
  wire(d);
}

function wire(d) {
  const root = app();
  const status = (msg, ok) => {
    const el = document.getElementById("qc-status");
    if (!el) return;
    el.textContent = msg;
    el.className = `pay-status ${ok === true ? "ok" : ok === false ? "error" : ""}`;
  };
  const provider = () => document.getElementById("qc-provider")?.value;
  const onlyNew = () => document.getElementById("qc-only-new")?.checked;
  let busy = false;
  const run = async (job) => {
    if (busy) return;
    busy = true;
    root.querySelectorAll(".qc-run button, [data-one-script], [data-one-media]").forEach((b) => (b.disabled = true));
    try {
      await job();
    } catch (err) {
      status(err.message, false);
    } finally {
      busy = false;
      await seriesView(d.series_id, true);
    }
  };

  root.querySelector('[data-run="script"]')?.addEventListener("click", () => run(async () => {
    const eps = d.episodes.filter((e) => !onlyNew() || !e.script).map((e) => e.episode);
    await reviewEpisodes(d, eps, provider(), status);
  }));
  root.querySelector('[data-run="media"]')?.addEventListener("click", () => run(async () => {
    const eps = d.episodes.filter((e) => e.has_video && (!onlyNew() || !e.media));
    for (const [n, e] of eps.entries()) {
      status(`Checking sound & picture: episode ${e.episode} (${n + 1}/${eps.length})…`);
      await checkEpisode(e);
    }
    status(`Sound & picture checked for ${eps.length} episode${eps.length === 1 ? "" : "s"}.`, true);
  }));
  root.querySelectorAll("[data-one-script]").forEach((b) => b.addEventListener("click", () => run(() =>
    reviewEpisodes(d, [Number(b.dataset.oneScript)], provider(), status))));
  root.querySelectorAll("[data-one-media]").forEach((b) => b.addEventListener("click", () => run(async () => {
    const e = d.episodes.find((x) => x.id === b.dataset.oneMedia);
    status(`Checking sound & picture: episode ${e.episode}…`);
    await checkEpisode(e);
    status("Checked.", true);
  })));
  root.querySelectorAll("[data-approve]").forEach((b) => b.addEventListener("click", async () => {
    const text = document.getElementById(`fx-${b.dataset.approve}-${b.dataset.n}`).value.trim();
    b.disabled = true;
    try {
      await api("/api/admin/quality/fix", { method: "POST", body: { story_id: b.dataset.approve, scene: Number(b.dataset.scene), kind: "narration", problem: b.dataset.problem, fix: text } });
      await seriesView(d.series_id, true);
      status("Fix approved. The studio will re-make this episode.", true);
    } catch (err) {
      status(err.message, false);
      b.disabled = false;
    }
  }));
  root.querySelectorAll("[data-remake]").forEach((b) => b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      await api("/api/admin/quality/fix", { method: "POST", body: { story_id: b.dataset.remake, kind: b.dataset.kind, problem: b.dataset.problem, fix: b.dataset.fix } });
      await seriesView(d.series_id, true);
      status("Queued for the studio.", true);
    } catch (err) {
      status(err.message, false);
      b.disabled = false;
    }
  }));
}

/** AI review in small batches (the whole series goes along each time for continuity, cached by the AI). */
async function reviewEpisodes(d, episodes, provider, status) {
  let size = 3;
  let done = 0;
  const queue = [...episodes];
  while (queue.length) {
    const batch = queue.slice(0, size);
    const from = batch[0];
    const to = batch[batch.length - 1];
    status(`AI is reading episode${from === to ? ` ${from}` : `s ${from}–${to}`} (${done}/${episodes.length} done)… this takes a minute or two.`);
    try {
      await api("/api/admin/quality/review", { method: "POST", body: { series_id: d.series_id, from, to, provider } });
      queue.splice(0, batch.length);
      done += batch.length;
    } catch (err) {
      if (err.code === "too_long" && size > 1) {
        size = 1;
        continue;
      }
      if (err.code === "busy") {
        status("The AI is busy; trying again in 30 seconds…");
        await sleep(30000);
        continue;
      }
      throw err;
    }
  }
  status(`Script review done for ${done} episode${done === 1 ? "" : "s"}.`, true);
}

// ---------- Sound & picture, measured in the browser ----------

async function checkEpisode(e) {
  const res = await fetch(mediaUrl(e.video_key), { credentials: "same-origin" });
  if (!res.ok) throw new Error(`Episode ${e.episode}: the video could not be loaded (${res.status}).`);
  const bytes = await res.arrayBuffer();
  const issues = [];
  const metrics = { "size MB": +(bytes.byteLength / 1048576).toFixed(1) };

  const v = await videoChecks(bytes, e, issues, metrics);
  await audioChecks(bytes, v.duration, issues, metrics);

  const minus = { high: 3, medium: 1.5, low: 0.5 };
  const score = Math.max(0, 10 - issues.reduce((a, i) => a + minus[i.severity], 0));
  await api("/api/admin/quality/media", { method: "POST", body: { story_id: e.id, score, metrics, issues } });
}

async function audioChecks(bytes, duration, issues, metrics) {
  let data;
  try {
    const ctx = new OfflineAudioContext(1, 1, 16000);
    const buf = await ctx.decodeAudioData(bytes.slice(0));
    data = buf.getChannelData(0);
    metrics["audio s"] = +buf.duration.toFixed(1);
  } catch {
    issues.push({ kind: "audio", severity: "high", at: null, problem: "No sound track could be read.", fix: "Re-make the film; check the narration and music files." });
    return;
  }
  const rate = 16000;
  const block = rate / 10; // 100 ms
  const db = [];
  let peak = 0;
  let clipped = 0;
  for (let i = 0; i + block <= data.length; i += block) {
    let sum = 0;
    for (let j = i; j < i + block; j++) {
      const x = data[j];
      sum += x * x;
      const a = Math.abs(x);
      if (a > peak) peak = a;
      if (a >= 0.999) clipped++;
    }
    db.push(10 * Math.log10(sum / block + 1e-12));
  }
  // Loudness, roughly as LUFS does it: 400 ms windows, gated (absolute -70, then 10 dB under the mean).
  const win = [];
  for (let i = 0; i + 4 <= db.length; i += 1) win.push(Math.log10((10 ** (db[i] / 10) + 10 ** (db[i + 1] / 10) + 10 ** (db[i + 2] / 10) + 10 ** (db[i + 3] / 10)) / 4) * 10);
  const meanDb = (list) => 10 * Math.log10(list.reduce((a, x) => a + 10 ** (x / 10), 0) / Math.max(1, list.length));
  const abs = win.filter((x) => x > -70);
  const rel = meanDb(abs) - 10;
  const loud = meanDb(abs.filter((x) => x > rel));
  const peakDb = 20 * Math.log10(peak + 1e-12);
  metrics.loudness = `${loud.toFixed(1)} dB`;
  metrics.peak = `${peakDb.toFixed(1)} dB`;

  if (loud < -24) issues.push({ kind: "loudness", severity: loud < -30 ? "high" : "medium", at: null, problem: `Too quiet (${loud.toFixed(0)} dB; phones need about -16).`, fix: "Normalise the final mix to -16 LUFS (ffmpeg loudnorm)." });
  else if (loud > -11) issues.push({ kind: "loudness", severity: "medium", at: null, problem: `Too loud (${loud.toFixed(0)} dB).`, fix: "Normalise the final mix to -16 LUFS." });
  if (clipped > 40) issues.push({ kind: "peak", severity: clipped > 400 ? "high" : "medium", at: null, problem: `Sound is clipping (${clipped} distorted samples).`, fix: "Lower the music or add a limiter at -1 dB before export." });

  // Silences: 100 ms blocks under -50 dB, longer than 2.5 s (the first and last second are allowed).
  let start = null;
  const quiet = (x) => x < -50;
  for (let i = 0; i <= db.length; i++) {
    if (i < db.length && quiet(db[i])) {
      if (start == null) start = i;
    } else if (start != null) {
      const len = (i - start) / 10;
      const at = start / 10;
      const edge = at < 1 || i / 10 > db.length / 10 - 1;
      if (len >= 2.5 && !edge) issues.push({ kind: "silence", severity: len >= 5 ? "high" : "medium", at, problem: `${len.toFixed(1)} s of silence.`, fix: "A scene's narration is missing or too short; re-make that scene's voice." });
      if (at < 1 && len >= 1.5) issues.push({ kind: "silence", severity: "medium", at: 0, problem: `Starts with ${len.toFixed(1)} s of silence: viewers swipe away.`, fix: "Start the voice or music in the first half second." });
      start = null;
    }
  }
  if (duration && Math.abs(duration - data.length / rate) > 2) {
    issues.push({ kind: "audio", severity: "low", at: null, problem: "Sound and picture lengths differ by more than 2 s.", fix: "Re-mux the film so both end together." });
  }
}

async function videoChecks(bytes, e, issues, metrics) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  v.preload = "auto";
  v.src = url;
  try {
    await new Promise((ok, bad) => {
      v.onloadeddata = ok;
      v.onerror = () => bad(new Error(`Episode ${e.episode}: the video could not be opened.`));
    });
    const duration = v.duration;
    metrics.length = mmss(duration);
    metrics.picture = `${v.videoWidth}×${v.videoHeight}`;
    metrics.kbps = Math.round((bytes.byteLength * 8) / 1000 / duration);

    const vertical = e.format === "vertical";
    if (vertical ? v.videoHeight < 1280 || v.videoWidth < 720 : v.videoWidth < 1280) {
      issues.push({ kind: "size", severity: "medium", at: null, problem: `Picture is ${v.videoWidth}×${v.videoHeight}; ${vertical ? "720×1280" : "1280×720"} or more looks sharp on phones.`, fix: "Render at 720×1280 (vertical)." });
    }
    if (duration < 45) issues.push({ kind: "length", severity: "medium", at: null, problem: `Only ${Math.round(duration)} s long.`, fix: "Check that every scene made it into the film." });
    if (metrics.kbps > 4500) issues.push({ kind: "bitrate", severity: "low", at: null, problem: `Heavy file (${metrics.kbps} kbps): slow to start on mobile data.`, fix: "Re-encode at CRF 26–28 (about 1.5–2.5 Mbps)." });
    if (metrics.kbps < 500) issues.push({ kind: "bitrate", severity: "medium", at: null, problem: `Very low quality file (${metrics.kbps} kbps): blurry.`, fix: "Re-encode at CRF 23–26." });

    // Look at one frame every 2 seconds: black frames, and stretches where nothing moves.
    const c = document.createElement("canvas");
    c.width = 36;
    c.height = 64;
    const g = c.getContext("2d", { willReadFrequently: true });
    let prev = null;
    let still = 0;
    let stillFrom = 0;
    let blackRun = 0;
    for (let t = 0.5; t < duration - 0.2; t += 2) {
      await new Promise((ok) => {
        v.onseeked = ok;
        v.currentTime = t;
      });
      g.drawImage(v, 0, 0, c.width, c.height);
      const px = g.getImageData(0, 0, c.width, c.height).data;
      const luma = new Float32Array(px.length / 4);
      let sum = 0;
      for (let i = 0; i < luma.length; i++) {
        luma[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
        sum += luma[i];
      }
      const mean = sum / luma.length;
      blackRun = mean < 8 ? blackRun + 1 : 0;
      if (blackRun === 2) issues.push({ kind: "black", severity: "high", at: t - 2, problem: "Black screen for 2 s or more.", fix: "A scene clip is missing; re-make that scene's picture." });
      if (prev) {
        let diff = 0;
        for (let i = 0; i < luma.length; i++) diff += Math.abs(luma[i] - prev[i]);
        diff /= luma.length;
        if (diff < 0.4 && mean >= 8) {
          if (!still) stillFrom = t - 2;
          still++;
        } else still = 0;
        if (still === 5) issues.push({ kind: "frozen", severity: "medium", at: stillFrom, problem: "The picture does not move for 10 s or more.", fix: "Give that scene a moving clip (camera move or motion)." });
      }
      prev = luma;
    }
    return { duration };
  } finally {
    v.removeAttribute("src");
    v.load();
    URL.revokeObjectURL(url);
  }
}
