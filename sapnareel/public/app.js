// SapnaReel frontend: tiny hash router with three screens (home, create, watch).
import { MOODS, renderMusic, MusicPlayer } from "/music.js";

const app = document.getElementById("app");
const banner = document.getElementById("banner");
const KEY_STORAGE = "sapnareel-create-key";
let config = { createKeyRequired: false, mock: false };
let activePlayer = null;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const mediaUrl = (key) => `/media/${key.split("/").map(encodeURIComponent).join("/")}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, { method = "GET", body } = {}) {
  const headers = {};
  if (body) headers["content-type"] = "application/json";
  const key = localStorage.getItem(KEY_STORAGE);
  if (key) headers["x-create-key"] = key;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- Router ----------

window.addEventListener("hashchange", route);
init();

async function init() {
  try {
    config = await api("/api/config");
  } catch { /* offline: keep defaults */ }
  if (config.mock) {
    banner.hidden = false;
    banner.textContent = "Mock mode: AI is faked (no neurons used). Set MOCK_AI to 0 for real stories.";
  }
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  setupInstallButton();
  route();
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
  const path = location.hash.slice(1) || "/";
  const [, section, id] = path.split("/");
  if (section === "watch" && id) watchView(id);
  else if (section === "create") createView();
  else homeView();
  window.scrollTo(0, 0);
}

// ---------- Home ----------

async function homeView() {
  app.innerHTML = `<p class="hint">Loading…</p>`;
  let stories;
  try {
    stories = await api("/api/stories");
  } catch (err) {
    app.innerHTML = `<div class="empty"><h1>Can't load stories</h1><p>${esc(err.message)}</p></div>`;
    return;
  }
  if (!stories.length) {
    app.innerHTML = `
      <div class="empty">
        <h1>No stories yet</h1>
        <p>Write a one-line idea and AI turns it into a narrated, movie-style episode.</p>
        <a class="btn btn-primary" href="#/create">Create your first story</a>
      </div>`;
    return;
  }
  const [hero, ...rest] = stories;
  app.innerHTML = `
    <section class="hero" style="background-image:url('${mediaUrl(hero.cover_key)}')">
      <div class="hero-body">
        <span class="tag">New episode</span>
        <h1>${esc(hero.title)}</h1>
        <p>${esc(hero.idea)}</p>
        <a class="btn btn-primary" href="#/watch/${hero.id}">▶ Play</a>
      </div>
    </section>
    ${row("Latest", [hero, ...rest].slice(0, 20))}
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
  const savedKey = localStorage.getItem(KEY_STORAGE) || "";
  app.innerHTML = `
    <section class="create">
      <h1>Create a story</h1>
      <p>Write the idea. AI writes the script, paints each scene and narrates it.</p>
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
        <div class="field" ${config.createKeyRequired ? "" : "hidden"}>
          <label for="key">Create key <span class="hint">(set by the app owner)</span></label>
          <input id="key" type="password" autocomplete="off" value="${esc(savedKey)}">
        </div>
        <button class="btn btn-primary" type="submit">✨ Generate story</button>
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
    const keyInput = document.getElementById("key");
    if (keyInput.value) localStorage.setItem(KEY_STORAGE, keyInput.value);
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
  } catch (err) {
    errorBox.hidden = false;
    errorBox.textContent = err.message;
    status.textContent = story ? "Paused — a scene failed." : "Couldn't write the script.";
    actions.innerHTML = `<button class="btn" type="button" id="retry">↻ ${story ? "Continue" : "Try again"}</button>`;
    document.getElementById("retry").addEventListener("click", () => generate(input, story));
  }
}

// ---------- Watch ----------

