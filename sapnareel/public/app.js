// Kahaanivaala frontend: a small hash router.
//   #/             home (open to everyone)
//   #/reels[/:id]  swipe-up feed of story videos (everyone; a 15 s taste without a pass)
//   #/watch/:id    player            (login + pass)
//   #/create       create a story    (login + pass)
//   #/login #/signup #/forgot #/reset/:token
//   #/plans        autopay: Rs 1 trial, then Rs 299 every 15 days (Razorpay)
//   #/account      pass status, payments, logout
//   #/admin        admin dashboard (+ Google Drive; #/admin/<message> after connecting)
//   #/contact #/terms #/privacy #/refund #/delivery   policy pages (Razorpay needs them)
import { state, api, app, esc, mediaUrl, goAfter } from "/lib.js";
import { MOODS } from "/music.js";
import { Player, exportStory, saveVideoToDrive } from "/player.js";
import { policyView, POLICY_LINKS } from "/policies.js";
import { startOneTap } from "/onetap.js";
import { refreshMe, renderAccountArea, updateBanner, authView, signedInView, forgotView, resetView, plansView, accountView, adminView, setupView } from "/account.js";

let activePlayer = null;

window.addEventListener("hashchange", route);
init();

async function init() {
  try {
    state.config = await api("/api/config");
  } catch { /* offline: keep defaults */ }
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  setupInstallButton();
  renderAccountArea();
  await refreshMe();
  route();
  // Logged-out visitors: Google's one-tap "Continue as …" (fastest sign-up), not on the login pages.
  if (!/^#\/(login|signup)/.test(location.hash)) {
    startOneTap((user, isNew) => {
      state.me = user;
      refreshMe();
      if (isNew && !user.has_access) location.hash = "#/plans";
      else route();
    });
  }
}

// "Install app" button, shown when the browser offers PWA installation.
function setupInstallButton() {
  const btn = document.getElementById("install");
  let deferred = null;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e;
    btn.hidden = false;
  });
  btn.addEventListener("click", async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice.catch(() => {});
    deferred = null;
    btn.hidden = true;
  });
  window.addEventListener("appinstalled", () => { btn.hidden = true; });
}

function route() {
  if (activePlayer) {
    activePlayer.destroy();
    activePlayer = null;
  }
  updateBanner();
  const path = location.hash.slice(1) || "/";
  const [, section, id, extra] = path.split("/");
  const views = {
    watch: () => watchView(id, extra),
    reels: () => reelsView(id),
    create: createView,
    login: () => authView("login", id && decodeURIComponent(id)),
    signup: () => authView("signup"),
    "login-phone": () => authView("login-phone"),
    "signup-phone": () => authView("signup-phone"),
    "signed-in": () => signedInView(id),
    "login-email": () => authView("login-email"),
    "signup-email": () => authView("signup-email"),
    forgot: forgotView,
    reset: () => resetView(id),
    plans: plansView,
    account: accountView,
    admin: () => adminView(id),
    setup: setupView,
    ...Object.fromEntries(POLICY_LINKS.map(([name]) => [name, () => policyView(name)])),
  };
  (views[section] || homeView)();
  document.querySelectorAll(".tabbar a").forEach((a) => a.classList.toggle("on", a.dataset.tab === (section || "home") ||
    (a.dataset.tab === "account" && ["login", "signup", "plans", "account"].includes(section))));
  window.scrollTo(0, 0);
}

/** Sends the visitor to log in / buy a pass first. Returns true when they may continue. */
function needsAccess() {
  if (!state.me) {
    goAfter("#/login");
    return false;
  }
  if (!state.me.has_access) {
    goAfter("#/plans");
    return false;
  }
  return true;
}

// ---------- Home ----------

