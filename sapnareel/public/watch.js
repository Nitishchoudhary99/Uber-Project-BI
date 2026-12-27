// Watch page (#/watch/:id): a phone-first player like short-drama apps, with more control.
//   - phones: the series is a swipe-up feed, one episode per screen; the next one comes by itself
//   - tap: play / pause · double-tap left / right: back / forward 10 s (or a scene) · hold: 2x speed
//   - speed 0.75x-2x · seek bar you can drag · picture-in-picture · full screen · lock-screen controls
//   - picks up where you left off · Download keeps an episode inside the app for offline watching
//   - episodes sheet, like, My List, share; the owner makes the next episode ("Aage kya hua?") right here
import { LOADING, state, api, app, esc, mediaUrl, videoUrl, thumbUrl, view, waitSign } from "/lib.js";
import { startStream, warmStream, whenAhead, QUALITIES, getQuality, setQuality, qualityName } from "/stream.js";
import { Player, exportStory, saveVideoToDrive } from "/player.js";
import { generate } from "/make.js";
import { narrateStory } from "/voice.js";
import { fmtTime, fmtCount, setMark, shareLink, seriesName, savedList, withPhoneProgress, about, ProgressSaver, GENRES as MOODS } from "/series.js";
import { ico, LOGO_MARK } from "/icons.js";
import { download, isDownloaded, downloading, supported as offlineOk } from "/offline.js";

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const SKIP = 10; // seconds for double-tap / j / l
const NEXT_IN = 5; // seconds before the next episode starts

const getSpeed = () => {
  const s = Number(localStorage.getItem("kahanitv-speed"));
  return SPEEDS.includes(s) ? s : 1;
};
const autoNextOn = () => localStorage.getItem("kahanitv-autonext") !== "off";
const isPhone = () => matchMedia("(max-width: 700px)").matches;
const epName = (title, series) => { const n = String(title || "").split(" — ").pop(); return n === series ? "" : n; };

export async function watchView(id, extra) {
  let story = extra ? null : fromList(id);
  if (!story) {
    waiting(id);
    try {
      story = await api(`/api/stories/${id}`); // free episodes open for all; the server sends others to login / plans
    } catch (err) {
      if (!err.redirected && location.hash.split("/")[2] === id) {
        document.body.classList.remove("feed-mode");
        const gone = err.status === 404;
        app().innerHTML = `<div class="empty"><h1>${gone ? "Story not found" : "Can't open this story"}</h1><p>${esc(gone ? err.message : "Check the internet and try again.")}</p>
          ${gone ? "" : `<button class="btn btn-play" id="again">${ico("replay", 18)} Try again</button>`} <a class="btn" href="#/">Back home</a></div>`;
        document.getElementById("again")?.addEventListener("click", () => watchView(id, extra));
      }
      return;
    }
    if (location.hash.split("/")[2] !== id) return; // the viewer already went elsewhere
  }
  const c = context(story);
  if (isPhone()) return feedView(story, c, extra);

  app().innerHTML = `
    <section class="watch ${c.vertical ? "is-vertical" : "is-wide"}">
      ${playerHtml(story, c)}
      <div class="watch-info">${infoHtml(story, c)}</div>
    </section>`;
  const ep = mountEpisode(story, c, document.getElementById("pl"), extra);
  view.active = { destroy: ep.destroy };
}

/**
 * An episode put together from the story list this visit already fetched: the video starts with the tap, with no
 * question to the server first. Null when the list does not have all that is needed (stories without a video, the
 * team's tools, locked episodes): those ask the server.
 */
function fromList(id) {
  const ep = state.list?.find((s) => s.id === id);
  if (!ep?.video_key || state.me?.is_admin) return null;
  if (!state.me?.has_access && (ep.episode || 1) > (state.config.free_episodes || 2)) return null;
  const eps = state.list.filter((s) => s.series_id === ep.series_id).sort((a, b) => a.episode - b.episode).map((s) => ({ ...s, status: "ready" }));
  return {
    ...ep, idea: about(eps[0]), scenes: [], episodes: eps, series_title: eps[0].title,
    progress: ep.duration ? { position: ep.position, duration: ep.duration, watched_at: ep.watched_at } : null,
  };
}

