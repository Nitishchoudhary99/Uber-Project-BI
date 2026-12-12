// Watch page (#/watch/:id): a phone-first player like short-drama apps, with more control.
//   - tap: play / pause · double-tap left / right: back / forward 10 s (or a scene) · hold: 2x speed
//   - speed 0.75x-2x · seek bar you can drag · picture-in-picture · full screen · lock-screen controls
//   - picks up where you left off · plays the next episode by itself (5 s countdown, can be turned off)
//   - episodes sheet, like, My List, share; the owner makes the next episode ("Aage kya hua?") right here
import { state, api, app, esc, mediaUrl, view, needsAccess } from "/lib.js";
import { Player, exportStory, saveVideoToDrive } from "/player.js";
import { generate } from "/make.js";
import { narrateStory } from "/voice.js";
import { fmtTime, fmtCount, setMark, shareLink, ProgressSaver, GENRES as MOODS } from "/series.js";
import { ico } from "/icons.js";

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const SKIP = 10; // seconds for double-tap / j / l
const NEXT_IN = 5; // seconds before the next episode starts

const getSpeed = () => {
  const s = Number(localStorage.getItem("kahanitv-speed"));
  return SPEEDS.includes(s) ? s : 1;
};
const autoNextOn = () => localStorage.getItem("kahanitv-autonext") !== "off";