async function homeView() {
  app().innerHTML = `<p class="hint">Loading…</p>`;
  let stories;
  try {
    stories = await api("/api/stories");
  } catch (err) {
    app().innerHTML = `<div class="empty"><h1>Can't load stories</h1><p>${esc(err.message)}</p></div>`;
    return;
  }
  const me = state.me;
  const cta = !me
    ? `<a class="btn btn-primary" href="#/signup">Start for ₹1</a>`
    : !me.has_access
      ? `<a class="btn btn-primary" href="#/plans">${me.trial_used ? "Turn on autopay · ₹299 / 15 days" : "Start your ₹1 trial"}</a>`
      : `<a class="btn btn-primary" href="#/create">+ Create a story</a>`;

  if (!stories.length) {
    app().innerHTML = `
      <div class="empty">
        <h1>Your ideas, told like a film</h1>
        <p>Write one line. AI writes the script, paints every scene, narrates it and adds music.</p>
        ${cta}
      </div>`;
    return;
  }
  const [hero] = stories;
  const mine = stories.filter((s) => s.mine);
  app().innerHTML = `
    <section class="hero" style="background-image:url('${mediaUrl(hero.cover_key)}')">
      <div class="hero-body">
        <span class="tag">New episode</span>
        <h1>${esc(hero.title)}</h1>
        <p>${esc(hero.idea)}</p>
        <div class="actions">
          <a class="btn btn-primary" href="#/watch/${hero.id}">▶ Play</a>
          <a class="btn" href="#/reels">▶ Reels</a>
          ${me && me.has_access ? "" : cta.replace("btn-primary", "")}
        </div>
      </div>
    </section>
    ${row("My stories", mine)}
    ${row("Latest", stories.slice(0, 20))}
    ${Object.entries(MOODS).map(([mood, label]) => row(label, stories.filter((s) => s.mood === mood))).join("")}`;
}

function row(title, items) {
  if (!items.length) return "";
  return `
    <section class="row">
      <h2>${esc(title)}</h2>
      <div class="rail">${items.map(card).join("")}</div>
    </section>`;
}

function card(s) {
  return `
    <a class="card" href="#/watch/${s.id}">
      <div class="thumb" style="background-image:url('${mediaUrl(s.cover_key)}')"></div>
      <div class="meta"><strong>${esc(s.title)}</strong><span>${s.scene_count} scenes · ${esc(MOODS[s.mood] || "")} · ${s.lang === "hi" ? "हिन्दी" : "English"}</span></div>
    </a>`;
}

// ---------- Create ----------

const STYLES = [
  "cinematic photoreal, 35mm film",
  "3D animated family film",
  "anime, hand-drawn, soft light",
  "watercolor storybook illustration",
  "dark fantasy oil painting",
  "black and white film noir",
  "retro sci-fi, neon, 1980s",
];

