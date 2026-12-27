// Streaming that follows the viewer's internet (HLS): the film is sent in pieces of a few seconds, and the player
// takes each piece from the Full HD film or from a lighter copy, whichever the connection carries without a stop.
//
//   /media/<story>/hls/<size>/master.m3u8         the qualities there are
//   /media/<story>/hls/<size>/<level>/index.m3u8  the pieces of one quality (level: 1080, 720 or 480)
//   /media/<story>/hls/<size>/<level>/init.mp4    its header
//   /media/<story>/hls/<size>/<level>/<n>.m4s     piece n
//
// <size> is the size of the Full HD film (stories.video_size): a film that is made again gets new addresses.
// The files in Google Drive are ordinary MP4 files (video.mp4, and v720-<size>.mp4 / v480-<size>.mp4 from the
// studio). The pieces are cut from them here: a small new header (moof) in front of the film's own bytes, nothing is
// encoded again. Every piece is kept in Cloudflare's edge cache, and the next ones are fetched ahead.

import { driveRange } from "./drive.js";
import { httpError } from "./util.js";

export const LEVELS = [720, 1080, 480]; // the first one is where players without their own choice start
export const levelKey = (id, level, size) => (level === 1080 ? `${id}/video.mp4` : `${id}/v${level}-${size}.mp4`);
const HLS_PATH = /^([\w-]+)\/hls\/(\d+)\/(?:(master)\.m3u8|(1080|720|480)\/(?:(index)\.m3u8|(init)\.mp4|(\d+)\.m4s))$/;
export const isHls = (key) => HLS_PATH.test(key);

const PIECE = 4; // seconds: pieces start at key frames, so they are 4 to 6 s long
const FIRST = 2; // the first one is shorter: the film starts sooner
const AHEAD = 2; // pieces fetched ahead into the edge cache
const YEAR = "private, max-age=31536000, immutable";

// ---------- Reading an MP4's index ----------

const u32 = (d, p) => d.getUint32(p);
const name4 = (d, p) => String.fromCharCode(d.getUint8(p), d.getUint8(p + 1), d.getUint8(p + 2), d.getUint8(p + 3));

/** The boxes between two places: [{ type, at, body, end }] */
function boxes(d, from, to) {
  const out = [];
  for (let p = from; p + 8 <= to;) {
    let size = u32(d, p);
    let head = 8;
    if (size === 1) { size = u32(d, p + 8) * 2 ** 32 + u32(d, p + 12); head = 16; }
    if (size < head) break;
    out.push({ type: name4(d, p + 4), at: p, body: p + head, end: p + size });
    p += size;
  }
  return out;
}

/** Where the index (moov) of an MP4 ends, from its first bytes; 0 when it is not at the front. */
export function headLength(bytes) {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const b of boxes(d, 0, bytes.byteLength)) {
    if (b.type === "moov") return b.end;
    if (b.type === "mdat") return 0;
  }
  return 0;
}