export async function watchView(id, extra) {
  app().innerHTML = `<p class="hint">Loading…</p>`; // free episodes open for all; the server sends others to login / plans
  let story;
  try {
    story = await api(`/api/stories/${id}`);
  } catch (err) {
    if (!err.redirected) {
      app().innerHTML = `<div class="empty"><h1>Story not found</h1><p>${esc(err.message)}</p><a class="btn" href="#/">Back home</a></div>`;
    }
    return;
  }
  if (location.hash.split("/")[2] !== id) return; // the viewer already went elsewhere

  const me = state.me;
  const isOwner = !!me?.is_admin; // only the KahaniTV team makes and edits stories
  const canDelete = isOwner || (!!me && story.user_id === me.id);
  const eps = story.episodes.filter((e) => e.status === "ready" || e.id === story.id);
  const at = eps.findIndex((e) => e.id === story.id);
  const next = eps[at + 1] || null;
  const vertical = story.format === "vertical";
  const video = story.video_key ? mediaUrl(story.video_key) : null;
  const hasVoiceAudio = story.scenes.every((s) => s.audio_key);
  const epLabel = eps.length > 1 || story.episode > 1 ? `EP ${story.episode}` : "";
  const cover = story.cover_key ? mediaUrl(story.cover_key) : "";
  // Episodes past the free ones show a small lock until the viewer has a pass.
  const free = state.config.free_episodes || 2;
  const locked = (e) => !(me?.has_access || me?.is_admin) && (e.episode || 1) > free;

  const media = video
    ? `<video id="video" playsinline preload="auto" ${cover ? `poster="${cover}"` : ""} src="${video}"></video>`
    : `<div class="stage" id="stage">
         <img class="layer" alt=""><img class="layer" alt="">
         <div class="subtitle" id="subtitle"></div>
         <div class="overlay" id="overlay">
           <h1>${esc(story.series_title)}</h1>
           ${epLabel ? `<p class="ov-ep">${epLabel} · ${esc(story.title)}</p>` : `<p>${esc(story.idea)}</p>`}
           <div class="ov-actions">
             <button class="btn big-play" id="start" aria-label="Play">${ico("play", 32)}</button>
           </div>
         </div>
       </div>`;

  app().innerHTML = `
    <section class="watch ${vertical ? "is-vertical" : "is-wide"}">
      <div class="pl ${video ? "pl-video" : "pl-scenes"}" id="pl" tabindex="-1">
        ${cover ? `<div class="pl-bg" style="background-image:url('${cover}')"></div>` : ""}
        ${media}
        <div class="pl-tap" id="pl-tap" aria-hidden="true"></div>
        <div class="pl-flash" id="pl-flash" aria-live="polite"></div>
        <div class="pl-toast" id="pl-toast" hidden></div>
        <div class="pl-top">
          <a class="pl-icon" href="#/" id="pl-back" aria-label="Back">${ico("back", 22)}</a>
          <div class="pl-title"><strong>${esc(story.series_title)}</strong>${epLabel ? `<span>${epLabel ? `Episode ${story.episode}${eps.length > 1 ? ` of ${eps.length}` : ""}` : ""}</span>` : ""}</div>
        </div>
        <div class="pl-side">
          <button class="pl-act ${story.liked ? "on" : ""}" id="like" aria-pressed="${story.liked}" aria-label="Like"><b>${ico(story.liked ? "heartOn" : "heart", 28)}</b><span>${fmtCount(story.likes)}</span></button>
          <button class="pl-act ${story.saved ? "on" : ""}" id="save" aria-pressed="${story.saved}" aria-label="My List"><b>${ico(story.saved ? "check" : "plus", 28)}</b><span>My List</span></button>
          ${eps.length > 1 || isOwner ? `<button class="pl-act" id="eps-btn" aria-label="Episodes"><b>${ico("episodes", 26)}</b><span>Episodes</span></button>` : ""}
          <button class="pl-act" id="share" aria-label="Share"><b>${ico("share", 26)}</b><span>Share</span></button>
        </div>
        <div class="pl-bottom">
          <div class="pl-seek" id="seek" role="slider" aria-label="Seek" tabindex="0" aria-valuemin="0">
            ${video
              ? `<div class="pl-track"><i class="pl-buf"></i><i class="pl-fill"></i><b class="pl-knob"></b></div>`
              : `<div class="timeline" id="timeline">${story.scenes.map((s) => `<button aria-label="Scene ${s.idx + 1}" data-i="${s.idx}"></button>`).join("")}</div>`}
          </div>
          <div class="pl-bar">
            ${video ? "" : `<button class="pl-btn" id="prev" aria-label="Previous scene">${ico("prev", 20)}</button>`}
            <button class="pl-btn" id="toggle" aria-label="Play">${ico("play", 24)}</button>
            ${video ? "" : `<button class="pl-btn" id="next" aria-label="Next scene">${ico("next", 20)}</button>`}
            <span class="pl-time" id="${video ? "time" : "count"}">${video ? "0:00 / 0:00" : `0 / ${story.scenes.length}`}</span>
            <span class="spacer"></span>
            ${next ? `<a class="pl-btn" id="next-ep" href="#/watch/${next.id}" aria-label="Next episode">${ico("next", 20)}</a>` : ""}
            <button class="pl-btn" id="speed" aria-label="Playback speed">${getSpeed()}x</button>
            ${video
              ? `<button class="pl-btn" id="mute" aria-label="Mute">${ico("volume", 22)}</button>`
              : `<button class="pl-btn" id="music" aria-pressed="true" title="Background music">${ico("music", 22)}</button>`}
            ${video && document.pictureInPictureEnabled ? `<button class="pl-btn" id="pip" aria-label="Picture in picture">${ico("pip", 22)}</button>` : ""}
            <button class="pl-btn" id="fs" aria-label="Full screen">${ico("full", 22)}</button>
          </div>
        </div>
        <div class="pl-end" id="pl-end" hidden></div>
        <div class="pl-sheet" id="pl-sheet" hidden>
          <div class="sheet-head"><strong>${esc(story.series_title)}</strong><span>${eps.length} episode${eps.length > 1 ? "s" : ""}</span><button class="pl-icon" id="sheet-close" aria-label="Close">${ico("close", 20)}</button></div>
          ${episodeGrid(eps, story.id, isOwner, locked)}
        </div>
      </div>

      <div class="watch-info">
        <h1>${esc(story.series_title)}</h1>
        ${epLabel ? `<p class="wi-ep">Episode ${story.episode}${story.title && story.title !== story.series_title ? ` · ${esc(story.title.split(" — ").pop())}` : ""}</p>` : ""}
        <p class="wi-meta">${[MOODS[story.mood], eps.length > 1 ? `${eps.length} episodes` : "", story.lang === "hi" ? "हिन्दी" : "English", story.views ? `${fmtCount(story.views)} views` : ""]
          .filter(Boolean).map((t) => `<span>${esc(t)}</span>`).join("")}</p>
        <p class="wi-idea">${esc(story.idea.length > 60 || !story.scenes[0]?.narration ? story.idea : story.scenes[0].narration)}</p>
        ${next ? `<div class="wi-actions"><a class="btn btn-play" href="#/watch/${next.id}">${ico(locked(next) ? "lock" : "play", 20)} Next · Episode ${next.episode}</a></div>` : ""}
        <div class="wi-tools">
          <button class="wi-tool ${story.saved ? "on" : ""}" id="wi-save">${ico(story.saved ? "check" : "plus", 24)}<span>My List</span></button>
          <button class="wi-tool" id="wi-share">${ico("share", 24)}<span>Share</span></button>
          ${video
            ? (me?.has_access || me?.is_admin ? `<a class="wi-tool" href="${video}?download=1" download>${ico("download", 24)}<span>Download</span></a>` : "")
            : `<button class="wi-tool" id="export">${ico("download", 24)}<span>Download</span></button>`}
        </div>
        <p class="export-status" id="export-status"></p>

        ${eps.length > 1 || isOwner ? `<h2>Episodes <small>${eps.length}${free && !(me?.has_access || me?.is_admin) && eps.length > free ? ` · first ${free} free` : ""}</small></h2>${episodeGrid(eps, story.id, isOwner, locked)}` : ""}
        <label class="switch"><span>Play the next episode automatically</span><input type="checkbox" id="autonext" ${autoNextOn() ? "checked" : ""}></label>

        ${isOwner || canDelete ? `<div class="owner-tools">
          <p>${isOwner ? "Team tools" : "Your story"}</p>
          ${video && isOwner ? `<p class="hint small">Video in Google Drive · ${(story.video_size / 1e6).toFixed(1)} MB</p>` : !video && !hasVoiceAudio && isOwner
            ? `<p class="hint small">Without the AI voice the video gets music and subtitles but no narration. Add the free AI voice to fix that.</p>` : ""}
          <div class="actions">
            ${isOwner && state.config.drive_video ? `<button class="btn btn-sm" id="save-drive">${ico("film", 18)} ${video ? "Make the video again" : "Make video (Google Drive)"}</button>` : ""}
            ${isOwner && !hasVoiceAudio ? `<span class="voice-add">
              <button class="btn btn-sm" id="add-voice">${ico("mic", 18)} Add AI voice</button>
              <select id="voice-pick" aria-label="AI voice">
                <option value="ai" ${story.voice !== "ai-male" ? "selected" : ""}>Woman</option>
                <option value="ai-male" ${story.voice === "ai-male" ? "selected" : ""}>Man</option>
              </select></span>` : ""}
            ${canDelete ? `<button class="btn btn-sm btn-ghost" id="delete">${ico("trash", 18)} Delete</button>` : ""}
          </div>
          <div id="export-preview"></div>
          ${isOwner ? nextEpisodeForm(eps[eps.length - 1]) : ""}
        </div>` : `<div id="export-preview"></div>`}
      </div>
    </section>`;

  const pl = document.getElementById("pl");
  const ctl = video ? videoControls(story, pl) : sceneControls(story, pl);
  const shell = playerShell(story, pl, ctl, { next, isOwner, eps });
  view.active = { destroy() { shell.destroy(); ctl.destroy(); } };
  ctl.autostart?.();

  // Info area buttons
  document.getElementById("export")?.addEventListener("click", (e) => exportStory(story, e.currentTarget));
  const saveBtn = document.getElementById("save-drive");
  saveBtn?.addEventListener("click", () => saveToDrive(story, saveBtn, ctl));
  if (extra === "save" && saveBtn && !video) saveToDrive(story, saveBtn, ctl);
  document.getElementById("delete")?.addEventListener("click", () => deleteStory(story));
  document.getElementById("add-voice")?.addEventListener("click", (e) => addVoice(story, e.currentTarget, ctl));
  document.getElementById("autonext").addEventListener("change", (e) => {
    localStorage.setItem("kahanitv-autonext", e.target.checked ? "on" : "off");
  });
  document.getElementById("next-ep-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    f.querySelector("button[type=submit]").disabled = true;
    ctl.pause();
    generate({ continue_of: eps[eps.length - 1].id, idea: f.hint.value.trim(), scenes: Number(f.scenes.value) }, null);
  });
  document.querySelectorAll("[data-new-ep]").forEach((b) => b.addEventListener("click", () => {
    document.getElementById("pl-sheet").hidden = true;
    document.getElementById("next-ep-form")?.scrollIntoView({ behavior: "smooth", block: "center" });
    document.getElementById("hint")?.focus({ preventScroll: true });
  }));
}