async function watchView(id) {
  app.innerHTML = `<p class="hint">Loading…</p>`;
  let story;
  try {
    story = await api(`/api/stories/${id}`);
  } catch (err) {
    app.innerHTML = `<div class="empty"><h1>Story not found</h1><p>${esc(err.message)}</p><a class="btn" href="#/">Back home</a></div>`;
    return;
  }
  const hasVoiceAudio = story.scenes.every((s) => s.audio_key);
  app.innerHTML = `
    <section class="watch">
      <div class="player" id="player">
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
      </div>
      <div class="story-info">
        <h1>${esc(story.title)}</h1>
        <p>${story.scenes.length} scenes · ${esc(story.style)} · ${esc(MOODS[story.mood] || "Calm")} music · ${story.lang === "hi" ? "Hindi" : "English"}</p>
        <div class="actions">
          <button class="btn" id="export">⬇ Download as video</button>
          <button class="btn" id="share">↗ Share</button>
          <button class="btn btn-ghost" id="delete">🗑 Delete</button>
        </div>
        <p class="export-status" id="export-status">${hasVoiceAudio ? "" : "Device voice can't be recorded: the video gets music and subtitles, no narration."}</p>
        <div id="export-preview"></div>
      </div>
    </section>`;

  activePlayer = new Player(story, document.getElementById("player"));
  document.getElementById("export").addEventListener("click", (e) => exportStory(story, e.currentTarget));
  document.getElementById("share").addEventListener("click", () => shareStory(story));
  document.getElementById("delete").addEventListener("click", () => deleteStory(story));
}

