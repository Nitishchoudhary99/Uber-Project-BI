// Series helpers shared by home, reels and the watch page: grouping episodes, likes, My List, progress.
import { state, api, goAfter } from "/lib.js";

/** Groups the story list into series (episode 1 first). Each series knows its episodes and this user's progress. */
export function groupSeries(stories) {
  const map = new Map();
  for (const s of stories) {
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
      title: first.title,
      idea: first.idea,
      teaser: first.teaser,
      cover_key: first.cover_key,
      mood: first.mood,
      lang: first.lang,
      format: first.format,
      author: first.author,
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
  return api(`/api/stories/${storyId}/${kind}`, { method: "POST", body: { on } });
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

/** Saves where the viewer is (at most every 5 s, and right away on pause / end / leaving the page). */
export class ProgressSaver {
  constructor(storyId) {
    this.id = storyId;
    this.last = 0;
    this.pos = 0;
    this.dur = 0;
    this.flush = () => this.update(this.pos, this.dur, true);
    window.addEventListener("pagehide", this.flush);
  }

  update(position, duration, force = false) {
    if (!state.me?.has_access || !(duration > 0)) return;
    this.pos = position;
    this.dur = duration;
    const now = Date.now();
    if (!force && now - this.last < 5000) return;
    this.last = now;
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