/** Reads the index: every frame's place, size and time, and the pieces the film is cut into. */
export function readIndex(bytes) {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const moov = boxes(d, 0, bytes.byteLength).find((b) => b.type === "moov");
  if (!moov || moov.end > bytes.byteLength) throw new Error("no index");
  const slice = (b) => bytes.slice(b.at, b.end);
  const tracks = {};
  for (const trak of boxes(d, moov.body, moov.end).filter((b) => b.type === "trak")) {
    const kids = (b) => Object.fromEntries(boxes(d, b.body, b.end).map((x) => [x.type, x]));
    const T = kids(trak);
    const M = kids(T.mdia);
    const kind = name4(d, M.hdlr.body + 8);
    if ((kind !== "vide" && kind !== "soun") || tracks[kind]) continue;
    const I = kids(M.minf);
    const S = kids(I.stbl);
    const v1 = d.getUint8(M.mdhd.body) === 1;
    const timescale = u32(d, M.mdhd.body + (v1 ? 20 : 12));
    // The edit list says how much of the track's start is not shown (reordered frames, the sound's run-up).
    let skip = 0;
    if (T.edts) {
      const e = kids(T.edts).elst;
      const n = u32(d, e.body + 4);
      const wide = d.getUint8(e.body) === 1;
      for (let i = 0, p = e.body + 8; i < n; i++, p += wide ? 20 : 12) {
        const at = wide ? Number(d.getBigInt64(p + 8)) : d.getInt32(p + 4);
        if (at >= 0) { skip = at; break; }
      }
    }
    const one = u32(d, S.stsz.body + 4);
    const count = u32(d, S.stsz.body + 8);
    const size = new Uint32Array(count);
    for (let i = 0; i < count; i++) size[i] = one || u32(d, S.stsz.body + 12 + i * 4);
    // When each frame is decoded, and how much later it is shown.
    const dts = new Float64Array(count + 1);
    for (let i = 0, t = 0, n = u32(d, S.stts.body + 4), p = S.stts.body + 8, k = 0; k < n; k++, p += 8) {
      for (let c = u32(d, p), step = u32(d, p + 4); c > 0 && i < count; c--) { dts[i++] = t; t += step; dts[i] = t; }
    }
    const cts = new Int32Array(count);
    if (S.ctts) {
      for (let i = 0, n = u32(d, S.ctts.body + 4), p = S.ctts.body + 8, k = 0; k < n; k++, p += 8) {
        for (let c = u32(d, p), v = d.getInt32(p + 4); c > 0 && i < count; c--) cts[i++] = v;
      }
    }
    // Where each frame lies in the file.
    const offset = new Float64Array(count);
    const co = S.stco || S.co64;
    const chunks = u32(d, co.body + 4);
    const place = (c) => (S.stco ? u32(d, co.body + 8 + c * 4) : u32(d, co.body + 8 + c * 8) * 2 ** 32 + u32(d, co.body + 12 + c * 8));
    const runs = u32(d, S.stsc.body + 4);
    for (let r = 0, i = 0; r < runs; r++) {
      const p = S.stsc.body + 8 + r * 12;
      const last = r + 1 < runs ? u32(d, p + 12) - 1 : chunks;
      for (let c = u32(d, p) - 1; c < last; c++) {
        for (let o = place(c), k = u32(d, p + 4); k > 0 && i < count; k--) { offset[i] = o; o += size[i++]; }
      }
    }
    let keys = null;
    if (S.stss) {
      keys = new Uint32Array(u32(d, S.stss.body + 4));
      for (let i = 0; i < keys.length; i++) keys[i] = u32(d, S.stss.body + 8 + i * 4) - 1;
    }
    const entry = boxes(d, S.stsd.body + 8, S.stsd.end)[0];
    let codec = kind === "soun" ? "mp4a.40.2" : "avc1.640028";
    let width = 0;
    let height = 0;
    if (kind === "vide") {
      width = d.getUint16(entry.body + 24);
      height = d.getUint16(entry.body + 26);
      const c = boxes(d, entry.body + 78, entry.end).find((b) => b.type === "avcC");
      if (c) codec = `avc1.${[1, 2, 3].map((i) => d.getUint8(c.body + i).toString(16).padStart(2, "0")).join("")}`;
    }
    tracks[kind] = {
      kind, timescale, skip, count, size, dts, cts, offset, keys, codec, width, height, id: u32(d, T.tkhd.body + (d.getUint8(T.tkhd.body) === 1 ? 20 : 12)),
      raw: { tkhd: slice(T.tkhd), mdhd: slice(M.mdhd), hdlr: slice(M.hdlr), stsd: slice(S.stsd), dinf: slice(I.dinf), xmhd: slice(I.vmhd || I.smhd) },
    };
  }
  const v = tracks.vide;
  if (!v?.keys) throw new Error("no key frames");
  // The pieces: from key frame to key frame, each at least PIECE seconds.
  const total = v.dts[v.count] / v.timescale;
  const shown = (i) => (v.dts[i] + v.cts[i] - v.skip) / v.timescale;
  const starts = [0];
  for (const k of v.keys) {
    if (k && shown(k) - shown(starts.at(-1)) >= (starts.length === 1 ? FIRST : PIECE) - 0.01 && total - shown(k) > 0.8) starts.push(k);
  }
  const a = tracks.soun;
  const pieces = [];
  let sound = 0;
  while (a && sound < a.count && a.dts[sound] < a.skip) sound++; // the sound's run-up is not played
  for (let n = 0; n < starts.length; n++) {
    const from = starts[n];
    const to = starts[n + 1] ?? v.count;
    const t0 = n ? shown(from) : 0;
    const t1 = n + 1 < starts.length ? shown(to) : total;
    const a0 = sound;
    while (a && sound < a.count && (n + 1 === starts.length || (a.dts[sound] - a.skip) / a.timescale < t1)) sound++;
    pieces.push({ video: [from, to], sound: [a0, sound], time: t0, length: t1 - t0 });
  }
  return { video: v, sound: a, pieces, total };
}