function episodeGrid(eps, currentId, isOwner, locked = () => false) {
  return `<div class="ep-grid">
    ${eps.map((e) => {
      const p = e.duration ? Math.min(1, e.position / e.duration) : 0;
      const lock = e.id !== currentId && locked(e);
      return `<a class="ep ${e.id === currentId ? "now" : ""} ${p >= 0.92 ? "seen" : ""} ${lock ? "locked" : ""}" href="#/watch/${e.id}" title="${esc(e.title)}" aria-label="Episode ${e.episode}${lock ? " (Premium)" : ""}">
        <span>${e.episode}</span>${lock ? ico("lock", 12) : ""}${p > 0 && p < 0.92 ? `<i style="width:${Math.round(p * 100)}%"></i>` : ""}</a>`;
    }).join("")}
    ${isOwner ? `<button class="ep ep-new" type="button" data-new-ep aria-label="Make the next episode">${ico("plus", 22)}</button>` : ""}
  </div>`;
}

function nextEpisodeForm(last) {
  const n = last.episode + 1;
  return `
    <form class="next-ep" id="next-ep-form">
      <h2>Aage kya hua? Make episode ${n}</h2>
      <p class="hint">AI continues the story from episode ${last.episode} with the same characters and look, and ends on a cliffhanger.</p>
      <div class="field"><label for="hint">What should happen? (optional)</label>
        <input id="hint" name="hint" maxlength="300" placeholder="e.g. The parrot reveals where the treasure is hidden"></div>
      <div class="field"><label for="ep-scenes">Scenes</label>
        <select id="ep-scenes" name="scenes">${[3, 4, 5, 6, 7, 8].map((k) => `<option ${k === 5 ? "selected" : ""}>${k}</option>`).join("")}</select></div>
      <button class="btn btn-primary" type="submit">${ico("sparkle", 18)} Make episode ${n}</button>
      <div id="progress"></div>
    </form>`;
}

