// Plays an episode at the quality this moment's internet carries: the film comes in pieces of a few seconds
// (src/hls.js) and every next piece is taken from the Full HD, 720p or 480p copy, so a weak connection gives a
// lighter picture for a while instead of a stop. iPhones play these pieces themselves; other browsers use hls.js.
// Downloads, old films and browsers that can do neither play the whole file, as before.
import { videoUrl } from "/lib.js";

const NET_KEY = "kahanitv-net"; // the speed measured last time, so the first piece already has the right quality
const Q_KEY = "kahanitv-quality";
export const QUALITIES = ["auto", 1080, 720, 480];
export const getQuality = () => (QUALITIES.includes(Number(localStorage.getItem(Q_KEY))) ? Number(localStorage.getItem(Q_KEY)) : "auto");
export const setQuality = (q) => localStorage.setItem(Q_KEY, String(q));
export const qualityName = (q) => (q === "auto" ? "Auto" : `${q}p`);

const inPieces = (s) => !!s?.video_size && /^[\w-]+\/video\.mp4$/.test(s.video_key || "");
const folder = (s) => `/media/${s.video_key.split("/")[0]}/hls/${s.video_size}`;
const withMse = () => "MediaSource" in window || "ManagedMediaSource" in window;
const nativeHls = () => !withMse() && !!document.createElement("video").canPlayType("application/vnd.apple.mpegurl");

let lib = null;
/** hls.js, fetched once (the service worker keeps it). */
export const streamLib = () => (lib ||= import("/vendor/hls.light.min.mjs").then((m) => m.default).catch((err) => { lib = null; throw err; }));

/** Bits per second this connection gave last time, or a careful guess. */
function speed() {
  try {
    const [bps, at] = JSON.parse(localStorage.getItem(NET_KEY)) || [];
    if (bps > 0 && Date.now() - at < 12 * 3600e3) return bps;
  } catch { /* nothing kept */ }
  const d = navigator.connection?.downlink;
  return d ? Math.max(0.4e6, Math.min(6e6, d * 0.7e6)) : 2.6e6;
}
const keepSpeed = (bps) => { try { localStorage.setItem(NET_KEY, JSON.stringify([Math.round(bps), Date.now()])); } catch { /* full */ } };

const light = () => !!navigator.connection?.saveData;
/** Which quality to start with. `rates` are the qualities' peak bits per second, lightest first. */
function firstLevel(rates) {
  if (light()) return 0;
  const can = speed() * 0.75;
  let n = 0;
  rates.forEach((r, i) => { if (r <= can) n = i; });
  return n;
}

const lists = new Map();
/** The address of an episode's list. It names the quality that will be asked for first, so the server readies that one. */
function listUrl(story) {
  const at = folder(story);
  if (!lists.has(at)) {
    const q = getQuality();
    const can = speed() * 0.75;
    lists.set(at, `${at}/master.m3u8?start=${q !== "auto" ? q : light() || can < 1.8e6 ? 480 : can < 4e6 ? 720 : 1080}`);
  }
  return lists.get(at);
}

const warmed = new Set();
/** Readies an episode before it is opened. `deep` also brings its first seconds to the phone. */
export async function warmStream(story, deep = false) {
  if (!inPieces(story)) return;
  const id = `${folder(story)}${deep}`;
  if (warmed.has(id)) return;
  warmed.add(id);
  const get = (url) => fetch(url, { credentials: "same-origin" }).then((r) => (r.ok ? r : Promise.reject(new Error(String(r.status)))));
  try {
    if (withMse()) streamLib().catch(() => {});
    const list = await get(listUrl(story)).then((r) => r.text());
    if (!deep || light()) return;
    const all = [...list.matchAll(/BANDWIDTH=(\d+).*\n(\d+)\/index/g)].map((m) => [Number(m[1]), m[2]]).sort((a, b) => a[0] - b[0]);
    const q = getQuality();
    const level = all.find((l) => Number(l[1]) === q)?.[1] || all[firstLevel(all.map((l) => l[0]))]?.[1];
    if (!level) return;
    await Promise.all(["index.m3u8", "init.mp4", "0.m4s"].map((f) => get(`${folder(story)}/${level}/${f}`).then((r) => r.arrayBuffer())));
  } catch { warmed.delete(id); }
}