async function shareStory(story) {
  const url = `${location.origin}/#/watch/${story.id}`;
  const status = document.getElementById("export-status");
  if (navigator.share) {
    try {
      await navigator.share({ title: story.title, text: `Watch “${story.title}” on SapnaReel`, url });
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
  } catch (err) {
    if (!/key/i.test(err.message)) return alert(err.message);
    const key = prompt("Enter the create key to delete this story:");
    if (!key) return;
    localStorage.setItem(KEY_STORAGE, key);
    try {
      await api(`/api/stories/${story.id}`, { method: "DELETE" });
    } catch (err2) {
      return alert(err2.message);
    }
  }
  location.hash = "#/";
}

class Player {
  constructor(story, root) {
    this.story = story;
    this.root = root;
    this.stage = root.querySelector("#stage");
    this.layers = [...root.querySelectorAll(".layer")];
    this.front = 0;
    this.subtitle = root.querySelector("#subtitle");
    this.overlay = root.querySelector("#overlay");
    this.count = root.querySelector("#count");
    this.toggleBtn = root.querySelector("#toggle");
    this.audio = new Audio();
    this.token = 0;
    this.index = -1;
    this.paused = false;
    this.music = new MusicPlayer();
    this.musicBuffer = renderMusic(story.mood, story.id); // composed while the viewer reads the title
    this.musicOn = false;
    this.musicBtn = root.querySelector("#music");
    this.syncMusicButton();
    this.musicBtn.addEventListener("click", () => {
      this.music.setEnabled(!this.music.enabled);
      this.syncMusicButton();
      if (this.music.enabled && this.musicOn) this.music.start(this.musicBuffer);
    });

    // Preload every image so scene changes are instant.
    story.scenes.forEach((s) => { new Image().src = mediaUrl(s.image_key); });

    root.querySelector("#start").addEventListener("click", () => this.playFrom(0));
    root.querySelector("#prev").addEventListener("click", () => this.playFrom(Math.max(0, this.index - 1)));
    root.querySelector("#next").addEventListener("click", () => {
      if (this.index < story.scenes.length - 1) this.playFrom(this.index + 1);
    });
    this.toggleBtn.addEventListener("click", () => this.toggle());
    root.querySelector("#fs").addEventListener("click", () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else root.requestFullscreen?.();
    });
    root.querySelector("#timeline").addEventListener("click", (e) => {
      const i = e.target.dataset?.i;
      if (i != null) this.playFrom(Number(i));
    });
    this.onKey = (e) => {
      if (e.target.closest("input, textarea, select")) return;
      if (e.key === " ") { e.preventDefault(); this.toggle(); }
      if (e.key === "ArrowRight") root.querySelector("#next").click();
      if (e.key === "ArrowLeft") root.querySelector("#prev").click();
      if (e.key === "f") root.querySelector("#fs").click();
      if (e.key === "m") this.musicBtn.click();
    };
    document.addEventListener("keydown", this.onKey);

    if (story.scenes[0]) this.showImage(0, false);
  }

  async playFrom(i) {
    const t = ++this.token;
    this.stopNarration();
    if (this.paused) this.music.resume();
    this.setPaused(false);
    if (!this.overlay.hidden || !this.musicOn) {
      // Starting (or replaying) the story: start the music from the top.
      this.musicOn = true;
      this.music.start(this.musicBuffer);
    }
    this.overlay.hidden = true;
    for (let k = i; k < this.story.scenes.length; k++) {
      if (t !== this.token) return;
      this.index = k;
      this.updateUi();
      this.showImage(k, true);
      await this.narrate(k);
      if (t !== this.token) return;
      await sleep(500);
    }
    if (t === this.token) this.end();
  }

  showImage(k, animate) {
    const scene = this.story.scenes[k];
    const next = this.layers[1 - this.front];
    const prev = this.layers[this.front];
    next.className = "layer";
    next.src = mediaUrl(scene.image_key);
    if (animate) {
      next.style.setProperty("--dur", `${estimateSeconds(scene.narration) + 3}s`);
      void next.offsetWidth; // restart the CSS animation
      next.classList.add(`kb-${scene.camera}`);
    }
    next.classList.add("on");
    prev.classList.remove("on");
    this.front = 1 - this.front;
  }

  async narrate(k) {
    this.music.duck(true);
    await this.speak(k);
    this.music.duck(false);
  }

  speak(k) {
    const scene = this.story.scenes[k];
    this.subtitle.innerHTML = `<span>${esc(scene.narration)}</span>`;
    const fallbackMs = estimateSeconds(scene.narration) * 1000;
    return new Promise((resolve) => {
      if (scene.audio_key) {
        this.audio.src = mediaUrl(scene.audio_key);
        this.audio.onended = resolve;
        this.audio.onerror = () => setTimeout(resolve, fallbackMs);
        this.audio.play().catch(() => setTimeout(resolve, fallbackMs));
      } else if ("speechSynthesis" in window) {
        const u = new SpeechSynthesisUtterance(scene.narration);
        u.lang = this.story.lang === "hi" ? "hi-IN" : "en-US";
        const voice = speechSynthesis.getVoices().find((v) => v.lang.replace("_", "-").startsWith(u.lang.slice(0, 2)));
        if (voice) u.voice = voice;
        u.rate = 0.95;
        let started = false;
        u.onstart = () => { started = true; };
        u.onend = resolve;
        u.onerror = () => setTimeout(resolve, fallbackMs);
        speechSynthesis.speak(u);
        // Some devices have no voice for the language and never start speaking:
        // fall back to a reading-time timer so the story keeps playing.
        setTimeout(() => {
          if (!started && !this.paused) setTimeout(resolve, Math.max(0, fallbackMs - 2500));
        }, 2500);
      } else {
        setTimeout(resolve, fallbackMs);
      }
    });
  }

  toggle() {
    if (this.index < 0 || !this.overlay.hidden) return this.playFrom(0);
    this.setPaused(!this.paused);
    if (this.paused) {
      this.audio.pause();
      this.music.pause();
      if ("speechSynthesis" in window) speechSynthesis.pause();
    } else {
      if (this.audio.src && !this.audio.ended) this.audio.play().catch(() => {});
      this.music.resume();
      if ("speechSynthesis" in window) speechSynthesis.resume();
    }
  }

  setPaused(p) {
    this.paused = p;
    this.stage.classList.toggle("paused", p);
    this.toggleBtn.textContent = p ? "▶" : "⏸";
    this.toggleBtn.setAttribute("aria-label", p ? "Play" : "Pause");
  }

  stopNarration() {
    this.audio.onended = null;
    this.audio.pause();
    if ("speechSynthesis" in window) speechSynthesis.cancel();
  }

  syncMusicButton() {
    this.musicBtn.setAttribute("aria-pressed", String(this.music.enabled));
    this.musicBtn.setAttribute("aria-label", this.music.enabled ? "Turn music off" : "Turn music on");
    this.musicBtn.classList.toggle("off", !this.music.enabled);
  }

  updateUi() {
    this.count.textContent = `${this.index + 1} / ${this.story.scenes.length}`;
    this.root.querySelectorAll("#timeline button").forEach((b, i) => {
      b.classList.toggle("done", i < this.index);
      b.classList.toggle("now", i === this.index);
    });
  }

  end() {
    this.musicOn = false;
    this.music.stop(3);
    this.subtitle.innerHTML = "";
    this.overlay.hidden = false;
    this.overlay.innerHTML = `
      <h1>The End</h1>
      <p>${esc(this.story.title)}</p>
      <div class="actions">
        <button class="btn btn-primary" id="replay">↻ Watch again</button>
        <a class="btn" href="#/">More stories</a>
      </div>`;
    this.overlay.querySelector("#replay").addEventListener("click", () => this.playFrom(0));
  }

  destroy() {
    this.token++;
    this.stopNarration();
    this.music.destroy();
    document.removeEventListener("keydown", this.onKey);
  }
}

