// Series helpers shared by home, reels and the watch page: grouping episodes, likes, My List, progress.
import { state, api, goAfter } from "/lib.js";

/** "मालकिन — बारिश की वो रात" -> "मालकिन": episode titles start with the series' name. */
export const seriesName = (title) => String(title || "").split(" — ")[0];

// The last story list is kept on the phone, so Home and Reels draw at once and then refresh quietly.
// One per account, because the list carries this viewer's likes and progress.
const listKey = () => `kahanitv-stories:${state.me?.id || "guest"}`;
export function savedList() {
  if (state.list) return state.list;
  try { return JSON.parse(localStorage.getItem(listKey())); } catch { return null; }
}
export async function fetchList() {
  const list = await api("/api/stories");
  state.list = list;
  keepList();
  return list;
}
function keepList() {
  try { localStorage.setItem(listKey(), JSON.stringify(state.list)); } catch { /* storage full: fine */ }
}

// Where the viewer is in each episode is also kept on this phone: "Continue watching" then works without a
// login or a pass, and costs the database nothing. { story id: [position, duration, time] }, newest 80.
const progKey = (id) => `kahanitv-progress:${id}`;
const readProg = (id) => { try { return JSON.parse(localStorage.getItem(progKey(id))) || {}; } catch { return {}; } };
function saveOnPhone(id, position, duration) {
  if (position < 3) return; // only opened, not watched
  const who = state.me?.id || "guest";
  const all = Object.entries({ ...readProg(who), [id]: [Math.round(position), Math.round(duration), Date.now()] });
  all.sort((a, b) => b[1][2] - a[1][2]);
  try { localStorage.setItem(progKey(who), JSON.stringify(Object.fromEntries(all.slice(0, 80)))); } catch { /* storage full: fine */ }
}
let savedAt = 0;
/** The same for reels, called many times a second: written every 5 s. */
export function savePhoneProgress(id, position, duration) {
  if (Date.now() - savedAt < 5000 || !(duration > 0)) return;
  savedAt = Date.now();
  saveOnPhone(id, position, duration);
}
/** Fills in position, duration and watched_at from this phone wherever it knows something newer than the server. */
export function withPhoneProgress(eps) {
  const mine = [readProg("guest"), state.me ? readProg(state.me.id) : {}];
  return eps.map((e) => {
    const p = mine.map((m) => m[e.id]).filter(Boolean).sort((a, b) => b[2] - a[2])[0];
    return p && p[2] > (e.watched_at || 0) ? { ...e, position: p[0], duration: p[1], watched_at: p[2] } : e;
  });
}

/** Groups the story list into series (episode 1 first). Each series knows its episodes and this user's progress. */
export function groupSeries(stories) {
  const map = new Map();
  for (const s of withPhoneProgress(stories)) {
    if (!map.has(s.series_id)) map.set(s.series_id, []);
    map.get(s.series_id).push(s);
  }
  return [...map.values()].map((eps) => {
    eps.sort((a, b) => a.episode - b.episode);
    const first = eps[0];
    const watched = eps.filter((e) => e.watched_at).sort((a, b) => b.watched_at - a.watched_at);
    const last = watched[0] || null;
    // Where "Play" takes you: the episode you were on, or the next one if you finished it.
    let resume = first;
    if (last) {
      const done = last.duration && last.position >= last.duration * 0.92;
      resume = done ? eps[eps.indexOf(last) + 1] || last : last;
    }
    return {
      id: first.series_id,
      title: seriesName(first.title),
      about: about(first),
      cover_key: first.cover_key,
      mood: first.mood,
      lang: first.lang,
      format: first.format,
      mine: first.mine,
      episodes: eps,
      count: eps.length,
      views: eps.reduce((n, e) => n + (e.views || 0), 0),
      likes: first.likes || 0,
      liked: first.liked,
      saved: first.saved,
      created_at: Math.max(...eps.map((e) => e.created_at)),
      last,
      resume,
      watched_at: last ? last.watched_at : 0,
    };
  });
}

/** What the story is about: its description, or else the first episode's opening lines (cut at a full sentence). */
export function about(s) {
  if ((s.idea || "").length > 40) return s.idea;
  const t = s.teaser || "";
  const end = Math.max(...["।", "?", "!", "."].map((c) => t.lastIndexOf(c)));
  return end > 40 ? t.slice(0, end + 1) : t || s.idea || "";
}

/** Genres as viewers see them (a story's mood is also its genre). */
export const GENRES = {
  horror: "Horror", thriller: "Thriller", mystery: "Mystery", drama: "Drama", romantic: "Romance",
  sad: "Emotional", adventure: "Adventure", epic: "Epic", happy: "Feel-good", calm: "Calm",
};

export const fmtCount = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n || 0));

export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Like or add to My List. Logged-out visitors are sent to log in first. Returns the server's answer, or null. */
export async function setMark(storyId, kind, on) {
  if (!state.me) {
    goAfter("#/login");
    return null;
  }
  const out = await api(`/api/stories/${storyId}/${kind}`, { method: "POST", body: { on } });
  // The list on the phone shows it too, without asking for it again.
  const series = state.list?.find((s) => s.id === storyId)?.series_id;
  if (series) {
    for (const s of state.list) if (s.series_id === series) Object.assign(s, kind === "like" ? { liked: out.liked, likes: out.likes } : { saved: out.saved });
    keepList();
  }
  return out;
}

export async function shareLink(title, url, statusEl) {
  if (navigator.share) {
    try {
      await navigator.share({ title, text: `Watch “${title}” on KahaniTV`, url });
    } catch { /* cancelled */ }
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    if (statusEl) statusEl.textContent = "Link copied!";
  } catch {
    if (statusEl) statusEl.textContent = url;
  }
}

/**
 * Saves where the viewer is (at most every 5 s, and right away on pause / end / leaving the page): on this phone
 * for everyone, and on the server for viewers with a pass, who may go on on another phone.
 */
export class ProgressSaver {
  constructor(storyId) {
    this.id = storyId;
    this.last = 0;
    this.pos = 0;
    this.dur = 0;
    this.sent = -1;
    this.flush = () => this.update(this.pos, this.dur, true);
    window.addEventListener("pagehide", this.flush);
  }

  update(position, duration, force = false) {
    if (!(duration > 0)) return;
    this.pos = position;
    this.dur = duration;
    const now = Date.now();
    if ((!force && now - this.last < 5000) || position === this.sent) return;
    this.last = now;
    this.sent = position;
    saveOnPhone(this.id, position, duration);
    if (!state.me?.has_access) return;
    fetch(`/api/stories/${this.id}/progress`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ position, duration }),
      credentials: "same-origin",
      keepalive: true,
    }).catch(() => {});
  }

  stop() {
    this.flush();
    window.removeEventListener("pagehide", this.flush);
  }
}