/** Runs fn once this film has enough ready ahead (or all of it): what comes next must not take its internet away. */
export function whenAhead(v, seconds, fn) {
  if (!v) return;
  const look = () => {
    const b = v.buffered;
    let end = 0;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime + 0.5) end = b.end(i);
    if (!v.duration || (end - v.currentTime < seconds && end < v.duration - 1)) return;
    ["progress", "timeupdate"].forEach((e) => v.removeEventListener(e, look));
    if (document.contains(v)) fn();
  };
  ["progress", "timeupdate"].forEach((e) => v.addEventListener(e, look));
  look();
}

/**
 * Gives the <video> its film. at: second to start from. small: keep only a little ready (the next reel).
 * onBreak(why): the film stopped coming and could not be brought back here.
 */
export function startStream(v, story, { at = 0, small = false, onBreak, onQuality } = {}) {
  let hls = null;
  let gone = false;
  let mended = 0;
  let savedAt = 0;
  const whole = () => { // the whole Full HD file, as the app played it before
    if (gone) return;
    hls?.destroy();
    hls = null;
    if (v.currentTime > 0) v.dataset.resumeAt = String(v.currentTime);
    v.src = videoUrl(story);
  };
  const handle = {
    /** Is hls.js in charge (then the <video>'s own errors are mended here)? */
    get active() { return !!hls; },
    get canChoose() { return withMse() && inPieces(story); },
    focus(on) {
      if (!hls) { small = !on; return; }
      hls.config.maxBufferLength = on ? 60 : 6;
      hls.config.maxMaxBufferLength = on ? 180 : 6;
    },
    quality(q) {
      if (!hls) return;
      const i = hls.levels.findIndex((l) => Math.min(l.width, l.height) === q);
      hls.nextLevel = q === "auto" ? -1 : i; // from the next piece on, without a stop
    },
    destroy() {
      gone = true;
      hls?.destroy();
      hls = null;
    },
  };
  if (!inPieces(story)) { v.src = videoUrl(story); return handle; }
  if (nativeHls()) {
    const list = listUrl(story);
    v.addEventListener("error", (e) => {
      if (gone || !v.src.endsWith(list)) return;
      e.stopImmediatePropagation(); // first try the whole file, then say that it failed
      whole();
      v.load();
    }, { capture: true });
    v.src = list;
    return handle;
  }
  if (!withMse()) { v.src = videoUrl(story); return handle; }
  streamLib().then((Hls) => {
    if (gone) return;
    if (!Hls.isSupported()) return whole();
    hls = new Hls({
      enableWorker: false, // the pieces are ready to play: nothing to work out in the background
      startPosition: at || -1,
      abrEwmaDefaultEstimate: speed(),
      abrBandWidthFactor: 0.9,
      abrBandWidthUpFactor: 0.8, // goes up only when there is room to spare
      testBandwidth: false,
      startFragPrefetch: true,
      capLevelToPlayerSize: true, // no Full HD on a screen that can't show it
      maxBufferLength: small ? 6 : 60, // up to a minute (and more, when the net is good) is kept ready ahead
      maxMaxBufferLength: small ? 6 : 180,
      maxBufferSize: 80e6,
      backBufferLength: 30,
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      const q = getQuality();
      const i = hls.levels.findIndex((l) => Math.min(l.width, l.height) === q);
      if (i >= 0) hls.loadLevel = i;
      else hls.startLevel = firstLevel(hls.levels.map((l) => l.bitrate));
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, (_, d) => { const l = hls.levels[d.level]; if (l) onQuality?.(Math.min(l.width, l.height)); });
    hls.on(Hls.Events.FRAG_LOADED, () => {
      if (Date.now() - savedAt < 4000 || !(hls.bandwidthEstimate > 0)) return;
      savedAt = Date.now();
      keepSpeed(hls.bandwidthEstimate);
    });
    hls.on(Hls.Events.ERROR, (_, d) => {
      if (!d.fatal || gone) return;
      const code = d.response?.code;
      if (d.type === Hls.ErrorTypes.MEDIA_ERROR && mended++ < 2) return hls.recoverMediaError();
      // No access any more, or another film under this name: the page asks the server. No pieces of this film: the whole file.
      if (code === 401 || code === 402 || code === 403) return onBreak?.("access");
      if (d.type === Hls.ErrorTypes.NETWORK_ERROR && !/manifest/i.test(d.details)) return onBreak?.(code === 404 ? "changed" : "net");
      if (code || d.type !== Hls.ErrorTypes.NETWORK_ERROR) return whole();
      onBreak?.("net");
    });
    hls.loadSource(listUrl(story));
    hls.attachMedia(v);
  }).catch(whole);
  return handle;
}