/** While the server answers, phones already show the episode's picture and name (from the last list), not a blank page. */
function waiting(id) {
  const ep = isPhone() && savedList()?.find((s) => s.id === id);
  if (!ep) {
    app().innerHTML = LOADING;
    return;
  }
  document.body.classList.add("feed-mode");
  view.active = { destroy: () => document.body.classList.remove("feed-mode") };
  app().innerHTML = `
    <section class="ep-feed"><article class="ep-slide ${ep.format === "vertical" ? "" : "wide"}">
      <div class="ep-cover" style="background-image:url('${ep.cover_key ? thumbUrl(ep.cover_key) : ""}')"></div>
      ${LOGO_MARK}
      <a class="pl-icon ep-back" href="#/" aria-label="Back">${ico("back", 22)}</a>
      <div class="ep-cap"><strong>${esc(seriesName(ep.title))}</strong><span>Episode ${ep.episode}</span></div>
      <div class="ep-wait" role="status" aria-label="Loading"></div>
    </article></section>`;
}

/** What every part of the page needs to know about this episode and its viewer. */
function context(story) {
  const me = state.me;
  const isOwner = !!me?.is_admin; // only the KahaniTV team makes and edits stories
  const eps = withPhoneProgress(story.episodes.filter((e) => e.status === "ready" || e.id === story.id));
  story.series_title = eps.length > 1 ? seriesName(story.series_title) : story.series_title;
  // Where this viewer left off: what the server knows, or this phone if that is newer.
  const [here] = withPhoneProgress([{ id: story.id, ...story.progress }]);
  story.progress = here.duration ? here : null;
  const at = eps.findIndex((e) => e.id === story.id);
  const free = state.config.free_episodes || 2;
  const pass = !!(me?.has_access || me?.is_admin);
  return {
    me, isOwner, pass, free, eps, at,
    canDelete: isOwner || (!!me && story.user_id === me.id),
    next: eps[at + 1] || null,
    // Episodes past the free ones need a pass, unless they were downloaded earlier.
    locked: (e) => !pass && (e.episode || 1) > free && !isDownloaded(e.id),
    vertical: story.format === "vertical",
    video: story.video_key ? videoUrl(story) : null,
    hasVoiceAudio: story.scenes.every((s) => s.audio_key),
    epLabel: eps.length > 1 || story.episode > 1 ? `EP ${story.episode}` : "",
    cover: story.cover_key ? mediaUrl(story.cover_key) : "",
  };
}

