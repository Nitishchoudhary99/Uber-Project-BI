// KahaniTV frontend: a small hash router.
//   #/             home (open to everyone)
//   #/reels[/:id]  swipe-up feed of story videos (everyone; a 15 s taste without a pass)
//   #/watch/:id    player + episodes (login + pass)  public/watch.js
//   #/create       create a story / series        public/make.js
//   #/login #/signup #/forgot #/reset/:token
//   #/plans        autopay: Rs 1 trial, then Rs 299 every 14 days (Cashfree or Razorpay)
//   #/account      pass status, payments, logout
//   #/admin        admin dashboard (+ Google Drive; #/admin/<message> after connecting)
//   #/admin/quality[/<series>]  Quality Check: AI script review, sound & picture checks, fixes (quality.js)
//   #/contact #/terms #/privacy #/refund #/delivery   policy pages (payment gateways need them)
import { state, api, app, esc, mediaUrl, thumbUrl, view } from "/lib.js";
import { groupSeries, fmtCount, setMark, GENRES as MOODS } from "/series.js";
import { policyView, POLICY_LINKS } from "/policies.js";
import { startOneTap } from "/onetap.js";
import { ico, LOGO_MARK } from "/icons.js";
import { downloadsView } from "/downloads.js";
import { cleanDownloads } from "/offline.js";
import { refreshMe, renderAccountArea, updateBanner, authView, signedInView, forgotView, resetView, plansView, accountView, adminView, setupView } from "/account.js";


window.addEventListener("hashchange", route);
// The top bar is see-through over the home banner and turns solid once the page scrolls.
window.addEventListener("scroll", () => document.querySelector(".topbar").classList.toggle("solid", window.scrollY > 40), { passive: true });
init();

async function init() {
  try {
    state.config = await api("/api/config");
  } catch { /* offline: keep defaults */ }
  if ("serviceWorker" in navigator) {
    // A new version of the app takes over: reload once so the screen shows it straight away,
    // unless a story or video is being made right now (then it shows on the next open).
    const hadOld = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadOld || reloading || document.querySelector("#progress .progress, .export-preview, #add-voice:disabled")) return;
      reloading = true;
      location.reload();
    });
  }
  setupInstallButton();
  renderAccountArea();
  await refreshMe();
  route();
  // Everything below waits until the first screen is up, so it never slows it down.
  afterLoad(() => {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
    cleanDownloads().catch(() => {});
    import("/watch.js").catch(() => {}); // the player is ready before the first tap
  }, 500);
  // Logged-out visitors: Google's one-tap "Continue as …" (fastest sign-up), not on the login pages.
  afterLoad(() => {
    if (/^#\/(login|signup)/.test(location.hash)) return;
    startOneTap((user, isNew) => {
      state.me = user;
      refreshMe();
      route(); // new users start on the free episodes
    });
  }, 3000);
}

/** Runs fn once the page has loaded, `ms` later, when the phone is idle. */
function afterLoad(fn, ms) {
  const go = () => setTimeout(() => (window.requestIdleCallback || setTimeout)(() => fn()), ms);
  if (document.readyState === "complete") go();
  else window.addEventListener("load", go, { once: true });
}