// ---------- The shell: gestures, buttons, end card, episodes sheet (same for video and scenes) ----------

function playerShell(story, pl, ctl, { next, isOwner, eps }) {
  const $ = (sel) => pl.querySelector(sel);
  const flashEl = $("#pl-flash");
  const toastEl = $("#pl-toast");
  const endEl = $("#pl-end");
  const sheet = $("#pl-sheet");
  let flashTimer = 0, toastTimer = 0, idleTimer = 0, countdown = 0;

  const flash = (text) => {
    flashEl.textContent = text;
    flashEl.classList.remove("show");
    void flashEl.offsetWidth;
    flashEl.classList.add("show");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => flashEl.classList.remove("show"), 700);
  };
  const toast = (html, ms = 4000) => {
    toastEl.innerHTML = html;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, ms);
  };
  const flashIcon = (name) => {
    flash("");
    flashEl.innerHTML = ico(name, 30);
  };
  ctl.flash = flash;
  ctl.flashIcon = flashIcon;
  ctl.toast = toast;

  // Controls fade away while playing; any touch brings them back.
  const wake = () => {
    pl.classList.remove("idle");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (ctl.playing()) pl.classList.add("idle"); }, 3000);
  };
  pl.addEventListener("pointermove", wake);
  pl.addEventListener("pointerdown", wake);
  ctl.onState = (playing) => {
    $("#toggle").innerHTML = ico(playing ? "pause" : "play", 24);
    $("#toggle").setAttribute("aria-label", playing ? "Pause" : "Play");
    pl.classList.toggle("playing", playing);
    wake();
  };

  // Gestures on the picture: tap = play/pause, double-tap sides = skip, hold = 2x, swipe sideways = skip.
  const tap = $("#pl-tap");
  let lastTap = 0, tapTimer = 0, holdTimer = 0, holding = false, x0 = 0, y0 = 0, moved = false;
  tap.addEventListener("pointerdown", (e) => {
    x0 = e.clientX; y0 = e.clientY; moved = false;
    holdTimer = setTimeout(() => {
      if (ctl.canHold && ctl.playing()) {
        holding = true;
        ctl.hold(true);
        flash("2x speed");
      }
    }, 450);
  });
  tap.addEventListener("pointermove", (e) => {
    if (Math.abs(e.clientX - x0) > 12 || Math.abs(e.clientY - y0) > 12) {
      moved = true;
      clearTimeout(holdTimer);
    }
  });
  const release = (e) => {
    clearTimeout(holdTimer);
    if (holding) {
      holding = false;
      ctl.hold(false);
      return;
    }
    if (e.type !== "pointerup") return;
    const dx = e.clientX - x0;
    if (moved) {
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(e.clientY - y0)) ctl.skip(dx < 0 ? 1 : -1);
      return;
    }
    const now = Date.now();
    const side = e.clientX - pl.getBoundingClientRect().left < pl.clientWidth / 2 ? -1 : 1;
    if (now - lastTap < 300) {
      clearTimeout(tapTimer);
      lastTap = 0;
      ctl.skip(side);
      return;
    }
    lastTap = now;
    tapTimer = setTimeout(() => ctl.toggle(), 260);
  };
  tap.addEventListener("pointerup", release);
  tap.addEventListener("pointercancel", release);
  tap.addEventListener("contextmenu", (e) => e.preventDefault());

  $("#toggle").addEventListener("click", () => ctl.toggle());
  if (!ctl.canHold) $("#music")?.addEventListener("click", () => wake());
  $("#speed").addEventListener("click", (e) => {
    const s = SPEEDS[(SPEEDS.indexOf(getSpeed()) + 1) % SPEEDS.length];
    localStorage.setItem("kahanitv-speed", String(s));
    ctl.setRate(s);
    e.currentTarget.textContent = `${s}x`;
    flash(`${s}x`);
  });
  const fsBtn = $("#fs");
  fsBtn.addEventListener("click", async () => {
    if (document.fullscreenElement) return document.exitFullscreen();
    await (pl.requestFullscreen?.() || pl.webkitRequestFullscreen?.());
    // Phone-screen stories stay upright; wide ones turn sideways where the browser allows it.
    if (story.format !== "vertical") screen.orientation?.lock?.("landscape").catch(() => {});
  });

  // Like / My List / share / episodes
  $("#like").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const on = !btn.classList.contains("on");
    const out = await setMark(story.id, "like", on).catch(() => null);
    if (!out) return;
    btn.classList.toggle("on", out.liked);
    btn.setAttribute("aria-pressed", String(out.liked));
    btn.querySelector("b").innerHTML = ico(out.liked ? "heartOn" : "heart", 28);
    btn.querySelector("span").textContent = fmtCount(out.likes);
    if (out.liked) flashIcon("heartOn");
  });
  $("#save").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const out = await setMark(story.id, "save", !btn.classList.contains("on")).catch(() => null);
    if (!out) return;
    btn.classList.toggle("on", out.saved);
    btn.setAttribute("aria-pressed", String(out.saved));
    btn.querySelector("b").innerHTML = ico(out.saved ? "check" : "plus", 28);
    const wi = document.getElementById("wi-save");
    if (wi) { wi.classList.toggle("on", out.saved); wi.querySelector("svg").outerHTML = ico(out.saved ? "check" : "plus", 24); }
    toast(out.saved ? "Added to My List" : "Removed from My List", 2000);
  });
  $("#share").addEventListener("click", () => shareLink(story.series_title, `${location.origin}/#/watch/${story.id}`, document.getElementById("export-status")));
  document.getElementById("wi-share")?.addEventListener("click", () => $("#share").click());
  document.getElementById("wi-save")?.addEventListener("click", () => {
    if (!state.me) { location.hash = "#/login"; return; }
    $("#save").click();
  });
  // Back: to where the viewer came from inside the app, else Home.
  $("#pl-back").addEventListener("click", (e) => {
    if (state.navs > 1) { e.preventDefault(); history.back(); }
  });
  $("#eps-btn")?.addEventListener("click", () => {
    ctl.pause();
    sheet.hidden = false;
  });
  $("#sheet-close").addEventListener("click", () => { sheet.hidden = true; });

  // End of the episode: the next one starts by itself, like short-drama apps.
  ctl.onEnd = () => {
    pl.classList.remove("idle");
    endEl.hidden = false;
    if (next) {
      endEl.innerHTML = `
        <p class="end-kicker">Up next</p>
        <a class="end-next" href="#/watch/${next.id}">
          <span class="end-thumb" style="background-image:url('${next.cover_key ? mediaUrl(next.cover_key) : ""}')"></span>
          <span><strong>EP ${next.episode}</strong><br>${esc(next.title)}</span>
        </a>
        <div class="end-actions">
          <a class="btn btn-play" href="#/watch/${next.id}" id="end-go">${ico("play", 18)} Play${autoNextOn() ? ` in <b id="end-n">${NEXT_IN}</b>` : ""}</a>
          <button class="btn btn-glass" id="end-stay">${autoNextOn() ? "Cancel" : "Watch again"}</button>
        </div>`;
      if (autoNextOn()) {
        let n = NEXT_IN;
        countdown = setInterval(() => {
          n -= 1;
          const el = endEl.querySelector("#end-n");
          if (el) el.textContent = String(n);
          if (n <= 0) {
            clearInterval(countdown);
            location.hash = `#/watch/${next.id}`;
          }
        }, 1000);
      }
      endEl.querySelector("#end-stay").addEventListener("click", (e) => {
        if (countdown) {
          clearInterval(countdown);
          countdown = 0;
          e.currentTarget.textContent = "Watch again";
          endEl.querySelector("#end-go").innerHTML = `${ico("play", 18)} Play next`;
          return;
        }
        endEl.hidden = true;
        ctl.restart();
      });
    } else {
      endEl.innerHTML = `
        <p class="end-kicker">${eps.length > 1 ? `You've watched all ${eps.length} episodes` : "The End"}</p>
        <h2>${esc(story.series_title)}</h2>
        <div class="end-actions">
          ${isOwner ? `<button class="btn btn-primary" data-new-ep>${ico("sparkle", 18)} Make episode ${eps[eps.length - 1].episode + 1}</button>` : ""}
          <button class="btn btn-glass" id="end-again">${ico("replay", 18)} Watch again</button>
          <a class="btn btn-play" href="#/">More stories</a>
        </div>`;
      endEl.querySelector("#end-again").addEventListener("click", () => { endEl.hidden = true; ctl.restart(); });
      endEl.querySelector("[data-new-ep]")?.addEventListener("click", () => {
        document.getElementById("next-ep-form")?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    }
  };
  ctl.onRestart = () => {
    clearInterval(countdown);
    countdown = 0;
    endEl.hidden = true;
  };

  // Keyboard: space/k play, j/l or arrows skip, f full screen, m mute, n next episode, < > speed.
  const onKey = (e) => {
    if (e.target.closest("input, textarea, select") || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    if (k === " " || k === "k") { e.preventDefault(); ctl.toggle(); }
    else if (k === "j" || k === "ArrowLeft") { e.preventDefault(); ctl.skip(-1); }
    else if (k === "l" || k === "ArrowRight") { e.preventDefault(); ctl.skip(1); }
    else if (k === "f") fsBtn.click();
    else if (k === "m") ($("#mute") || $("#music"))?.click();
    else if (k === "n" && next) location.hash = `#/watch/${next.id}`;
    else if (k === ">" || k === "<") {
      const i = SPEEDS.indexOf(getSpeed()) + (k === ">" ? 1 : -1);
      const s = SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, i))];
      localStorage.setItem("kahanitv-speed", String(s));
      ctl.setRate(s);
      $("#speed").textContent = `${s}x`;
      flash(`${s}x`);
    }
  };
  document.addEventListener("keydown", onKey);

  // Lock-screen / headphone controls.
  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: story.episode > 1 || eps.length > 1 ? `EP ${story.episode} · ${story.title}` : story.title,
        artist: "KahaniTV",
        album: story.series_title,
        artwork: story.cover_key ? [{ src: mediaUrl(story.cover_key), sizes: "1024x1024" }] : [],
      });
      navigator.mediaSession.setActionHandler("play", () => ctl.play());
      navigator.mediaSession.setActionHandler("pause", () => ctl.pause());
      navigator.mediaSession.setActionHandler("seekbackward", () => ctl.skip(-1));
      navigator.mediaSession.setActionHandler("seekforward", () => ctl.skip(1));
      navigator.mediaSession.setActionHandler("nexttrack", next ? () => { location.hash = `#/watch/${next.id}`; } : null);
    } catch { /* older browsers */ }
  }

  wake();
  return {
    destroy() {
      clearInterval(countdown);
      clearTimeout(idleTimer);
      document.removeEventListener("keydown", onKey);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      if ("mediaSession" in navigator) {
        for (const a of ["play", "pause", "seekbackward", "seekforward", "nexttrack"]) {
          try { navigator.mediaSession.setActionHandler(a, null); } catch { /* ignore */ }
        }
      }
    },
  };
}