function playerHtml(story, c, { feed = false } = {}) {
  const { eps, next, video, cover, epLabel, isOwner } = c;
  const media = video
    ? `<video id="video" playsinline preload="auto" ${cover ? `poster="${cover}"` : ""}></video>`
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
  return `
      <div class="pl ${video ? "pl-video" : "pl-scenes"}" id="pl" tabindex="-1">
        ${cover ? `<div class="pl-bg" style="background-image:url('${cover}')"></div>` : ""}
        ${media}
        ${video ? `<div class="pl-mid" aria-hidden="true">${ico("play", 40)}</div><div class="pl-wait" role="status" aria-label="Loading"></div>` : ""}
        <div class="pl-tap" id="pl-tap" aria-hidden="true"></div>
        ${LOGO_MARK}
        <div class="pl-flash" id="pl-flash" aria-live="polite"></div>
        <div class="pl-toast" id="pl-toast" hidden></div>
        <div class="pl-sound" aria-hidden="true">${ico("mute", 18)} Tap for sound</div>
        <div class="pl-top">
          <a class="pl-icon" href="#/" id="pl-back" aria-label="Back">${ico("back", 22)}</a>
          <div class="pl-title"><strong>${esc(story.series_title)}</strong>${epLabel ? `<span>Episode ${story.episode}${eps.length > 1 ? ` of ${Math.max(eps.length, ...eps.map(x => +x.episode || 0))}` : ""}</span>` : ""}</div>
        </div>
        <div class="pl-side">
          <button class="pl-act ${story.liked ? "on" : ""}" id="like" aria-pressed="${story.liked}" aria-label="Like"><b>${ico(story.liked ? "heartOn" : "heart", 28)}</b><span>${fmtCount(story.likes)}</span></button>
          <button class="pl-act ${story.saved ? "on" : ""}" id="save" aria-pressed="${story.saved}" aria-label="My List"><b>${ico(story.saved ? "check" : "plus", 28)}</b><span>My List</span></button>
          ${eps.length > 1 || isOwner ? `<button class="pl-act" id="eps-btn" aria-label="Episodes"><b>${ico("episodes", 26)}</b><span>Episodes</span></button>` : ""}
          <button class="pl-act" id="share" aria-label="Share"><b>${ico("share", 26)}</b><span>Share</span></button>
          ${video && offlineOk() ? `<button class="pl-act ${isDownloaded(story.id) ? "on" : ""}" id="dl-side" aria-label="Download"><b>${ico(isDownloaded(story.id) ? "check" : "download", 26)}</b><span>${isDownloaded(story.id) ? "Saved" : "Download"}</span></button>` : ""}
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
          ${episodeGrid(eps, story.id, isOwner, c.locked)}
          ${feed ? `<div class="sheet-more">
            <p class="wi-ep">Episode ${story.episode}${epName(story.title, story.series_title) ? ` · ${esc(epName(story.title, story.series_title))}` : ""}</p>
            <p class="wi-idea">${esc(synopsis(story))}</p>
            ${toolsHtml(story, c)}
            ${autoNextHtml()}${qualityHtml(story)}
            ${ownerHtml(story, c)}
          </div>` : ""}
        </div>
      </div>`;
}

// A downloaded episode plays from its own address, so the browser never mixes it with streamed parts.
const offlineSrc = (story, video) => (isDownloaded(story.id) ? `${video}${video.includes("?") ? "&" : "?"}offline=1` : video);

const synopsis = (story) => (story.idea.length > 60 || !story.scenes[0]?.narration ? story.idea : story.scenes[0].narration);
const autoNextHtml = () => `<label class="switch"><span>Play the next episode automatically</span><input type="checkbox" id="autonext" ${autoNextOn() ? "checked" : ""}></label>`;
/** Auto follows the internet's speed; a fixed quality is for viewers who want to save data or always want Full HD. */
const qualityHtml = (story) => (story.video_key && "MediaSource" in window ? `<label class="switch"><span>Video quality</span><select id="quality">${QUALITIES.map((q) =>
  `<option value="${q}" ${q === getQuality() ? "selected" : ""}>${q === "auto" ? "Auto (best for your internet)" : q === 1080 ? "1080p Full HD" : q === 480 ? "480p (saves data)" : qualityName(q)}</option>`).join("")}</select></label>` : "");

/** My List, share and Download (kept inside the app for offline watching). */
function toolsHtml(story, c) {
  const saved = isDownloaded(story.id);
  return `<div class="wi-tools">
    <button class="wi-tool ${story.saved ? "on" : ""}" id="wi-save">${ico(story.saved ? "check" : "plus", 24)}<span>My List</span></button>
    <button class="wi-tool" id="wi-share">${ico("share", 24)}<span>Share</span></button>
    ${c.video && offlineOk() ? `<button class="wi-tool ${saved ? "on" : ""}" id="dl-btn">${ico(saved ? "check" : "download", 24)}<span>${saved ? "Downloaded" : "Download"}</span></button>` : ""}
  </div>
  <p class="export-status" id="export-status"></p>`;
}