function createView() {
  if (!needsAccess()) return;
  app().innerHTML = `
    <section class="create">
      <h1>Create a story</h1>
      <p>Write the idea. AI writes the script, paints each scene, narrates it and picks the music.</p>
      <form id="create-form">
        <div class="field">
          <label for="idea">Story idea</label>
          <textarea id="idea" required maxlength="1000" placeholder="A lonely lighthouse keeper finds a message in a bottle that predicts tomorrow's storm…"></textarea>
        </div>
        <div class="grid-2">
          <div class="field">
            <label for="style">Visual style</label>
            <select id="style">${STYLES.map((s) => `<option>${esc(s)}</option>`).join("")}</select>
          </div>
          <div class="field">
            <label for="scenes">Scenes</label>
            <select id="scenes">${[3, 4, 5, 6, 7, 8, 10].map((n) => `<option ${n === 6 ? "selected" : ""}>${n}</option>`).join("")}</select>
          </div>
          <div class="field">
            <label for="mood">Background music</label>
            <select id="mood">
              <option value="">Auto (AI picks to fit the story)</option>
              ${Object.entries(MOODS).map(([v, label]) => `<option value="${v}">${esc(label)}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="lang">Language</label>
            <select id="lang"><option value="en">English</option><option value="hi">Hindi (हिन्दी)</option></select>
          </div>
          <div class="field">
            <label for="voice">Narrator</label>
            <select id="voice">
              <option value="ai">AI voice (saved, exportable)</option>
              <option value="browser">Device voice (live only)</option>
            </select>
            <div class="hint" id="voice-hint"></div>
          </div>
        </div>
        <button class="btn btn-primary" type="submit">✨ Generate story</button>
        <span class="hint small">Up to ${state.config.daily_limit || 5} stories a day.</span>
      </form>
      <div id="progress"></div>
    </section>`;

  const form = document.getElementById("create-form");
  const lang = document.getElementById("lang");
  const voice = document.getElementById("voice");
  const syncVoice = () => {
    const hindi = lang.value === "hi";
    voice.querySelector('[value="ai"]').disabled = hindi;
    voice.value = hindi ? "browser" : "ai";
    document.getElementById("voice-hint").textContent = hindi
      ? "The free AI voice has no Hindi yet, so your device's Hindi voice reads it."
      : "";
  };
  lang.addEventListener("change", syncVoice);
  syncVoice();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    const input = {
      idea: document.getElementById("idea").value.trim(),
      style: document.getElementById("style").value,
      scenes: Number(document.getElementById("scenes").value),
      lang: lang.value,
      voice: voice.value,
      mood: document.getElementById("mood").value || undefined,
    };
    await generate(input, null);
    submit.disabled = false;
  });
}

// Runs (or resumes) the pipeline: script -> each scene -> finish.
async function generate(input, story) {
  const box = document.getElementById("progress");
  box.innerHTML = `
    <div class="progress" aria-live="polite">
      <div class="status" id="p-status">Writing the script…</div>
      <div class="bar"><div id="p-bar"></div></div>
      <div class="thumbs" id="p-thumbs"></div>
      <div class="error" id="p-error" hidden></div>
      <div class="actions" id="p-actions"></div>
    </div>`;
  const status = document.getElementById("p-status");
  const bar = document.getElementById("p-bar");
  const thumbs = document.getElementById("p-thumbs");
  const errorBox = document.getElementById("p-error");
  const actions = document.getElementById("p-actions");

  try {
    if (!story) story = await api("/api/stories", { method: "POST", body: input });
    const total = story.scenes.length;
    thumbs.innerHTML = story.scenes.map((s) => `
      <figure>
        <div class="ph" id="ph-${s.idx}" ${s.image_key ? `style="background-image:url('${mediaUrl(s.image_key)}')"` : ""}></div>
        <figcaption>${s.idx + 1}. ${esc(s.narration)}</figcaption>
      </figure>`).join("");

    const updateBar = () => {
      const done = story.scenes.filter((x) => x.image_key).length;
      bar.style.width = `${Math.round((done / total) * 100)}%`;
    };
    updateBar();
    for (const s of story.scenes) {
      if (s.image_key) continue;
      status.textContent = `“${story.title}” — painting scene ${s.idx + 1} of ${total}…`;
      const ph = document.getElementById(`ph-${s.idx}`);
      ph.classList.add("busy");
      const out = await api(`/api/stories/${story.id}/scenes/${s.idx}/render`, { method: "POST" });
      Object.assign(s, out);
      ph.classList.remove("busy");
      ph.style.backgroundImage = `url('${mediaUrl(s.image_key)}')`;
      updateBar();
    }
    status.textContent = "Finishing up…";
    await api(`/api/stories/${story.id}/finish`, { method: "POST" });
    status.textContent = `“${story.title}” is ready!`;
    actions.innerHTML = `<a class="btn btn-primary" href="#/watch/${story.id}">▶ Watch now</a>`;
    // With Google Drive connected the story goes straight on to become a video file there:
    // the story page records it (it plays while recording) and uploads it.
    if (state.config.drive_video) {
      status.textContent = `“${story.title}” is ready! Making the video and saving it to Google Drive…`;
      setTimeout(() => { location.hash = `#/watch/${story.id}/save`; }, 1200);
    }
  } catch (err) {
    if (err.redirected) return;
    errorBox.hidden = false;
    errorBox.textContent = err.message;
    status.textContent = story ? "Paused — a scene failed." : "Couldn't write the script.";
    actions.innerHTML = `<button class="btn" type="button" id="retry">↻ ${story ? "Continue" : "Try again"}</button>`;
    document.getElementById("retry").addEventListener("click", () => generate(input, story));
  }
}

// ---------- Watch ----------