/** A screen whose code loads on first use; skipped if the visitor has moved on meanwhile. */
function lazy(path, draw) {
  const nav = state.navs;
  return import(path).then((m) => { if (state.navs === nav) return draw(m); }).catch((err) => {
    if (state.navs === nav) app().innerHTML = `<div class="empty"><h1>Could not open this page</h1><p>${esc(err.message)}</p></div>`;
  });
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
  if (view.active) {
    view.active.destroy();
    view.active = null;
  }
  updateBanner();
  state.navs = (state.navs || 0) + 1; // pages seen in this tab: Back on the player goes back only inside the app
  const path = location.hash.slice(1) || "/";
  const [, section, id, extra] = path.split("/");
  const views = {
    watch: () => lazy("/watch.js", (m) => m.watchView(id, extra)),
    reels: () => reelsView(id),
    create: () => lazy("/make.js", (m) => m.createView()),
    login: () => authView("login", id && decodeURIComponent(id)),
    signup: () => authView("signup"),
    "login-phone": () => authView("login-phone"),
    "login-more": () => authView("login-more"),
    "signup-more": () => authView("signup-more"),
    "signup-phone": () => authView("signup-phone"),
    "signed-in": () => signedInView(id),
    "login-email": () => authView("login-email"),
    "signup-email": () => authView("signup-email"),
    forgot: forgotView,
    reset: () => resetView(id),
    plans: () => plansView(id),
    account: accountView,
    downloads: downloadsView,
    admin: () => id === "quality" ? lazy("/quality.js", (m) => m.qualityView(extra && decodeURIComponent(extra))) : adminView(id),
    setup: setupView,
    ...Object.fromEntries(POLICY_LINKS.map(([name]) => [name, () => policyView(name)])),
  };
  document.body.classList.toggle("is-home", !views[section]);
  document.body.classList.toggle("watch-mode", section === "watch");
  (views[section] || homeView)();
  document.querySelectorAll(".tabbar a").forEach((a) => a.classList.toggle("on", a.dataset.tab === (section || "home") ||
    (a.dataset.tab === "account" && ["login", "signup", "plans", "account"].includes(section))));
  window.scrollTo(0, 0);
}

// ---------- Home: like a short-drama app ----------

let homeFilter = { mood: "", q: "" };

// The last story list is kept on the phone, so Home draws at once and then refreshes quietly.
const LIST_KEY = "kahanitv-stories";
// Per account, because the list carries this viewer's likes and progress.
const listKey = () => `${LIST_KEY}:${state.me?.id || "guest"}`;
const lastList = () => { try { return JSON.parse(localStorage.getItem(listKey())); } catch { return null; } };