function ownerHtml(story, c) {
  const { isOwner, canDelete, video, hasVoiceAudio, eps } = c;
  if (!isOwner && !canDelete) return `<div id="export-preview"></div>`;
  return `<div class="owner-tools">
    <p>${isOwner ? "Team tools" : "Your story"}</p>
    ${video && isOwner ? `<p class="hint small">Video in Google Drive · ${(story.video_size / 1e6).toFixed(1)} MB</p>` : !video && !hasVoiceAudio && isOwner
      ? `<p class="hint small">Without the AI voice the video gets music and subtitles but no narration. Add the free AI voice to fix that.</p>` : ""}
    <div class="actions">
      ${isOwner && video ? `<a class="btn btn-sm" href="${video}?download=1" download>${ico("download", 18)} Video file</a>` : ""}
      ${isOwner && !video ? `<button class="btn btn-sm" id="export">${ico("download", 18)} Download as video</button>` : ""}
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
  </div>`;
}

/** Wide screens: details and episodes beside / under the player. */
function infoHtml(story, c) {
  const { eps, next, free, pass, locked } = c;
  return `
        <h1>${esc(story.series_title)}</h1>
        ${c.epLabel ? `<p class="wi-ep">Episode ${story.episode}${epName(story.title, story.series_title) ? ` · ${esc(epName(story.title, story.series_title))}` : ""}</p>` : ""}
        <p class="wi-meta">${[MOODS[story.mood], eps.length > 1 ? `${eps.length} episodes` : "", story.lang === "hi" ? "हिन्दी" : "English", (eps.length > 1 ? eps.reduce((n, e) => n + (e.views || 0), 0) : story.views) ? `${fmtCount(eps.length > 1 ? eps.reduce((n, e) => n + (e.views || 0), 0) : story.views)} views` : ""] /* the series total, as on home and reels */
          .filter(Boolean).map((t) => `<span>${esc(t)}</span>`).join("")}</p>
        <p class="wi-idea">${esc(synopsis(story))}</p>
        ${next ? `<div class="wi-actions"><a class="btn btn-play" href="#/watch/${next.id}">${ico(locked(next) ? "lock" : "play", 20)} Next · Episode ${next.episode}</a></div>` : ""}
        ${toolsHtml(story, c)}
        ${eps.length > 1 || c.isOwner ? `<h2>Episodes <small>${eps.length}${!pass && eps.length > free ? ` · first ${free} free` : ""}</small></h2>${episodeGrid(eps, story.id, c.isOwner, locked)}` : ""}
        ${autoNextHtml()}${qualityHtml(story)}
        ${ownerHtml(story, c)}`;
}