function estimateSeconds(text) {
  const words = String(text).trim().split(/\s+/).length;
  return Math.max(4, words / 2.4 + 1);
}

// ---------- Export to a video file (all in the browser, free) ----------

async function exportStory(story, button) {
  const statusEl = document.getElementById("export-status");
  button.disabled = true;
  try {
    const blob = await renderVideo(story, (msg) => { statusEl.textContent = msg; }, document.getElementById("export-preview"));
    const ext = blob.type.includes("mp4") ? "mp4" : "webm";
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${story.title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "story"}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    statusEl.textContent = `Saved ${ext.toUpperCase()} (${(blob.size / 1e6).toFixed(1)} MB).`;
  } catch (err) {
    statusEl.textContent = `Export failed: ${err.message}`;
  } finally {
    button.disabled = false;
  }
}

async function renderVideo(story, onStatus, previewHost) {
  if (!("MediaRecorder" in window) || !HTMLCanvasElement.prototype.captureStream) {
    throw new Error("this browser can't record video (try Chrome or Edge)");
  }
  const W = 1280, H = 720, TITLE = 3, END = 3, PAD = 0.8;
  const withMusic = localStorage.getItem("sapnareel-music") !== "off";
  onStatus("Loading scenes and composing music…");
  const musicBuffer = withMusic ? await renderMusic(story.mood, story.id) : null;
  const images = await Promise.all(story.scenes.map((s) => loadImage(mediaUrl(s.image_key))));
  const ac = new AudioContext();
  const dest = ac.createMediaStreamDestination();
  const buffers = await Promise.all(story.scenes.map(async (s) => {
    if (!s.audio_key) return null;
    const buf = await (await fetch(mediaUrl(s.audio_key))).arrayBuffer();
    return ac.decodeAudioData(buf);
  }));
  const durs = story.scenes.map((s, i) => (buffers[i] ? buffers[i].duration + PAD : estimateSeconds(s.narration)));
  const starts = [];
  durs.reduce((t, d, i) => { starts[i] = t; return t + d; }, TITLE);
  const total = TITLE + durs.reduce((a, b) => a + b, 0) + END;

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  // The canvas must be in the page for browsers to keep capturing frames;
  // it doubles as a live preview of the recording.
  canvas.className = "export-preview";
  previewHost.appendChild(canvas);
  const stream = canvas.captureStream(30);
  if (musicBuffer || buffers.some(Boolean)) dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
  const mime = ["video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"]
    .find((m) => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 5_000_000 });
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise((r) => { rec.onstop = r; });

  await ac.resume();
  // Audio is scheduled on the audio clock; frames are drawn on the wall clock
  // from the same starting moment (the two stay in step in real browsers).
  const LEAD = 0.2;
  const audioT0 = ac.currentTime + LEAD;
  const wallT0 = performance.now() / 1000 + LEAD;
  buffers.forEach((b, i) => {
    if (!b) return;
    const src = ac.createBufferSource();
    src.buffer = b;
    src.connect(dest);
    src.start(audioT0 + starts[i]);
  });
  if (musicBuffer) {
    // Music loops under the whole video: fades in, dips under each line of
    // narration, and fades out over the end card.
    const music = ac.createBufferSource();
    music.buffer = musicBuffer;
    music.loop = true;
    const gain = ac.createGain();
    const LEVEL = 0.55, DUCK = 0.22;
    const g = gain.gain;
    g.setValueAtTime(0, audioT0);
    g.linearRampToValueAtTime(LEVEL, audioT0 + 2);
    buffers.forEach((b, i) => {
      if (!b) return;
      const s = audioT0 + starts[i];
      g.setTargetAtTime(DUCK, s - 0.2, 0.15);
      g.setTargetAtTime(LEVEL, s + b.duration, 0.3);
    });
    const endAt = audioT0 + total;
    g.setTargetAtTime(LEVEL, endAt - END - 0.5, 0.2);
    g.linearRampToValueAtTime(0, endAt);
    music.connect(gain).connect(dest);
    music.start(audioT0);
    music.stop(endAt + 0.1);
  }
  rec.start(1000);

  const drawFrame = (t) => {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    if (t < TITLE) {
      drawCard(ctx, W, H, story.title, Math.min(1, t / 0.8, (TITLE - t) / 0.6));
      return;
    }
    if (t >= total - END) {
      drawCard(ctx, W, H, "The End", Math.min(1, (t - (total - END)) / 0.8));
      return;
    }
    let i = starts.findIndex((s, k) => t >= s && t < s + durs[k]);
    if (i < 0) i = story.scenes.length - 1;
    const p = (t - starts[i]) / durs[i];
    const fade = Math.min(1, (t - starts[i]) / 0.8);
    if (i > 0 && fade < 1) drawKenBurns(ctx, W, H, images[i - 1], story.scenes[i - 1].camera, 1);
    drawKenBurns(ctx, W, H, images[i], story.scenes[i].camera, p, fade);
    drawSubtitle(ctx, W, H, story.scenes[i].narration);
  };

  await new Promise((resolve) => {
    const tick = () => {
      const t = performance.now() / 1000 - wallT0;
      drawFrame(Math.max(0, t));
      onStatus(`Recording… ${Math.min(100, Math.round((t / total) * 100))}% (keep this tab open)`);
      if (t >= total) resolve();
      else requestAnimationFrame(tick);
    };
    tick();
  });
  rec.stop();
  await stopped;
  ac.close();
  canvas.remove();
  return new Blob(chunks, { type: mime.split(";")[0] });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`could not load ${src}`));
    img.src = src;
  });
}