async function homeView() {
  const cached = lastList();
  if (cached?.length) drawHome(cached);
  else app().innerHTML = skeleton();
  let stories;
  try {
    stories = await api("/api/stories");
  } catch (err) {
    if (!cached?.length) app().innerHTML = `<div class="empty"><h1>Can't load stories</h1><p>${esc(err.message)}</p></div>`;
    return;
  }
  try { localStorage.setItem(listKey(), JSON.stringify(stories)); } catch { /* storage full: fine */ }
  if (location.hash.replace(/^#\/?/, "") !== "") return; // the visitor already went elsewhere
  if (cached && JSON.stringify(cached) === JSON.stringify(stories)) return; // nothing changed
  const y = window.scrollY;
  drawHome(stories);
  if (cached?.length) window.scrollTo(0, y);
}

function drawHome(stories) {
  const me = state.me;
  const cta = !me || !me.has_access
    ? `<a class="btn btn-play" href="#/reels">${PLAY_ICON} Watch free episodes</a>`
      : me.is_admin
        ? `<a class="btn btn-primary" href="#/create">${ico("plus", 20)} Create a story</a>`
        : `<a class="btn btn-play" href="#/reels">${PLAY_ICON} Watch reels</a>`;

  if (!stories.length) {
    app().innerHTML = `
      <div class="empty">
        <h1>Har idea ki kahaani, film ki tarah</h1>
        <p>${me?.is_admin ? "Write one line. AI writes the script, paints every scene, narrates it and adds music, episode after episode." : "AI stories with pictures, narration and music, episode after episode. New stories are coming soon."}</p>
        ${cta}
      </div>`;
    return;
  }

  const all = groupSeries(stories);
  const score = (s) => s.views + s.likes * 3 + s.count;
  const byNew = [...all].sort((a, b) => b.created_at - a.created_at);
  const trending = [...all].sort((a, b) => score(b) - score(a) || b.created_at - a.created_at);
  const continueRow = all.filter((s) => s.last && !(s.last === s.resume && s.last.duration && s.last.position >= s.last.duration * 0.92))
    .sort((a, b) => b.watched_at - a.watched_at);

  const slides = trending.slice(0, 5);
  app().innerHTML = `
    <section class="hero" id="hero" aria-roledescription="carousel" aria-label="Featured stories">
      <div class="hero-track">
        ${slides.map((h, i) => `
        <article class="slide ${i ? "" : "on"}" aria-hidden="${i ? "true" : "false"}">
          <div class="slide-bg" ${i ? `data-bg="${mediaUrl(h.cover_key)}"` : `style="background-image:url('${mediaUrl(h.cover_key)}')"`}></div>
          <div class="hero-body">
            <span class="kicker">${i === 0 ? "Most watched" : MOODS[h.mood] ? esc(MOODS[h.mood]) : "Featured"}</span>
            <h1>${esc(h.title)}</h1>
            <div class="hero-meta">
              ${MOODS[h.mood] && i === 0 ? `<span>${esc(MOODS[h.mood])}</span>` : ""}
              <span>${h.count > 1 ? `${h.count} episodes` : "Full story"}</span>
              <span>${h.lang === "hi" ? "हिन्दी" : "English"}</span>
              ${h.views ? `<span>${fmtCount(h.views)} views</span>` : ""}
            </div>
            <p class="teaser">${esc(h.teaser || h.idea)}</p>
            <div class="actions">
              <a class="btn btn-play btn-lg" href="#/watch/${h.resume.id}">${PLAY_ICON} ${h.last ? `Continue EP ${h.resume.episode}` : h.count > 1 ? "Play EP 1" : "Play"}</a>
              <button class="btn btn-glass btn-lg btn-icon ${h.saved ? "on" : ""}" data-save="${h.episodes[0].id}" aria-pressed="${!!h.saved}" aria-label="My List">${ico(h.saved ? "check" : "plus", 24)}</button>
            </div>
          </div>
        </article>`).join("")}
      </div>
      ${slides.length > 1 ? `<div class="dots">${slides.map((_, i) => `<button class="${i ? "" : "on"}" data-i="${i}" aria-label="Story ${i + 1}"></button>`).join("")}</div>` : ""}
    </section>
    ${me && me.has_access ? "" : `
    <a class="notice" href="#/plans">
      ${ico("lock", 20)}
      <span><strong>First ${state.config.free_episodes || 2} episodes of every series are free</strong>Premium for all episodes is coming soon</span>
    </a>`}
    <div class="filters">
      <input type="search" id="q" placeholder="Search stories…" value="${esc(homeFilter.q)}" aria-label="Search stories">
      <div class="chips" role="group" aria-label="Genre">
        <button class="chip ${homeFilter.mood ? "" : "on"}" data-mood="">All</button>
        ${Object.entries(MOODS).filter(([m]) => all.some((x) => x.mood === m)).map(([m, label]) => `<button class="chip ${homeFilter.mood === m ? "on" : ""}" data-mood="${m}">${esc(label)}</button>`).join("")}
      </div>
    </div>
    <div id="rows"></div>`;

  const draw = () => {
    const q = homeFilter.q.toLowerCase();
    const match = (s) => (!homeFilter.mood || s.mood === homeFilter.mood) &&
      (!q || `${s.title} ${s.idea} ${s.episodes.map((e) => e.title).join(" ")}`.toLowerCase().includes(q));
    const rows = document.getElementById("rows");
    if (homeFilter.mood || q) {
      const found = trending.filter(match);
      rows.innerHTML = found.length
        ? `<section class="row"><h2>${found.length} result${found.length > 1 ? "s" : ""}</h2><div class="grid">${found.map((s) => poster(s)).join("")}</div></section>`
        : `<p class="hint">Nothing found. Try another word.</p>`;
      return;
    }
    rows.innerHTML = [
      row("Continue watching", continueRow, (s) => poster(s, { progress: true })),
      row("My List", all.filter((s) => s.saved).sort((a, b) => b.created_at - a.created_at), poster),
      row("Top 10 today", trending.slice(0, 10), (s, i) => poster(s, { rank: i + 1 }), "top10"),
      row("New episodes", byNew.slice(0, 20), poster),
      row("My stories", byNew.filter((s) => s.mine), poster),
      ...Object.entries(MOODS).map(([mood, label]) => row(label, trending.filter((s) => s.mood === mood), poster)),
    ].join("");
  };
  draw();
  heroCarousel(slides.length);
  // My List from the banner
  document.getElementById("hero").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-save]");
    if (!b) return;
    if (!state.me) { location.hash = "#/login"; return; }
    const s = all.find((x) => x.episodes[0].id === b.dataset.save);
    const out = await setMark(b.dataset.save, "save", !s.saved).catch(() => null);
    if (!out) return;
    s.saved = out.saved;
    b.classList.toggle("on", s.saved);
    b.setAttribute("aria-pressed", String(s.saved));
    b.innerHTML = ico(s.saved ? "check" : "plus", 24);
    draw();
  });
  let t = 0;
  document.getElementById("q").addEventListener("input", (e) => {
    clearTimeout(t);
    t = setTimeout(() => { homeFilter.q = e.target.value.trim(); draw(); }, 150);
  });
  document.querySelector(".chips").addEventListener("click", (e) => {
    const b = e.target.closest(".chip");
    if (!b) return;
    homeFilter.mood = b.dataset.mood;
    document.querySelectorAll(".chip").forEach((c) => c.classList.toggle("on", c === b));
    draw();
  });
}