/** Starts one episode in its player and wires up its buttons. Returns { destroy }. */
function mountEpisode(story, c, pl, extra, opts = {}) {
  const ctl = c.video ? videoControls(story, pl) : sceneControls(story, pl);
  const shell = playerShell(story, pl, ctl, { next: c.next, isOwner: c.isOwner, eps: c.eps, goNext: opts.goNext, onPick: opts.onPick });
  ctl.autostart?.();

  const $ = (id) => document.getElementById(id);
  $("export")?.addEventListener("click", (e) => exportStory(story, e.currentTarget));
  const saveBtn = $("save-drive");
  saveBtn?.addEventListener("click", () => saveToDrive(story, saveBtn, ctl));
  if (extra === "save" && saveBtn && !c.video) saveToDrive(story, saveBtn, ctl);
  $("delete")?.addEventListener("click", () => deleteStory(story));
  $("add-voice")?.addEventListener("click", (e) => addVoice(story, e.currentTarget, ctl));
  $("quality")?.addEventListener("change", (e) => {
    const q = Number(e.target.value) || "auto";
    setQuality(q);
    ctl.quality?.(q);
    ctl.toast?.(`Video quality: ${qualityName(q)}`, 2500);
  });
  $("autonext")?.addEventListener("change", (e) => {
    localStorage.setItem("kahanitv-autonext", e.target.checked ? "on" : "off");
  });
  $("next-ep-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    f.querySelector("button[type=submit]").disabled = true;
    ctl.pause();
    generate({ continue_of: c.eps[c.eps.length - 1].id, idea: f.hint.value.trim(), scenes: Number(f.scenes.value) }, null);
  });
  document.querySelectorAll("[data-new-ep]").forEach((b) => b.addEventListener("click", () => {
    if (!isPhone()) $("pl-sheet").hidden = true;
    $("next-ep-form")?.scrollIntoView({ behavior: "smooth", block: "center" });
    $("hint")?.focus({ preventScroll: true });
  }));

  // Download: the episode is kept inside the app (Downloads tab) and plays without internet.
  // Two buttons start it: the one on the player's side rail (always in sight) and the one under the player.
  const dl = $("dl-btn") || $("dl-side");
  const side = $("dl-side");
  if (dl) {
    const label = dl.querySelector("span");
    const progress = (p) => {
      label.textContent = p >= 1 ? "Downloaded" : `${Math.round(p * 100)}%`;
      if (side && side !== dl) side.querySelector("span").textContent = p >= 1 ? "Saved" : `${Math.round(p * 100)}%`;
      if (p >= 1) {
        for (const b of [dl, side]) {
          if (!b) continue;
          b.classList.add("on");
          b.querySelector("svg").outerHTML = ico("check", b === side ? 26 : 24);
        }
      }
    };
    const start = async () => {
      dl.disabled = true;
      try {
        await download(story, progress);
        // Carry on from the same second, now from the copy on the phone.
        const v = pl.querySelector("#video");
        if (v && document.contains(v) && !v.src.includes("offline=1")) ctl.load?.(v.currentTime);
        ctl.toast?.(`Saved in <a href="#/downloads">Downloads</a> · plays without internet`, 4000);
      } catch (err) {
        if (err.name !== "AbortError") { label.textContent = "Download"; alert(err.message); }
      } finally {
        dl.disabled = false;
      }
    };
    if (downloading(story.id)) start();
    const tap = () => (isDownloaded(story.id) ? (location.hash = "#/downloads") : dl.disabled ? null : start());
    dl.addEventListener("click", tap);
    if (side && side !== dl) side.addEventListener("click", tap);
  }
  return { ctl, destroy() { shell.destroy(); ctl.destroy(); } };
}

// ---------- Phones: the series as a swipe-up feed, one episode per screen ----------