function drawKenBurns(ctx, W, H, img, camera, p, alpha = 1) {
  const e = p <= 0 ? 0 : p >= 1 ? 1 : p * p * (3 - 2 * p); // smoothstep
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  const base = Math.max(W / iw, H / ih);
  let zoom = 1 + 0.18 * e;
  let dx = 0;
  if (camera === "zoom-out") zoom = 1.2 - 0.2 * e;
  if (camera === "pan-left") { zoom = 1.2; dx = 0.04 - 0.08 * e; }
  if (camera === "pan-right") { zoom = 1.2; dx = -0.04 + 0.08 * e; }
  const w = iw * base * zoom;
  const h = ih * base * zoom;
  ctx.globalAlpha = alpha;
  ctx.drawImage(img, (W - w) / 2 + dx * W, (H - h) / 2, w, h);
  ctx.globalAlpha = 1;
  const g = ctx.createRadialGradient(W / 2, H / 2, H * 0.35, W / 2, H / 2, W * 0.7);
  g.addColorStop(0, "rgba(0,0,0,0)");
  g.addColorStop(1, "rgba(0,0,0,0.55)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
}

function drawCard(ctx, W, H, text, alpha) {
  ctx.globalAlpha = Math.max(0, alpha);
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "700 56px system-ui, 'Noto Sans Devanagari', sans-serif";
  wrapLines(ctx, text, W * 0.8).forEach((line, i, all) => {
    ctx.fillText(line, W / 2, H / 2 + (i - (all.length - 1) / 2) * 68);
  });
  ctx.globalAlpha = 1;
}

function drawSubtitle(ctx, W, H, text) {
  ctx.font = "600 32px system-ui, 'Noto Sans Devanagari', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const lines = wrapLines(ctx, text, W * 0.8);
  const lh = 44;
  const top = H - 50 - lines.length * lh;
  const width = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 40;
  ctx.fillStyle = "rgba(0,0,0,0.5)";
  ctx.fillRect((W - width) / 2, top - 10, width, lines.length * lh + 20);
  ctx.fillStyle = "#fff";
  lines.forEach((line, i) => ctx.fillText(line, W / 2, top + lh / 2 + i * lh));
}

function wrapLines(ctx, text, maxWidth) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = "";
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = w;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  return lines;
}