function row(title, items, render, cls = "") {
  if (!items.length) return "";
  return `
    <section class="row ${cls}">
      <h2>${esc(title)}</h2>
      <div class="rail">${items.map(render).join("")}</div>
    </section>`;
}

const PLAY_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M8 5.5v13a1 1 0 0 0 1.5.86l11-6.5a1 1 0 0 0 0-1.72l-11-6.5A1 1 0 0 0 8 5.5z"/></svg>`;
const DAY = 86400000;

/** Grey placeholders in the page's shape while the stories load. */
function skeleton() {
  const cards = Array.from({ length: 6 }, () => `<div class="card poster sk-card"><div class="thumb sk"></div></div>`).join("");
  return `<div class="skeleton" aria-busy="true" aria-label="Loading">
    <div class="hero sk"></div>
    <div class="sk sk-line"></div>
    ${[1, 2].map(() => `<section class="row"><div class="sk sk-title"></div><div class="rail">${cards}</div></section>`).join("")}
  </div>`;
}

/** The featured banner: slides by itself every 6 s, dots and swipes change it. */
function heroCarousel(n) {
  const hero = document.getElementById("hero");
  if (!hero || n < 2) return;
  const slides = [...hero.querySelectorAll(".slide")];
  const dots = [...hero.querySelectorAll(".dots button")];
  let i = 0;
  let timer = 0;
  let started = false;
  const load = (k) => {
    const bg = slides[k % n].querySelector(".slide-bg[data-bg]");
    if (bg) { bg.style.backgroundImage = `url('${bg.dataset.bg}')`; bg.removeAttribute("data-bg"); }
  };
  const show = (k) => {
    i = (k + n) % n;
    load(i);
    if (started) load(i + 1); // the next picture is ready before it slides in
    else setTimeout(() => document.contains(hero) && load(i + 1), 2500); // first screen: the first picture gets the whole connection
    started = true;
    slides.forEach((s, j) => { s.classList.toggle("on", j === i); s.setAttribute("aria-hidden", String(j !== i)); });
    dots.forEach((d, j) => d.classList.toggle("on", j === i));
    clearInterval(timer);
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) timer = setInterval(() => document.contains(hero) ? show(i + 1) : clearInterval(timer), 6000);
  };
  hero.querySelector(".dots").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) show(Number(b.dataset.i)); });
  let x0 = null;
  hero.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; }, { passive: true });
  hero.addEventListener("touchend", (e) => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0;
    if (Math.abs(dx) > 40) show(i + (dx < 0 ? 1 : -1));
    x0 = null;
  });
  show(0);
}

/** A tall poster card for a series: cover, episode count, and where you are in it. */
function poster(s, opts = {}) {
  const target = s.resume || s.episodes[0];
  const p = opts.progress && s.last?.duration ? Math.min(1, s.last.position / s.last.duration) : 0;
  const fresh = Date.now() - s.created_at < 3 * DAY;
  const meta = opts.progress
    ? `EP ${target.episode} of ${s.count}`
    : [MOODS[s.mood], s.count > 1 ? `${s.count} episodes` : ""].filter(Boolean).join(" · ");
  return `
    <a class="card poster" href="#/watch/${target.id}" aria-label="${esc(s.title)}">
      <div class="pwrap">
        ${opts.rank ? `<span class="rank" aria-hidden="true">${opts.rank}</span>` : ""}
        <div class="thumb">
          <img src="${thumbUrl(s.cover_key)}" alt="" loading="lazy" decoding="async">
          ${fresh ? `<span class="badge">New</span>` : ""}
          ${opts.progress ? `<span class="cw-track"><i class="cw" style="width:${Math.max(4, Math.round(p * 100))}%"></i></span>` : ""}
        </div>
      </div>
      <div class="p-info"><strong>${esc(s.title)}</strong><span>${esc(meta)}</span></div>
    </a>`;
}