function feedView(first, c0, extra) {
  // Without a pass, the feed ends at the first locked episode (one Premium card, not twenty).
  const firstLocked = c0.eps.find((e) => c0.locked(e));
  const eps = c0.eps.filter((e) => !c0.locked(e) || e === firstLocked);
  const known = new Map([[first.id, Promise.resolve(first)]]);
  const getEp = (id) => {
    if (!known.has(id)) {
      const ready = fromList(id);
      known.set(id, ready ? Promise.resolve(ready) : fetch(`/api/stories/${id}`, { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : null)).catch(() => null));
    }
    return known.get(id);
  };
  document.body.classList.add("feed-mode");
  app().innerHTML = `
    <section class="ep-feed" id="ep-feed" aria-label="${esc(first.series_title)}. Swipe up for the next episode.">
      ${eps.map((e) => `
        <article class="ep-slide ${c0.vertical ? "" : "wide"}" data-id="${e.id}">
          <div class="ep-cover" data-bg="${e.cover_key ? thumbUrl(e.cover_key) : ""}"></div>
          ${LOGO_MARK}
          <a class="pl-icon ep-back" href="#/" aria-label="Back">${ico("back", 22)}</a>
          <div class="ep-cap"><strong>${esc(first.series_title)}</strong><span>Episode ${e.episode}${epName(e.title, first.series_title) ? ` · ${esc(epName(e.title, first.series_title))}` : ""}</span></div>
          ${c0.locked(e) ? lockCard(e, c0) : `<div class="ep-wait" aria-hidden="true"></div>`}
        </article>`).join("")}
    </section>`;

  const feed = document.getElementById("ep-feed");
  const slides = [...feed.querySelectorAll(".ep-slide")];
  const start = Math.max(0, eps.findIndex((e) => e.id === first.id));
  const goTo = (slide, smooth = true) => slide?.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  const pick = (id) => {
    const k = eps.findIndex((e) => e.id === id);
    goTo(slides[k >= 0 ? k : eps.indexOf(firstLocked)], false);
  };
  let cur = null, mounted = null, token = 0;

  const cover = (s) => {
    const el = s?.querySelector(".ep-cover[data-bg]");
    if (!el) return;
    if (el.dataset.bg) el.style.backgroundImage = `url('${el.dataset.bg}')`;
    el.removeAttribute("data-bg");
  };
  const unmount = () => {
    if (!mounted) return;
    mounted.ep.destroy();
    mounted.pl.remove();
    mounted.slide.classList.remove("live");
    mounted = null;
  };
  const activate = async (slide) => {
    if (cur === slide) return;
    cur = slide;
    const my = ++token;
    unmount();
    const i = slides.indexOf(slide);
    [i - 1, i, i + 1].forEach((k) => cover(slides[k]));
    const e = eps[i];
    history.replaceState(null, "", `#/watch/${e.id}`);
    if (c0.locked(e)) return;
    const story = await getEp(e.id);
    if (my !== token) return; // already swiped on
    if (!story) {
      if (!slide.querySelector(".ep-lock")) slide.insertAdjacentHTML("beforeend", lockCard(e, c0));
      return;
    }
    const c = context(story);
    slide.insertAdjacentHTML("beforeend", playerHtml(story, c, { feed: true }));
    const pl = slide.querySelector(".pl");
    slide.classList.add("live");
    const nextSlide = slides[i + 1];
    mounted = { slide, pl, ep: mountEpisode(story, c, pl, i === start ? extra : "", { goNext: nextSlide ? () => goTo(nextSlide) : null, onPick: pick }) };
    // The next episode gets ready once this one has enough ahead, so the swipe is instant and nothing stops.
    const n = eps[i + 1];
    if (n && !c0.locked(n)) getEp(n.id).then((next) => (pl.querySelector("video") ? whenAhead(pl.querySelector("video"), 20, () => loadStart(next)) : loadStart(next)));
  };
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting && en.intersectionRatio >= 0.6) activate(en.target);
  }, { root: feed, threshold: [0.6] });
  slides.forEach((s) => io.observe(s));
  const onKey = (e) => {
    if (e.target.closest("input, textarea, select")) return;
    const i = slides.indexOf(cur);
    if (e.key === "ArrowDown") { e.preventDefault(); goTo(slides[i + 1]); }
    if (e.key === "ArrowUp") { e.preventDefault(); goTo(slides[i - 1]); }
  };
  document.addEventListener("keydown", onKey);
  goTo(slides[start], false);
  activate(slides[start]);
  view.active = {
    destroy() {
      io.disconnect();
      token++;
      unmount();
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("feed-mode");
    },
  };
}

