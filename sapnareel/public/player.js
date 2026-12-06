// Story player (pictures + motion + narration + music) and video export.
import { esc, mediaUrl, sleep } from "/lib.js";
import { renderMusic, MusicPlayer } from "/music.js";

export class Player {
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

    // Easy on phones: tap the picture to pause / play, swipe left / right for the next / previous scene.
    this.stage.addEventListener("click", (e) => {
      if (e.target.closest("button, a")) return;
      if (this.index >= 0 && this.overlay.hidden) this.toggle();
    });
    let x0 = null;
    this.stage.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; }, { passive: true });
    this.stage.addEventListener("touchend", (e) => {
      if (x0 == null || this.index < 0) return;
      const dx = e.changedTouches[0].clientX - x0;
      x0 = null;
      if (Math.abs(dx) > 50) root.querySelector(dx < 0 ? "#next" : "#prev").click();
    });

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

export async function exportStory(story, button) {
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

export async function renderVideo(story, onStatus, previewHost) {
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
  // 2.5 Mbit/s is plenty for 720p pictures that move slowly, and keeps uploads to Drive small.
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_500_000 });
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
      onStatus(`Making the video… ${Math.min(100, Math.round((t / total) * 100))}% (keep this tab open)`);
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

// ---------- Save the video to Google Drive (through our server) ----------

/** Records the story and uploads it to Drive in chunks. Calls onStatus with progress text. */
export async function saveVideoToDrive(story, onStatus, previewHost) {
  const blob = await renderVideo(story, onStatus, previewHost);
  const type = blob.type || "video/webm";
  const start = await fetch(`/api/stories/${story.id}/video/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type, size: blob.size }),
  });
  const info = await start.json().catch(() => ({}));
  if (!start.ok) throw new Error(info.error || `Could not start the upload (${start.status}).`);

  let pos = 0;
  let tries = 0;
  while (pos < blob.size) {
    const chunk = blob.slice(pos, Math.min(blob.size, pos + info.chunk_size));
    onStatus(`Saving to Google Drive… ${Math.round((pos / blob.size) * 100)}% (${(blob.size / 1e6).toFixed(1)} MB)`);
    let res;
    let out = {};
    try {
      res = await fetch(`/api/stories/${story.id}/video/chunk?start=${pos}`, { method: "PUT", body: chunk });
      out = await res.json().catch(() => ({}));
    } catch {
      res = null; // offline for a moment: try the same chunk again
    }
    if (res && (res.ok || res.status === 409) && typeof out.next === "number" && !out.done) {
      pos = out.next;
      tries = 0;
      continue;
    }
    if (res?.ok && out.done) return { key: out.video_key, blob };
    if (++tries > 3) throw new Error(out.error || "The upload to Google Drive stopped. Please try again.");
    await new Promise((r) => setTimeout(r, 1500 * tries));
  }
  throw new Error("The upload ended early. Please try again.");
}