async function watchView(id, extra) {
  if (!needsAccess()) return;
  app().innerHTML = `<p class="hint">Loading…</p>`;
  let story;
  try {
    story = await api(`/api/stories/${id}`);
  } catch (err) {
    if (!err.redirected) {
      app().innerHTML = `<div class="empty"><h1>Story not found</h1><p>${esc(err.message)}</p><a class="btn" href="#/">Back home</a></div>`;
    }
    return;
  }
  const me = state.me;
  const canDelete = me && (me.is_admin || story.user_id === me.id);
  const hasVoiceAudio = story.scenes.every((s) => s.audio_key);
  const isOwner = me && (me.is_admin || story.user_id === me.id);
  const canSave = isOwner && state.config.drive_video;
  const video = story.video_key ? mediaUrl(story.video_key) : null;
  const playerHtml = video
    ? `<div class="player video-player"><video id="video" controls playsinline preload="metadata"
         ${story.cover_key ? `poster="${mediaUrl(story.cover_key)}"` : ""} src="${video}"></video></div>`
    : `<div class="player" id="player">
        <div class="stage" id="stage">
          <img class="layer" alt="">
          <img class="layer" alt="">
          <div class="subtitle" id="subtitle"></div>
          <div class="overlay" id="overlay">
            <h1>${esc(story.title)}</h1>
            <p>${esc(story.idea)}</p>
            <button class="btn btn-primary big-play" id="start" aria-label="Play">▶</button>
          </div>
        </div>
        <div class="controls">
          <button class="btn btn-ghost" id="prev" aria-label="Previous scene">⏮</button>
          <button class="btn btn-ghost" id="toggle" aria-label="Pause">⏸</button>
          <button class="btn btn-ghost" id="next" aria-label="Next scene">⏭</button>
          <span class="count" id="count">0 / ${story.scenes.length}</span>
          <span class="spacer"></span>
          <button class="btn btn-ghost" id="music" aria-pressed="true" title="Background music">🎵</button>
          <button class="btn btn-ghost" id="fs" aria-label="Full screen">⛶</button>
        </div>
        <div class="timeline" id="timeline">
          ${story.scenes.map((s) => `<button aria-label="Scene ${s.idx + 1}" data-i="${s.idx}"></button>`).join("")}
        </div>
      </div>`;
  app().innerHTML = `
    <section class="watch">
      ${playerHtml}
      <div class="story-info">
        <h1>${esc(story.title)}</h1>
        <p>${story.scenes.length} scenes · ${esc(story.style)} · ${esc(MOODS[story.mood] || "Calm")} music · ${story.lang === "hi" ? "Hindi" : "English"}</p>
        <div class="actions">
          ${video
            ? `<a class="btn" href="${video}?download=1" download>⬇ Download video</a>`
            : `<button class="btn" id="export">⬇ Download as video</button>`}
          ${canSave ? `<button class="btn" id="save-drive">🎬 ${video ? "Make the video again" : "Make video (Google Drive)"}</button>` : ""}
          <button class="btn" id="share">↗ Share</button>
          ${canDelete ? `<button class="btn btn-ghost" id="delete">🗑 Delete</button>` : ""}
        </div>
        <p class="export-status" id="export-status">${video ? `Video saved in Google Drive · ${(story.video_size / 1e6).toFixed(1)} MB` : hasVoiceAudio ? "" : "Device voice can't be recorded: the video gets music and subtitles, no narration."}</p>
        <div id="export-preview"></div>
      </div>
    </section>`;

  if (!video) activePlayer = new Player(story, document.getElementById("player"));
  document.getElementById("export")?.addEventListener("click", (e) => exportStory(story, e.currentTarget));
  const saveBtn = document.getElementById("save-drive");
  saveBtn?.addEventListener("click", () => saveToDrive(story, saveBtn));
  if (extra === "save" && saveBtn && !video) saveToDrive(story, saveBtn);
  document.getElementById("share").addEventListener("click", () => shareStory(story));
  document.getElementById("delete")?.addEventListener("click", () => deleteStory(story));
}

/** Records the story as a video in this tab and saves it in Google Drive; then everyone watches that file. */
async function saveToDrive(story, button) {
  const status = document.getElementById("export-status");
  const exportBtn = document.getElementById("export");
  button.disabled = true;
  if (exportBtn) exportBtn.disabled = true;
  // Stop the live player while recording, so the two don't play over each other.
  if (activePlayer && activePlayer.index >= 0 && !activePlayer.paused) activePlayer.toggle();
  try {
    await saveVideoToDrive(story, (msg) => { status.textContent = msg; }, document.getElementById("export-preview"));
    status.textContent = "Saved in Google Drive.";
    if (location.hash === `#/watch/${story.id}`) watchView(story.id);
    else location.hash = `#/watch/${story.id}`;
  } catch (err) {
    status.textContent = `Could not save the video: ${err.message}`;
    button.disabled = false;
    if (exportBtn) exportBtn.disabled = false;
  }
}