// ---------- Video stories (recorded file in Google Drive) ----------

function videoControls(story, pl) {
  const v = pl.querySelector("#video");
  const seek = pl.querySelector("#seek");
  const fill = pl.querySelector(".pl-fill");
  const buf = pl.querySelector(".pl-buf");
  const knob = pl.querySelector(".pl-knob");
  const timeEl = pl.querySelector("#time");
  const saver = new ProgressSaver(story.id);
  let rate = getSpeed();
  v.playbackRate = rate;

  const ctl = {
    canHold: true,
    playing: () => !v.paused && !v.ended,
    play: () => v.play().catch(() => ctl.onState?.(false)),
    pause: () => v.pause(),
    toggle() {
      if (v.paused || v.ended) {
        ctl.onRestart?.();
        ctl.play();
        ctl.flashIcon?.("play");
      } else {
        v.pause();
        ctl.flashIcon?.("pause");
      }
    },
    skip(dir) {
      if (!v.duration) return;
      v.currentTime = Math.max(0, Math.min(v.duration - 0.1, v.currentTime + dir * SKIP));
      ctl.flash?.(dir < 0 ? `− ${SKIP}s` : `+ ${SKIP}s`);
    },
    hold(on) { v.playbackRate = on ? 2 : rate; },
    setRate(r) { rate = r; v.playbackRate = r; },
    restart() {
      ctl.onRestart?.();
      v.currentTime = 0;
      ctl.play();
    },
    destroy() {
      saver.update(v.currentTime, v.duration, true);
      saver.stop();
      v.pause();
      v.removeAttribute("src");
      v.load();
    },
  };

  const paint = () => {
    const d = v.duration || 0;
    const p = d ? v.currentTime / d : 0;
    fill.style.width = `${p * 100}%`;
    knob.style.left = `${p * 100}%`;
    timeEl.textContent = `${fmtTime(v.currentTime)} / ${fmtTime(d)}`;
    seek.setAttribute("aria-valuemax", String(Math.round(d)));
    seek.setAttribute("aria-valuenow", String(Math.round(v.currentTime)));
    if (v.buffered.length) buf.style.width = `${(v.buffered.end(v.buffered.length - 1) / (d || 1)) * 100}%`;
  };
  v.addEventListener("timeupdate", () => {
    paint();
    saver.update(v.currentTime, v.duration);
  });
  v.addEventListener("progress", paint);
  v.addEventListener("play", () => ctl.onState?.(true));
  v.addEventListener("pause", () => {
    ctl.onState?.(false);
    saver.update(v.currentTime, v.duration, true);
  });
  v.addEventListener("ended", () => {
    saver.update(v.duration, v.duration, true);
    ctl.onEnd?.();
  });
  v.addEventListener("ratechange", () => { if (v.playbackRate !== 2) rate = v.playbackRate; });
  v.addEventListener("loadedmetadata", () => {
    paint();
    // Pick up where this viewer left off.
    const p = story.progress;
    if (p && p.position > 5 && p.position < v.duration - 8) {
      v.currentTime = p.position;
      ctl.toast?.(`Resumed at ${fmtTime(p.position)} · <button class="link-btn" id="from-start">Start over</button>`, 6000);
      pl.querySelector("#from-start")?.addEventListener("click", () => { v.currentTime = 0; pl.querySelector("#pl-toast").hidden = true; });
    }
    ctl.play();
  });

  // Seek bar: drag or tap anywhere on it; arrow keys when focused.
  let dragging = false;
  const seekTo = (clientX) => {
    const r = seek.getBoundingClientRect();
    const p = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    if (v.duration) v.currentTime = p * v.duration;
    paint();
  };
  seek.addEventListener("pointerdown", (e) => {
    dragging = true;
    seek.setPointerCapture(e.pointerId);
    seek.classList.add("drag");
    seekTo(e.clientX);
  });
  seek.addEventListener("pointermove", (e) => { if (dragging) seekTo(e.clientX); });
  const end = () => { dragging = false; seek.classList.remove("drag"); };
  seek.addEventListener("pointerup", end);
  seek.addEventListener("pointercancel", end);
  seek.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      ctl.skip(e.key === "ArrowLeft" ? -0.5 : 0.5);
    }
  });

  const mute = pl.querySelector("#mute");
  mute.addEventListener("click", () => {
    v.muted = !v.muted;
    mute.innerHTML = ico(v.muted ? "mute" : "volume", 22);
  });
  pl.querySelector("#pip")?.addEventListener("click", async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch { /* not allowed here */ }
  });
  return ctl;
}