/**
 * The parts of the film that piece n needs, in file order: [from, to, place in the piece]. Picture and sound lie in
 * turns in the file and never end at the same byte, so what belongs to the neighbours is left out of the piece.
 */
export function pieceParts(index, n) {
  const piece = index.pieces[n];
  if (piece.parts) return piece;
  const runs = [];
  const add = (t, [from, to], kind) => {
    for (let i = from; i < to;) {
      let j = i + 1;
      while (j < to && t.offset[j] === t.offset[j - 1] + t.size[j - 1]) j++;
      runs.push({ kind, from: i, to: j, lo: t.offset[i], hi: t.offset[j - 1] + t.size[j - 1] });
      i = j;
    }
  };
  add(index.video, piece.video, "video");
  if (index.sound) add(index.sound, piece.sound, "sound");
  runs.sort((x, y) => x.lo - y.lo);
  let at = 0;
  const parts = [];
  for (const r of runs) {
    r.at = at;
    if (parts.length && parts.at(-1)[1] === r.lo) parts.at(-1)[1] = r.hi;
    else parts.push([r.lo, r.hi, at]);
    at += r.hi - r.lo;
  }
  return Object.assign(piece, { runs, parts, lo: runs[0].lo, hi: Math.max(...runs.map((r) => r.hi)), bytes: at });
}

/** Lets only the wanted parts of a stream that starts at byte lo through. */
function onlyParts({ parts, lo }) {
  let p = lo;
  let k = 0;
  return new TransformStream({
    transform(chunk, c) {
      const end = p + chunk.length;
      while (k < parts.length && parts[k][0] < end) {
        const from = Math.max(parts[k][0], p);
        const to = Math.min(parts[k][1], end);
        if (to > from) c.enqueue(chunk.subarray(from - p, to - p));
        if (parts[k][1] > end) break;
        k++;
      }
      p = end;
    },
  });
}

// ---------- Writing the pieces ----------

const text = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const num = (...v) => { const b = new DataView(new ArrayBuffer(v.length * 4)); v.forEach((x, i) => b.setUint32(i * 4, x >>> 0)); return new Uint8Array(b.buffer); };
function join(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const box = (type, ...parts) => { const body = join(parts); return join([num(body.length + 8), text(type), body]); };

/** The header a player needs once per quality: the tracks, without a list of frames. */
export function initPiece(index) {
  const tracks = [index.video, index.sound].filter(Boolean);
  const trak = (t) => box("trak", t.raw.tkhd, box("mdia", t.raw.mdhd, t.raw.hdlr, box("minf", t.raw.xmhd, t.raw.dinf,
    box("stbl", t.raw.stsd, box("stts", num(0, 0)), box("stsc", num(0, 0)), box("stsz", num(0, 0, 0)), box("stco", num(0, 0))))));
  const ms = Math.round(index.total * 1000);
  const mvhd = box("mvhd", num(0, 0, 0, 1000, ms, 0x00010000, 0x01000000, 0, 0, 0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000, 0, 0, 0, 0, 0, 0, 99));
  return join([
    box("ftyp", text("iso5"), num(512), text("iso5iso6mp41")),
    box("moov", mvhd, ...tracks.map(trak), box("mvex", box("mehd", num(0, ms)),
      ...tracks.map((t) => box("trex", num(0, t.id, 1, 0, 0, t.kind === "soun" ? 0x02000000 : 0x01010000))))),
  ]);
}

/** Piece n's own header (moof and the start of mdat); the film's own bytes (pieceParts) follow it unchanged. */
export function pieceHead(index, n) {
  const piece = pieceParts(index, n);
  const build = (base) => {
    const traf = (t, first, kind) => {
      const video = kind === "video";
      const runs = [];
      for (const { from: i, to: j, at: place } of piece.runs.filter((r) => r.kind === kind)) {
        const cols = video ? 4 : 2;
        const list = new DataView(new ArrayBuffer((j - i) * cols * 4));
        for (let k = i, p = 0; k < j; k++, p += cols * 4) {
          list.setUint32(p, t.dts[k + 1] - t.dts[k]);
          list.setUint32(p + 4, t.size[k]);
          if (!video) continue;
          list.setUint32(p + 8, t.isKey.has(k) ? 0x02000000 : 0x01010000);
          list.setInt32(p + 12, t.cts[k] - t.skip);
        }
        runs.push(box("trun", num(video ? 0x01000f01 : 0x00000301, j - i, base + place), new Uint8Array(list.buffer)));
      }
      const at = t.dts[first] - (video ? 0 : t.skip);
      return box("traf", box("tfhd", num(0x00020000, t.id)), box("tfdt", num(0x01000000, Math.floor(at / 2 ** 32), at % 2 ** 32)), ...runs);
    };
    index.video.isKey ||= new Set(index.video.keys);
    return box("moof", box("mfhd", num(0, n + 1)), traf(index.video, piece.video[0], "video"),
      ...(index.sound && piece.sound[1] > piece.sound[0] ? [traf(index.sound, piece.sound[0], "sound")] : []));
  };
  const moof = build(build(0).length + 8);
  return join([moof, num(piece.bytes + 8), text("mdat")]);
}

export function levelList(index) {
  const longest = Math.ceil(Math.max(...index.pieces.map((p) => p.length)));
  return ["#EXTM3U", "#EXT-X-VERSION:7", `#EXT-X-TARGETDURATION:${longest}`, "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS", `#EXT-X-MAP:URI="init.mp4"`,
    ...index.pieces.flatMap((p, n) => [`#EXTINF:${p.length.toFixed(5)},`, `${n}.m4s`]), "#EXT-X-ENDLIST", ""].join("\n");
}

export function masterList(levels) {
  return ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS", ...levels.flatMap(({ level, index }) => {
    const bits = index.pieces.map((_, n) => pieceParts(index, n).bytes * 8);
    const peak = Math.ceil(Math.max(...bits.map((b, n) => b / index.pieces[n].length)));
    const mean = Math.ceil(bits.reduce((s, b) => s + b, 0) / index.total);
    const { video: v, sound: a } = index;
    return [`#EXT-X-STREAM-INF:BANDWIDTH=${peak},AVERAGE-BANDWIDTH=${mean},CODECS="${v.codec}${a ? `,${a.codec}` : ""}",RESOLUTION=${v.width}x${v.height},FRAME-RATE=${(v.count / index.total).toFixed(3)}`,
      `${level}/index.m3u8`];
  }), ""].join("\n");
}