// ---------- Reels (#/reels, #/reels/:id): swipe up for the next episode / story ----------

const PREVIEW_SECONDS = 15; // without a pass: a taste of each video, then the ₹1 offer
let soundOn = false;

async function reelsView(startId) {
  app().innerHTML = `<p class="hint">Loading…</p>`;
  let list;
  try {
    list = await api("/api/stories");
  } catch (err) {
    app().innerHTML = `<div class="empty"><h1>Can't load reels</h1><p>${esc(err.message)}</p></div>`;
    return;
  }
  if (!location.hash.startsWith("#/reels")) return;
  if (!list.length) {
    app().innerHTML = `<div class="empty"><h1>No reels yet</h1>${state.me?.is_admin ? `<p>Create the first story.</p><a class="btn btn-primary" href="#/create">+ Create a story</a>` : "<p>New stories are coming soon.</p>"}</div>`;
    return;
  }
  // Series with videos first, newest first; inside a series the episodes follow in order,
  // so swiping up inside a drama plays the next episode, like short-drama apps.
  const series = groupSeries(list).sort((a, b) =>
    (b.episodes.some((e) => e.video_key) - a.episodes.some((e) => e.video_key)) || b.created_at - a.created_at);
  const pass = !!(state.me?.has_access || state.me?.is_admin);
  const freeN = state.config.free_episodes || 2;
  const lockedR = (e) => !pass && (e.episode || 1) > freeN;
  // Without a pass: the free episodes, then one Premium card per series (not a run of locked screens).
  const stories = series.flatMap((s) => {
    const firstLocked = s.episodes.find(lockedR);
    return s.episodes.filter((e) => !lockedR(e) || e === firstLocked).map((e) => ({ ...e, series: s }));
  });
  const start = Math.max(0, stories.findIndex((s) => s.id === startId));
  const gate = state.config.payments === "off"
    ? `<a class="btn btn-play" href="#/plans">${ico("lock", 18)} Premium is coming soon</a>`
    : !state.me
      ? `<a class="btn btn-primary" href="#/signup">Start for ₹1</a>`
      : `<a class="btn btn-primary" href="#/plans">${state.me.trial_used ? "Turn on autopay" : "Start your ₹1 trial"}</a>`;

  document.body.classList.add("reels-mode");
  app().innerHTML = `
    <section class="reels" id="reels" aria-label="Reels. Swipe up for the next episode.">
      ${stories.map((s) => `
        <article class="reel ${s.format === "vertical" ? "tall" : ""}" data-id="${s.id}">
          <div class="reel-bg" data-bg="${mediaUrl(s.cover_key)}"></div>
          ${LOGO_MARK}
          ${s.video_key && !lockedR(s)
            ? `<video class="reel-media" playsinline muted preload="none" data-poster="${mediaUrl(s.cover_key)}" data-src="${mediaUrl(s.video_key)}"></video>
               <div class="reel-paused" hidden>${ico("play", 64)}</div>`
            : `<a class="reel-media reel-still" href="#/watch/${s.id}" data-bg="${mediaUrl(s.cover_key)}">
                 <span class="reel-play">${ico("play", 18)} Play ${s.series.count > 1 ? `EP ${s.episode}` : "story"}</span></a>`}
          <div class="reel-info">
            ${s.series.count > 1 ? `<span class="reel-ep">EP ${s.episode} / ${s.series.count}</span>` : ""}
            <strong>${esc(s.series.title)}</strong>
            <p>${esc(s.episode > 1 ? s.title : s.teaser || s.idea)}</p>
            <span>${[MOODS[s.mood], `${fmtCount(s.series.views)} views`].filter(Boolean).map(esc).join(" · ")}</span>
          </div>
          <div class="reel-side">
            <button class="reel-btn ${s.series.liked ? "on" : ""}" data-act="like" aria-label="Like"><b>${ico(s.series.liked ? "heartOn" : "heart", 28)}</b><small>${fmtCount(s.series.likes)}</small></button>
            <button class="reel-btn ${s.series.saved ? "on" : ""}" data-act="save" aria-label="My List"><b>${ico(s.series.saved ? "check" : "plus", 28)}</b><small>My List</small></button>
            <a class="reel-btn" href="#/watch/${s.id}" aria-label="Open full player"><b>${ico(s.series.count > 1 ? "episodes" : "expand", 26)}</b><small>${s.series.count > 1 ? "Episodes" : "Open"}</small></a>
            <button class="reel-btn" data-act="share" aria-label="Share"><b>${ico("share", 26)}</b><small>Share</small></button>
            ${s.video_key && !lockedR(s) ? `<button class="reel-btn" data-act="sound" aria-label="Sound"><b>${ico(soundOn ? "volume" : "mute", 26)}</b></button>` : ""}
          </div>
          ${s.video_key && !lockedR(s) ? `<div class="reel-progress"><i></i></div>` : ""}
          ${!lockedR(s) ? "" : `<div class="reel-gate"><span class="mark">${ico("lock", 26)}</span><p>${state.config.payments === "off" ? `Episode ${s.episode} onwards is Premium. It is coming soon.` : "Enjoying it? Watch every episode in full."}</p>${gate}</div>`}
        </article>`).join("")}
    </section>`;

  const feed = document.getElementById("reels");
  const reels = [...feed.querySelectorAll(".reel")];
  fitReels();
  let active = null;

  const videoOf = (reel) => reel?.querySelector("video");
  const load = (reel) => {
    if (!reel) return;
    reel.querySelectorAll("[data-bg]").forEach((el) => { el.style.backgroundImage = `url('${el.dataset.bg}')`; el.removeAttribute("data-bg"); });
    const pv = reel.querySelector("video[data-poster]");
    if (pv) { pv.poster = pv.dataset.poster; pv.removeAttribute("data-poster"); }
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
    // Far-away reels stop downloading, so the one on screen gets all the bandwidth.
    for (const r of reels) {
      if (r === reel || r === reel.nextElementSibling || r === reel.previousElementSibling) continue;
      const fv = videoOf(r);
      if (fv?.src) { fv.pause(); fv.removeAttribute("src"); fv.load(); }
    }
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
    // At the end, the next reel (usually the next episode) slides in by itself.
    v.addEventListener("ended", () => {
      const nextReel = reel.nextElementSibling;
      if (nextReel) nextReel.scrollIntoView({ behavior: "smooth" });
      else { v.currentTime = 0; play(reel); }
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
    const story = stories.find((s) => s.id === reel.dataset.id);
    const act = btn.dataset.act;
    if (act === "sound") {
      soundOn = !soundOn;
      feed.querySelectorAll('[data-act="sound"] b').forEach((b) => (b.innerHTML = ico(soundOn ? "volume" : "mute", 26)));
      if (videoOf(active)) videoOf(active).muted = !soundOn;
      if (reel === active && videoOf(reel)?.paused) play(reel);
    } else if (act === "like" || act === "save") {
      const s = story.series;
      const on = !(act === "like" ? s.liked : s.saved);
      const out = await setMark(story.id, act, on).catch(() => null);
      if (!out) return;
      if (act === "like") { s.liked = out.liked; s.likes = out.likes; } else s.saved = out.saved;
      // Every episode of this series shows the same like / list state.
      reels.filter((r) => stories.find((x) => x.id === r.dataset.id).series === s).forEach((r) => {
        const b = r.querySelector(`[data-act="${act}"]`);
        b.classList.toggle("on", act === "like" ? s.liked : s.saved);
        b.querySelector("b").innerHTML = act === "like" ? ico(s.liked ? "heartOn" : "heart", 28) : ico(s.saved ? "check" : "plus", 28);
        if (act === "like") b.querySelector("small").textContent = fmtCount(s.likes);
      });
    } else if (act === "share") {
      const url = `${location.origin}/#/reels/${story.id}`;
      if (navigator.share) navigator.share({ title: story.series.title, url }).catch(() => {});
      else navigator.clipboard?.writeText(url).then(() => { btn.querySelector("small").textContent = "Copied"; setTimeout(() => (btn.querySelector("small").textContent = "Share"), 1500); });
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

  view.active = {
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