// ---------- Scene stories (pictures + narration, played live) ----------

function sceneControls(story, pl) {
  const saver = new ProgressSaver(story.id);
  const total = story.scenes.length;
  const ctl = {
    canHold: false,
    playing: () => player.index >= 0 && !player.paused && pl.querySelector("#overlay").hidden,
    play() { if (!ctl.playing()) ctl.toggle(); },
    pause() { if (ctl.playing()) player.toggle(); ctl.onState?.(false); },
    toggle() {
      ctl.onRestart?.();
      const starting = player.index < 0 || !pl.querySelector("#overlay").hidden;
      player.toggle();
      ctl.onState?.(starting || !player.paused);
      if (!starting) ctl.flashIcon?.(player.paused ? "pause" : "play");
    },
    skip(dir) {
      if (player.index < 0) return;
      const i = Math.max(0, Math.min(total - 1, player.index + dir));
      if (i === player.index) return;
      player.playFrom(i);
      ctl.onState?.(true);
      ctl.flashIcon?.(dir < 0 ? "prev" : "next");
    },
    hold() {},
    setRate(r) { player.setRate(r); },
    restart() {
      ctl.onRestart?.();
      player.playFrom(0);
      ctl.onState?.(true);
    },
    destroy() {
      saver.stop();
      player.destroy();
    },
  };
  const player = new Player(story, pl, {
    rate: getSpeed(),
    onScene: (i) => saver.update(i, total, true),
    onEnd: () => {
      saver.update(total, total, true);
      ctl.onState?.(false);
      ctl.onEnd?.();
    },
  });
  pl.querySelector("#start").addEventListener("click", () => ctl.onState?.(true));
  pl.querySelector("#prev").addEventListener("click", () => ctl.onState?.(true));
  pl.querySelector("#next").addEventListener("click", () => ctl.onState?.(true));
  pl.querySelector("#timeline").addEventListener("click", () => ctl.onState?.(true));

  // Pick up where this viewer left off.
  const p = story.progress;
  if (p && p.position >= 1 && p.position < total) {
    const k = Math.floor(p.position);
    const resume = document.createElement("button");
    resume.className = "btn btn-glass";
    resume.textContent = `Resume from scene ${k + 1}`;
    resume.addEventListener("click", () => { player.playFrom(k); ctl.onState?.(true); });
    pl.querySelector(".ov-actions").appendChild(resume);
  }
  // Starts by itself when the viewer has already used the page (browsers allow sound then), e.g. after the
  // previous episode; a fresh page load shows the big play button instead.
  ctl.autostart = () => {
    if (navigator.userActivation?.hasBeenActive) ctl.restart();
  };
  return ctl;
}