// ---------- Serving them ----------

const fileMemo = new Map(); // "<story>/<size>" -> { files: { 1080: { id, size }, … }, until }
/** The Drive files of this film, by quality. A film that was made again since has another size and is not found. */
async function filmFiles(env, id, size) {
  const memo = `${id}/${size}`;
  const hit = fileMemo.get(memo);
  if (hit && hit.until > Date.now()) return hit.files;
  const keys = LEVELS.map((l) => levelKey(id, l, size));
  const { results } = await env.DB.prepare("SELECT key, file_id, size FROM drive_files WHERE key IN (?, ?, ?)").bind(...keys).all();
  const files = {};
  for (const r of results) files[LEVELS[keys.indexOf(r.key)]] = { id: r.file_id, size: r.size };
  if (files[1080]?.size !== size) throw httpError(404, "This film was made again.");
  if (fileMemo.size > 1000) fileMemo.clear();
  fileMemo.set(memo, { files, until: Date.now() + (Object.keys(files).length === LEVELS.length ? 30 : 2) * 60e3 });
  return files;
}

const edge = () => (typeof caches !== "undefined" ? caches.default : null);
const edgeKey = (id, size, level, what) => new Request(`https://edge.kahanitv/hls1/${id}/${size}/${level}/${what}`);
const keep = { "content-type": "application/octet-stream", "cache-control": "public, max-age=2592000" };

const indexMemo = new Map(); // "<Drive file>" -> the index, read once per isolate
async function filmIndex(env, id, size, level, file, ctx) {
  const hit = indexMemo.get(file.id);
  if (hit) return hit;
  const cache = edge();
  const at = edgeKey(id, size, level, `${file.size}-head`);
  const kept = await cache?.match(at);
  let head = kept ? new Uint8Array(await kept.arrayBuffer()) : null;
  if (!head) {
    const first = new Uint8Array(await (await driveRange(env, file.id, 0, Math.min(file.size, 384 * 1024) - 1)).arrayBuffer());
    const end = headLength(first);
    if (!end || end > 8e6) throw httpError(404, "This film can't be sent in pieces.");
    head = end <= first.length ? first.slice(0, end) : new Uint8Array(await (await driveRange(env, file.id, 0, end - 1)).arrayBuffer());
    if (cache) ctx.waitUntil(cache.put(at, new Response(head, { headers: keep })).catch(() => null));
  }
  let index;
  try { index = readIndex(head); } catch { throw httpError(404, "This film can't be sent in pieces."); }
  if (indexMemo.size > 60) indexMemo.clear();
  indexMemo.set(file.id, index);
  return index;
}