async function shareStory(story) {
  const url = `${location.origin}/#/watch/${story.id}`;
  const status = document.getElementById("export-status");
  if (navigator.share) {
    try {
      await navigator.share({ title: story.title, text: `Watch “${story.title}” on Kahaanivaala`, url });
    } catch { /* cancelled */ }
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    status.textContent = "Link copied!";
  } catch {
    status.textContent = url;
  }
}

async function deleteStory(story) {
  if (!confirm(`Delete “${story.title}”? Its images and audio are removed for good.`)) return;
  try {
    await api(`/api/stories/${story.id}`, { method: "DELETE" });
    location.hash = "#/";
  } catch (err) {
    if (!err.redirected) alert(err.message);
  }
}

// ---------- Reels (#/reels, #/reels/:id): swipe up for the next story ----------

const PREVIEW_SECONDS = 15; // without a pass: a taste of each video, then the ₹1 offer
let soundOn = false;

async function reelsView(startId) {
  app().innerHTML = `<p class="hint">Loading…</p>`;
  let stories;
  try {
    stories = await api("/api/stories");
  } catch (err) {
    app().innerHTML = `<div class="empty"><h1>Can't load reels</h1><p>${esc(err.message)}</p></div>`;
    return;
  }
  if (!stories.length) {
    app().innerHTML = `<div class="empty"><h1>No reels yet</h1><p>Create the first story.</p><a class="btn btn-primary" href="#/create">+ Create a story</a></div>`;
    return;
  }
  // Stories with a video first (they play right here), newest first within each group.
  stories.sort((a, b) => (!!b.video_key - !!a.video_key) || b.created_at - a.created_at);
  const start = Math.max(0, stories.findIndex((s) => s.id === startId));
  const canWatch = !!state.me?.has_access;
  const gate = !state.me
    ? `<a class="btn btn-primary" href="#/signup">Start for ₹1</a>`
    : `<a class="btn btn-primary" href="#/plans">${state.me.trial_used ? "Turn on autopay" : "Start your ₹1 trial"}</a>`;

  document.body.classList.add("reels-mode");
  app().innerHTML = `
    <section class="reels" id="reels" aria-label="Reels. Swipe up for the next story.">
      ${stories.map((s) => `
        <article class="reel" data-id="${s.id}">
          <div class="reel-bg" style="background-image:url('${mediaUrl(s.cover_key)}')"></div>
          ${s.video_key
            ? `<video class="reel-media" playsinline loop muted preload="none" poster="${mediaUrl(s.cover_key)}" data-src="${mediaUrl(s.video_key)}"></video>
               <div class="reel-paused" hidden>▶</div>`
            : `<a class="reel-media reel-still" href="#/watch/${s.id}" style="background-image:url('${mediaUrl(s.cover_key)}')">
                 <span class="reel-play">▶ Play story</span></a>`}
          <div class="reel-info">
            <strong>${esc(s.title)}</strong>
            <p>${esc(s.idea)}</p>
            <span>by ${esc(s.author)} · ${s.scene_count} scenes · ${esc(MOODS[s.mood] || "")}</span>
          </div>
          <div class="reel-side">
            ${s.video_key ? `<button class="reel-btn" data-act="sound" aria-label="Sound">${soundOn ? "🔊" : "🔇"}</button>` : ""}
            <a class="reel-btn" href="#/watch/${s.id}" aria-label="Open full player">⤢</a>
            <button class="reel-btn" data-act="share" aria-label="Share">↗</button>
          </div>
          ${s.video_key ? `<div class="reel-progress"><i></i></div>` : ""}
          ${canWatch ? "" : `<div class="reel-gate" hidden><p>Enjoying it? Watch every story in full.</p>${gate}</div>`}
        </article>`).join("")}
    </section>`;

  const feed = document.getElementById("reels");
  const reels = [...feed.querySelectorAll(".reel")];
  fitReels();
  let active = null;

  const videoOf = (reel) => reel?.querySelector("video");
  const load = (reel) => {
    const v = videoOf(reel);
    if (v && !v.src) {
      v.src = v.dataset.src;
      v.preload = "auto";
    }
  };
  const play = (reel) => {
    const v = videoOf(reel);
    if (!v) return;
    v.muted = !soundOn;
    v.play().then(() => (reel.querySelector(".reel-paused").hidden = true)).catch(() => {
      reel.querySelector(".reel-paused").hidden = false; // the browser wants a tap first
    });
  };
  const activate = (reel) => {
    if (active === reel) return;
    if (active) videoOf(active)?.pause();
    active = reel;
    load(reel);
    load(reel.nextElementSibling); // the next one starts loading early, so swiping is instant
    play(reel);
    history.replaceState(null, "", `#/reels/${reel.dataset.id}`);
  };
  const observer = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting && e.intersectionRatio >= 0.6) activate(e.target);
  }, { root: feed, threshold: [0.6] });
  reels.forEach((r) => observer.observe(r));

  reels.forEach((reel) => {
    const v = videoOf(reel);
    if (!v) return;
    const bar = reel.querySelector(".reel-progress i");
    const gateEl = reel.querySelector(".reel-gate");
    v.addEventListener("timeupdate", () => {
      if (v.duration) bar.style.width = `${(v.currentTime / v.duration) * 100}%`;
      if (gateEl && v.currentTime >= PREVIEW_SECONDS) {
        v.pause();
        gateEl.hidden = false;
      }
    });
    v.addEventListener("click", () => {
      if (gateEl && !gateEl.hidden) return;
      if (v.paused) play(reel);
      else {
        v.pause();
        reel.querySelector(".reel-paused").hidden = false;
      }
    });
    reel.querySelector(".reel-paused").addEventListener("click", () => play(reel));
  });

  feed.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const reel = btn.closest(".reel");
    if (btn.dataset.act === "sound") {
      soundOn = !soundOn;
      feed.querySelectorAll('[data-act="sound"]').forEach((b) => (b.textContent = soundOn ? "🔊" : "🔇"));
      if (videoOf(active)) videoOf(active).muted = !soundOn;
      if (reel === active && videoOf(reel)?.paused) play(reel);
    } else if (btn.dataset.act === "share") {
      const story = stories.find((s) => s.id === reel.dataset.id);
      const url = `${location.origin}/#/reels/${story.id}`;
      if (navigator.share) navigator.share({ title: story.title, url }).catch(() => {});
      else navigator.clipboard?.writeText(url).then(() => { btn.textContent = "✓"; setTimeout(() => (btn.textContent = "↗"), 1500); });
    }
  });

  const onKey = (e) => {
    if (e.target.closest("input, textarea, select")) return;
    const i = reels.indexOf(active);
    if (e.key === "ArrowDown" || e.key === "j") { e.preventDefault(); reels[Math.min(reels.length - 1, i + 1)]?.scrollIntoView({ behavior: "smooth" }); }
    if (e.key === "ArrowUp" || e.key === "k") { e.preventDefault(); reels[Math.max(0, i - 1)]?.scrollIntoView({ behavior: "smooth" }); }
    if (e.key === " " && videoOf(active)) { e.preventDefault(); videoOf(active).click(); }
    if (e.key === "m") active?.querySelector('[data-act="sound"]')?.click();
  };
  document.addEventListener("keydown", onKey);
  window.addEventListener("resize", fitReels);

  reels[start].scrollIntoView({ block: "start" });
  activate(reels[start]);

  activePlayer = {
    destroy() {
      observer.disconnect();
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", fitReels);
      feed.querySelectorAll("video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.load(); });
      document.body.classList.remove("reels-mode");
    },
  };
}

/** Reels fill the screen between the top bar and the bottom tab bar. */
function fitReels() {
  const feed = document.getElementById("reels");
  if (!feed) return;
  const top = feed.getBoundingClientRect().top + window.scrollY;
  const tabbar = document.querySelector(".tabbar");
  const bottom = tabbar && getComputedStyle(tabbar).display !== "none" ? tabbar.offsetHeight : 0;
  feed.style.height = `${Math.max(320, window.innerHeight - top - bottom)}px`;
}