// ---------- Owner actions ----------

/** Records the story as a video in this tab and saves it in Google Drive; then everyone watches that file. */
async function saveToDrive(story, button, ctl) {
  const status = document.getElementById("export-status");
  const exportBtn = document.getElementById("export");
  button.disabled = true;
  if (exportBtn) exportBtn.disabled = true;
  ctl.pause(); // so the live player and the recording don't play over each other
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

/** Gives an older story (or one made with the device voice) the free AI narrator, then remakes its video. */
async function addVoice(story, button, ctl) {
  const status = document.getElementById("export-status");
  const pick = document.getElementById("voice-pick");
  button.disabled = true;
  pick.disabled = true;
  ctl.pause();
  try {
    await narrateStory(story, { voice: pick.value, onStatus: (msg) => { status.textContent = msg; } });
    status.textContent = story.scenes.every((s) => s.audio_key) ? "AI voice added." : "AI voice added to some scenes; the device voice reads the rest.";
    const saveBtn = document.getElementById("save-drive");
    if (saveBtn) return saveToDrive(story, saveBtn, ctl); // the saved video gets the narration too
    watchView(story.id);
  } catch (err) {
    status.textContent = `Could not add the AI voice: ${err.message}`;
    button.disabled = false;
    pick.disabled = false;
  }
}

async function deleteStory(story) {
  const label = story.episode > 1 ? `episode ${story.episode} of “${story.series_title}”` : `“${story.title}”`;
  if (!confirm(`Delete ${label}? Its images and audio are removed for good.`)) return;
  try {
    await api(`/api/stories/${story.id}`, { method: "DELETE" });
    location.hash = "#/";
  } catch (err) {
    if (!err.redirected) alert(err.message);
  }
}