const fetching = new Map(); // pieces on their way to the edge -> since when
/** Fetches piece n from Drive into the edge cache, unless it is there or on its way. */
async function fetchAhead(env, id, size, level, file, index, n) {
  const cache = edge();
  if (!cache || n >= index.pieces.length) return;
  const at = edgeKey(id, size, level, n);
  if (fetching.get(at.url) > Date.now() - 20e3) return;
  if (fetching.size > 500) fetching.clear();
  fetching.set(at.url, Date.now());
  try {
    if (!(await cache.match(at))) await bringPiece(env, cache, at, file, index, n);
  } finally { fetching.delete(at.url); }
}
async function bringPiece(env, cache, at, file, index, n) {
  const { lo, hi, parts } = pieceParts(index, n);
  const body = new Uint8Array(await (await driveRange(env, file.id, lo, hi - 1)).arrayBuffer());
  if (body.length !== hi - lo) return;
  await cache.put(at, new Response(join([pieceHead(index, n), ...parts.map(([a, b]) => body.subarray(a - lo, b - lo))]), { headers: keep }));
}

/** GET /media/<story>/hls/… (who may watch is checked before, in index.js). start: the quality the player will ask for first. */
export async function serveHls(env, key, ctx, start = 0) {
  const m = HLS_PATH.exec(key);
  const [, id, sizeText, master, levelText, list, init, piece] = m;
  const size = Number(sizeText);
  const files = await filmFiles(env, id, size);
  const reply = (body, type, control = YEAR) => new Response(body, { headers: { "content-type": type, "cache-control": control } });
  if (master) {
    const levels = await Promise.all(LEVELS.filter((l) => files[l]).map(async (level) => ({ level, index: await filmIndex(env, id, size, level, files[level], ctx).catch(() => null) })));
    const good = levels.filter((l) => l.index);
    if (!good.length) throw httpError(404, "This film can't be sent in pieces.");
    // The first piece is readied while the player reads the lists.
    const first = good.find((l) => l.level === start) || good[0];
    ctx.waitUntil(fetchAhead(env, id, size, first.level, files[first.level], first.index, 0).catch(() => null));
    return reply(masterList(good), "application/vnd.apple.mpegurl", `private, max-age=${good.length === LEVELS.length ? 3600 : 120}`);
  }
  const level = Number(levelText);
  const file = files[level];
  if (!file) throw httpError(404, "Not in this quality.");
  const index = await filmIndex(env, id, size, level, file, ctx);
  if (list) return reply(levelList(index), "application/vnd.apple.mpegurl");
  if (init) return reply(initPiece(index), "video/mp4");
  const n = Number(piece);
  if (n >= index.pieces.length) throw httpError(404, "No such piece.");
  for (let k = 1; k <= AHEAD; k++) ctx.waitUntil(fetchAhead(env, id, size, level, file, index, n + k).catch(() => null));
  const cache = edge();
  const at = edgeKey(id, size, level, n);
  const kept = await cache?.match(at);
  if (kept) return reply(kept.body, "video/iso.segment");
  // Not at the edge yet: the viewer gets the bytes while Drive is still sending, and a second copy fills the edge.
  const cutOut = pieceParts(index, n);
  const head = pieceHead(index, n);
  const drive = await driveRange(env, file.id, cutOut.lo, cutOut.hi - 1);
  const length = head.length + cutOut.bytes;
  const pipe = typeof FixedLengthStream !== "undefined" ? new FixedLengthStream(length) : new TransformStream();
  const w = pipe.writable.getWriter();
  ctx.waitUntil((async () => {
    await w.write(head);
    w.releaseLock();
    await drive.body.pipeThrough(onlyParts(cutOut)).pipeTo(pipe.writable);
  })().catch(() => null));
  if (!cache) return reply(pipe.readable, "video/iso.segment");
  const [live, copy] = pipe.readable.tee();
  ctx.waitUntil(new Response(copy).arrayBuffer().then((b) => (b.byteLength === length ? cache.put(at, new Response(b, { headers: keep })) : null)).catch(() => null));
  const res = reply(live, "video/iso.segment");
  res.headers.set("content-length", String(length));
  return res;
}