/** The Premium card shown in place of a locked episode. */
function lockCard(e, c) {
  const off = state.config.payments === "off";
  return `<div class="ep-lock">
    <span class="mark">${ico("lock", 26)}</span>
    <h2>Episode ${e.episode} is Premium</h2>
    <p>${off ? `Premium is coming soon. The first ${c.free} episodes of every series are free.` : "Unlock every episode with KahaniTV Premium."}</p>
    ${off ? `<a class="btn btn-glass" href="#/">More stories</a>` : `<a class="btn btn-play" href="${state.me ? "#/plans" : "#/login"}">${state.me ? "See Premium" : "Log in to continue"}</a>`}
  </div>`;
}

/** Brings the first seconds of the next episode, so it starts at once (it also readies the server). */
const loadStart = (story) => { if (story?.video_key && !isDownloaded(story.id)) warmStream(story, true); };

function episodeGrid(eps, currentId, isOwner, locked = () => false) {
  return `<div class="ep-grid">
    ${eps.map((e, k) => {
      const p = e.duration ? Math.min(1, e.position / e.duration) : 0;
      const lock = e.id !== currentId && locked(e);
      return `<a class="ep ${e.id === currentId ? "now" : ""} ${p >= 0.92 ? "seen" : ""} ${lock ? "locked" : ""}" style="--k:${Math.min(k, 24)}" href="#/watch/${e.id}" title="${esc(e.title)}" aria-label="Episode ${e.episode}${lock ? " (Premium)" : ""}">
        <span>${e.episode}</span>${e.id === currentId ? `<em class="eq" aria-hidden="true"><u></u><u></u><u></u></em>` : ""}${lock ? ico("lock", 12) : ""}${p > 0 && p < 0.92 ? `<i style="width:${Math.round(p * 100)}%"></i>` : ""}</a>`;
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

function playerShell(story, pl, ctl, { next, isOwner, eps, goNext: feedNext, onPick }) {
  // Next episode: the feed scrolls to it on phones; elsewhere the page opens it.
  const goNext = feedNext || (next ? () => { location.hash = `#/watch/${next.id}`; } : null);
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
    pl.classList.toggle("paused", !playing); // the big Play sign in the middle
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
    if (ctl.unmute?.()) return; // the first tap on a silent start brings the sound
    if (now - lastTap < 300) {
      clearTimeout(tapTimer);
      lastTap = 0;
      ctl.skip(side);
      return;
    }
    lastTap = now;
    if (ctl.playing()) tapTimer = setTimeout(() => ctl.toggle(), 260); // wait: it may be a double tap
    else ctl.toggle(); // play at once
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
  if (onPick) {
    sheet.addEventListener("click", (e) => {
      const a = e.target.closest("a.ep");
      if (!a) return;
      e.preventDefault();
      sheet.hidden = true;
      onPick(a.getAttribute("href").split("/")[2]);
    });
  }
  if (feedNext) {
    $("#next-ep")?.addEventListener("click", (e) => { e.preventDefault(); goNext(); });
  }

  // End of the episode: the next one starts by itself, like short-drama apps.
  ctl.onEnd = () => {
    pl.classList.remove("idle");
    endEl.hidden = false;
    if (next && feedNext && autoNextOn()) {
      endEl.hidden = true;
      goNext(); // like reels: the next episode slides up by itself
      return;
    }
    if (next) {
      endEl.innerHTML = `
        <p class="end-kicker">Up next</p>
        <a class="end-next" href="#/watch/${next.id}">
          <span class="end-thumb" style="background-image:url('${next.cover_key ? thumbUrl(next.cover_key) : ""}')"></span>
          <span><strong>EP ${next.episode}</strong><br>${esc(next.title)}</span>
        </a>
        <div class="end-actions">
          <a class="btn btn-play" href="#/watch/${next.id}" id="end-go">${ico("play", 18)} Play${autoNextOn() ? ` in <b id="end-n">${NEXT_IN}</b>` : ""}</a>
          <button class="btn btn-glass" id="end-stay">${autoNextOn() ? "Cancel" : "Watch again"}</button>
        </div>`;
      if (feedNext) {
        endEl.querySelectorAll('a[href^="#/watch/"]').forEach((a) => a.addEventListener("click", (e) => {
          e.preventDefault();
          endEl.hidden = true;
          goNext();
        }));
      }
      if (autoNextOn()) {
        let n = NEXT_IN;
        countdown = setInterval(() => {
          n -= 1;
          const el = endEl.querySelector("#end-n");
          if (el) el.textContent = String(n);
          if (n <= 0) {
            clearInterval(countdown);
            goNext();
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
    else if (k === "n" && next) goNext();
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
      navigator.mediaSession.setActionHandler("nexttrack", next ? () => goNext() : null);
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

  let gone = false; // the viewer left this episode
  let retriedAt = 0;
  const ctl = {
    canHold: true,
    playing: () => !v.paused && !v.ended,
    async play() {
      try {
        await v.play();
      } catch (err) {
        if (gone || err.name === "AbortError") return;
        if (err.name !== "NotAllowedError" || v.muted) return ctl.onState?.(false);
        // Opened from a link: browsers want a tap before sound. Start silent, and the first tap turns it on.
        v.muted = true;
        await v.play().then(() => pl.classList.add("silent")).catch(() => { v.muted = false; ctl.onState?.(false); });
      }
    },
    unmute() {
      if (!pl.classList.contains("silent")) return false;
      pl.classList.remove("silent");
      v.muted = false;
      ctl.flashIcon?.("volume");
      return true;
    },
    pause: () => v.pause(),
    toggle() {
      if (v.paused || v.ended) {
        ctl.onRestart?.();
        ctl.play();
        ctl.flashIcon?.("play");
      } else {
        v.pause();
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
      gone = true;
      saver.update(v.currentTime, v.duration, true);
      saver.stop();
      v.pause();
      stream?.destroy();
      v.removeAttribute("src");
      v.load();
    },
    /** Starts the film (or starts it again) at this second: the copy on the phone, or streamed (stream.js). */
    load(at = 0) {
      const p = story.progress;
      if (at) v.dataset.resumeAt = String(at);
      else if (p && p.position > 5 && p.position < (p.duration || 0) - 8) at = p.position;
      stream?.destroy();
      stream = null;
      if (isDownloaded(story.id)) v.src = offlineSrc(story, videoUrl(story));
      else stream = startStream(v, story, { at, onBreak: (why) => broke(why) });
    },
    quality: (q) => stream?.quality(q),
  };
  let stream = null;

  waitSign(v, pl);
  let slow = 0;
  v.addEventListener("waiting", () => { clearTimeout(slow); slow = setTimeout(() => ctl.toast?.("Slow internet. Still loading…", 5000), 6000); });
  for (const e of ["playing", "pause", "emptied"]) v.addEventListener(e, () => clearTimeout(slow));
  // A video that breaks off goes on from the same second: once by itself, then with a button.
  const reload = () => {
    pl.querySelector(".pl-fail")?.remove();
    ctl.load(v.currentTime || Number(v.dataset.resumeAt) || 0);
  };
  v.addEventListener("error", () => { if (!stream?.active && v.getAttribute("src")) broke(); }); // hls.js mends its own
  // The server's word on this episode now: a film made again has another size, and so another address.
  const askServer = () => api(`/api/stories/${story.id}`).then((now) => { Object.assign(story, { video_key: now.video_key, video_size: now.video_size }); return false; }, (err) => err.redirected);
  const broke = async (why) => {
    if (gone) return;
    if (Date.now() - retriedAt > 20e3) {
      retriedAt = Date.now();
      if (why === "changed" && ((await askServer()) || gone)) return;
      setTimeout(() => { if (!gone) reload(); }, 1200);
      return;
    }
    ctl.onState?.(false);
    // The server knows why: a pass that ended goes to the plans page, a deleted story says so.
    const moved = await askServer();
    if (gone || moved || pl.querySelector(".pl-fail")) return;
    pl.insertAdjacentHTML("beforeend", `<div class="pl-end pl-fail"><h2>The video did not load</h2><p>Check the internet, then try again.</p>
      <div class="end-actions"><button class="btn btn-play" type="button">${ico("replay", 18)} Try again</button><a class="btn btn-glass" href="#/">More stories</a></div></div>`);
    pl.querySelector(".pl-fail button").addEventListener("click", reload);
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
    if (v.dataset.resumeAt) {
      v.currentTime = Number(v.dataset.resumeAt);
      delete v.dataset.resumeAt;
    } else if (p && p.position > 5 && p.position < v.duration - 8) {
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
    if (ctl.unmute()) return;
    v.muted = !v.muted;
    mute.innerHTML = ico(v.muted ? "mute" : "volume", 22);
  });
  pl.querySelector("#pip")?.addEventListener("click", async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch { /* not allowed here */ }
  });
  ctl.load();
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
