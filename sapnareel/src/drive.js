// Google Drive: story media storage + daily database backup, in the admin's own Drive.
//
// Setup (once): a Google Cloud OAuth client (Web) with the redirect URI
//   https://<your-app>/api/admin/drive/callback
// and the secrets GDRIVE_CLIENT_ID + GDRIVE_CLIENT_SECRET (the same client and names as SmartTrader ERP;
// GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET work too). Then an admin clicks
// "Connect Google Drive" on #/admin. Scope `drive.file`: the app sees only the files it made.
//
// Once connected:
//   - new pictures / narration are uploaded to Drive (folder "KahaniTV/media") and served through
//     this Worker; Cloudflare's edge cache keeps a copy, so Drive is read about once per file per region.
//   - story videos (recorded in the browser) are uploaded to the same folder in chunks;
//   - files saved before Drive was connected are moved in ("Move to Drive" on #/admin, and a few
//     every day from the cron);
//   - every day (cron in wrangler.jsonc) the database is saved as JSON to "KahaniTV/backups"
//     (the last 30 are kept). "Back up now" on #/admin does the same.
// The refresh token is stored in D1, encrypted with a key derived from SESSION_SECRET.

import { json, httpError, readJson, isMock, randomHex, hmacHex, sameText, keyRange } from "./util.js";
import { requireUser, isAdmin } from "./auth.js";

const SCOPE = "https://www.googleapis.com/auth/drive.file";
const BACKUPS_KEPT = 30;
const BACKUP_EVERY_MS = 20 * 3600e3;
const TOKEN_KEY = "drive_refresh_token";
const ACCESS_KEY = "drive_access_token"; // the current one-hour token, encrypted like the one above
const STATE_TTL_MS = 10 * 60e3;
// Tables saved in the daily backup (media bytes are not: they are in Drive or R2 already).
const BACKUP_TABLES = ["users", "payments", "subscriptions", "stories", "scenes", "drive_files"];

// Google endpoints. In test mode (MOCK_AI=1) GOOGLE_TEST_BASE can point them at a fake server.
function g(env) {
  const base = isMock(env) && env.GOOGLE_TEST_BASE ? env.GOOGLE_TEST_BASE : null;
  return {
    auth: base ? `${base}/auth` : "https://accounts.google.com/o/oauth2/v2/auth",
    token: base ? `${base}/token` : "https://oauth2.googleapis.com/token",
    revoke: base ? `${base}/revoke` : "https://oauth2.googleapis.com/revoke",
    api: base ? `${base}/drive/v3` : "https://www.googleapis.com/drive/v3",
    upload: base ? `${base}/upload/drive/v3` : "https://www.googleapis.com/upload/drive/v3",
  };
}

const clientId = (env) => env.GDRIVE_CLIENT_ID || env.GOOGLE_CLIENT_ID;
const clientSecret = (env) => env.GDRIVE_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET;

export const driveConfigured = (env) => !!(clientId(env) && clientSecret(env) && env.SESSION_SECRET);

// ---------- Admin routes ----------

export async function routeDrive(request, env, path, ctx) {
  const m = request.method;
  if (m === "GET" && path === "/api/admin/drive/callback") return callback(request, env);
  const user = await requireUser(env, request);
  if (!isAdmin(env, user)) throw httpError(403, "Admins only.");
  if (m === "GET" && path === "/api/admin/drive") return json(await status(env));
  if (m === "GET" && path === "/api/admin/drive/connect") return connect(request, env, user);
  if (m === "POST" && path === "/api/admin/drive/backup") return json(await backup(env, { force: true }));
  if (m === "POST" && path === "/api/admin/drive/disconnect") return disconnect(env);
  if (m === "GET" && path === "/api/admin/drive/imports") {
    const { results } = await env.DB.prepare(
      "SELECT i.story_id, s.title FROM video_imports i JOIN stories s ON s.id = i.story_id ORDER BY s.series_id, s.episode").all();
    return json({ imports: results });
  }
  if (m === "POST" && path === "/api/admin/drive/import-video") {
    const { importVideoStep } = await import("./video.js");
    return json(await importVideoStep(env, (await readJson(request)).story_id));
  }
  if (m === "POST" && path === "/api/admin/drive/move") return json(await moveMediaToDrive(env, 25));
  if (m === "GET" && path === "/api/admin/drive/videos-missing") {
    const { results } = await env.DB.prepare(
      "SELECT id, title FROM stories WHERE status = 'ready' AND video_key IS NULL ORDER BY created_at DESC LIMIT 100").all();
    return json({ stories: results });
  }
  throw httpError(404, "Not found");
}

async function status(env) {
  const s = await getSettings(env, ["drive_email", "drive_root", "drive_last_backup", "drive_last_error", "drive_last_backup_file"]);
  const connected = !!(await getSetting(env, TOKEN_KEY));
  const files = connected
    ? await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM drive_files").first()
    : { n: 0, bytes: 0 };
  const local = await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first();
  const noVideo = await env.DB.prepare("SELECT COUNT(*) AS n FROM stories WHERE status = 'ready' AND video_key IS NULL").first();
  return {
    configured: driveConfigured(env),
    connected,
    email: s.drive_email || null,
    folder_url: s.drive_root ? `https://drive.google.com/drive/folders/${s.drive_root}` : null,
    last_backup: Number(s.drive_last_backup) || null,
    last_backup_file: s.drive_last_backup_file || null,
    last_error: s.drive_last_error || null,
    media_files: files.n,
    media_bytes: files.bytes,
    not_in_drive: local.n,
    stories_without_video: noVideo.n,
  };
}

async function connect(request, env, user) {
  if (!driveConfigured(env)) throw httpError(503, "Add GDRIVE_CLIENT_ID and GDRIVE_CLIENT_SECRET first (see README).");
  const payload = `${user.id}.${Date.now() + STATE_TTL_MS}.${randomHex(8)}`;
  const state = `${payload}.${await hmacHex(env.SESSION_SECRET, `drive-state:${payload}`)}`;
  const q = new URLSearchParams({
    client_id: clientId(env),
    redirect_uri: redirectUri(request),
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return Response.redirect(`${g(env).auth}?${q}`, 302);
}

async function callback(request, env) {
  const url = new URL(request.url);
  // Back to #/admin/<message>; the dashboard shows the message.
  const back = (msg) => Response.redirect(`${url.origin}/#/admin/${encodeURIComponent(msg)}`, 302);
  if (url.searchParams.get("error")) return back(`Google said: ${url.searchParams.get("error")}`);
  const user = await requireUser(env, request).catch(() => null);
  if (!user || !isAdmin(env, user)) return back("Log in as an admin, then connect again.");
  const [uid, exp, nonce, sig] = String(url.searchParams.get("state") || "").split(".");
  const payload = `${uid}.${exp}.${nonce}`;
  if (!sig || !sameText(await hmacHex(env.SESSION_SECRET, `drive-state:${payload}`), sig) || Number(uid) !== user.id || Number(exp) < Date.now()) {
    return back("The link expired. Please connect again.");
  }
  const tok = await tokenRequest(env, {
    grant_type: "authorization_code",
    code: String(url.searchParams.get("code") || ""),
    redirect_uri: redirectUri(request),
  });
  if (!tok.refresh_token) return back("Google did not give a refresh token. Remove this app from your Google account's third-party access and connect again.");
  await setSetting(env, TOKEN_KEY, await encrypt(env, tok.refresh_token));
  await rememberToken(env, tok);

  try {
    const about = await driveJson(env, "GET", "/about?fields=user(emailAddress)");
    await setSetting(env, "drive_email", about.user?.emailAddress || "");
    // Folders: KahaniTV/{media,backups}. A new connection makes new folders (drive.file cannot see old ones).
    const root = await createFolder(env, "KahaniTV", null);
    const media = await createFolder(env, "media", root);
    const backups = await createFolder(env, "backups", root);
    await setSettings(env, { drive_root: root, drive_media: media, drive_backups: backups, drive_last_error: "" });
  } catch (err) {
    return back(`Connected, but setting up folders failed: ${err.message}`);
  }
  return back("connected");
}

async function disconnect(env) {
  const enc = await getSetting(env, TOKEN_KEY);
  if (enc) {
    const token = await decrypt(env, enc).catch(() => null);
    if (token) await fetch(`${g(env).revoke}?token=${encodeURIComponent(token)}`, { method: "POST" }).catch(() => null);
  }
  await env.DB.prepare("DELETE FROM settings WHERE k IN (?, ?, ?, ?, ?, ?, ?)")
    .bind(TOKEN_KEY, ACCESS_KEY, "drive_email", "drive_root", "drive_media", "drive_backups", "drive_last_error").run();
  cachedToken = null;
  // drive_files stays: the files are still in Drive, and reconnecting the same account serves them again.
  return json({ ok: true });
}

function redirectUri(request) {
  return `${new URL(request.url).origin}/api/admin/drive/callback`;
}

// ---------- Media ----------

/** Is Drive connected for new uploads? */
export async function driveReady(env) {
  return driveConfigured(env) && !!(await getSetting(env, "drive_media")) && !!(await getSetting(env, TOKEN_KEY));
}

/** Uploads one media file to Drive and remembers its file id under `key`. */
export async function drivePut(env, key, bytes, type) {
  const folder = await getSetting(env, "drive_media");
  const old = await env.DB.prepare("SELECT file_id FROM drive_files WHERE key = ?").bind(key).first();
  const file = await uploadFile(env, { name: key.replace(/\//g, "_"), parents: [folder] }, bytes, type);
  await env.DB.prepare(
    `INSERT INTO drive_files (key, file_id, type, size, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET file_id = excluded.file_id, type = excluded.type, size = excluded.size, created_at = excluded.created_at`
  ).bind(key, file.id, type, bytes.byteLength, Date.now()).run();
  if (old && old.file_id !== file.id) await driveFetch(env, "DELETE", `${g(env).api}/files/${old.file_id}`).catch(() => null);
}

/** The Drive copy of `key`, as a full 200 response, or null when it is not in Drive. */
export async function driveGet(env, key) {
  const row = await env.DB.prepare("SELECT file_id, type FROM drive_files WHERE key = ?").bind(key).first();
  if (!row) return null;
  const res = await driveFetch(env, "GET", `${g(env).api}/files/${row.file_id}?alt=media`);
  if (res.status === 404) return null;
  if (!res.ok) throw httpError(502, "Could not load this file from Google Drive.");
  return new Response(res.body, {
    status: 200,
    headers: {
      "content-type": row.type,
      "cache-control": "public, max-age=31536000, immutable",
      ...(res.headers.get("content-length") ? { "content-length": res.headers.get("content-length") } : {}),
    },
  });
}

/** Removes Drive copies of every key starting with `prefix`. */
export async function driveDeletePrefix(env, prefix) {
  const { results } = await env.DB.prepare("SELECT key, file_id FROM drive_files WHERE key >= ? AND key < ?")
    .bind(...keyRange(prefix)).all();
  if (!results.length) return;
  if (await getSetting(env, TOKEN_KEY)) {
    await Promise.all(results.map((r) => driveFetch(env, "DELETE", `${g(env).api}/files/${r.file_id}`).catch(() => null)));
  }
  await env.DB.prepare("DELETE FROM drive_files WHERE key >= ? AND key < ?").bind(...keyRange(prefix)).run();
}

// ---------- Backup ----------

/** Saves the database as JSON to Drive. Runs daily from the cron, or now with force. */
export async function backup(env, { force = false } = {}) {
  if (!driveConfigured(env) || !(await getSetting(env, TOKEN_KEY))) {
    if (force) throw httpError(400, "Connect Google Drive first.");
    return { skipped: "not connected" };
  }
  const last = Number(await getSetting(env, "drive_last_backup")) || 0;
  if (!force && Date.now() - last < BACKUP_EVERY_MS) return { skipped: "recent" };
  try {
    const folder = await getSetting(env, "drive_backups");
    const data = { app: "sapnareel", made_at: new Date().toISOString(), tables: {} };
    const results = await env.DB.batch(BACKUP_TABLES.map((t) => env.DB.prepare(`SELECT * FROM ${t}`)));
    BACKUP_TABLES.forEach((t, i) => (data.tables[t] = results[i].results));
    const name = `sapnareel-db-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
    await uploadFile(env, { name, parents: [folder] }, new TextEncoder().encode(JSON.stringify(data)), "application/json");
    await setSettings(env, { drive_last_backup: String(Date.now()), drive_last_backup_file: name, drive_last_error: "" });

    // Keep the newest BACKUPS_KEPT.
    const q = encodeURIComponent(`'${folder}' in parents and trashed = false`);
    const list = await driveJson(env, "GET", `/files?q=${q}&orderBy=createdTime desc&pageSize=100&fields=files(id,name)`);
    const old = (list.files || []).filter((f) => f.name.startsWith("sapnareel-db-")).slice(BACKUPS_KEPT);
    await Promise.all(old.map((f) => driveFetch(env, "DELETE", `${g(env).api}/files/${f.id}`).catch(() => null)));
    return { ok: true, file: name, removed_old: old.length };
  } catch (err) {
    await setSetting(env, "drive_last_error", `${new Date().toISOString()}: ${err.message}`.slice(0, 300));
    if (force) throw err;
    return { error: err.message };
  }
}

// ---------- Google API helpers ----------

let cachedToken = null; // { value, until } — per Worker instance

async function accessToken(env, fresh = false) {
  if (!fresh && cachedToken && cachedToken.until > Date.now()) return cachedToken.value;
  const set = await getSettings(env, [TOKEN_KEY, ACCESS_KEY]);
  if (!set[TOKEN_KEY]) throw httpError(400, "Google Drive is not connected.");
  // A new Worker instance uses the token another one fetched this hour: a video starts one Google call sooner.
  if (!fresh && set[ACCESS_KEY]) {
    const kept = await decrypt(env, set[ACCESS_KEY]).then(JSON.parse).catch(() => null);
    if (kept?.until > Date.now()) {
      cachedToken = kept;
      return kept.value;
    }
  }
  const tok = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: await decrypt(env, set[TOKEN_KEY]) });
  await rememberToken(env, tok);
  return tok.access_token;
}

async function rememberToken(env, tok) {
  cachedToken = { value: tok.access_token, until: Date.now() + (tok.expires_in - 120) * 1000 };
  await setSetting(env, ACCESS_KEY, await encrypt(env, JSON.stringify(cachedToken))).catch(() => {}); // only a shortcut
}

async function tokenRequest(env, params) {
  let res;
  try {
    res = await fetch(g(env).token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId(env), client_secret: clientSecret(env), ...params }),
    });
  } catch {
    throw httpError(502, "Could not reach Google.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    if (data.error === "invalid_grant") {
      await setSetting(env, "drive_last_error", "Google access was removed or expired. Connect Google Drive again.");
    }
    throw httpError(502, `Google sign-in failed (${data.error || res.status}).`);
  }
  return data;
}

/** fetch with the access token; on 401 gets a fresh token and tries once more. */
async function driveFetch(env, method, url, init = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(env, attempt > 0);
    let res;
    try {
      res = await fetch(url, { ...init, method, headers: { ...(init.headers || {}), authorization: `Bearer ${token}` } });
    } catch {
      throw httpError(502, "Could not reach Google Drive.");
    }
    if (res.status !== 401 || attempt > 0) return res;
  }
}

async function driveJson(env, method, path, body) {
  const res = await driveFetch(env, method, `${g(env).api}${path}`, body === undefined ? {} : {
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw httpError(502, `Google Drive error ${res.status}: ${data.error?.message || "unknown"}`);
  return data;
}

async function createFolder(env, name, parent) {
  const meta = { name, mimeType: "application/vnd.google-apps.folder", ...(parent ? { parents: [parent] } : {}) };
  return (await driveJson(env, "POST", "/files?fields=id", meta)).id;
}

async function uploadFile(env, meta, bytes, type) {
  const boundary = `sapnareel${randomHex(8)}`;
  const body = new Blob([
    `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
    `--${boundary}\r\ncontent-type: ${type}\r\n\r\n`,
    bytes,
    `\r\n--${boundary}--`,
  ]);
  const res = await driveFetch(env, "POST", `${g(env).upload}/files?uploadType=multipart&fields=id`, {
    headers: { "content-type": `multipart/related; boundary=${boundary}` },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) throw httpError(502, `Upload to Google Drive failed (${res.status}): ${String(data.error?.message || "").slice(0, 160)}`);
  return data;
}

// ---------- Settings + encryption ----------

async function getSetting(env, k) {
  return (await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(k).first())?.v ?? null;
}

async function getSettings(env, keys) {
  const { results } = await env.DB.prepare(`SELECT k, v FROM settings WHERE k IN (${keys.map(() => "?").join(",")})`).bind(...keys).all();
  return Object.fromEntries(results.map((r) => [r.k, r.v]));
}

async function setSetting(env, k, v) {
  await env.DB.prepare("INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(k, v).run();
}

async function setSettings(env, obj) {
  await env.DB.batch(Object.entries(obj).map(([k, v]) =>
    env.DB.prepare("INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(k, v)));
}

async function aesKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`sapnareel-drive:${env.SESSION_SECRET}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encrypt(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), new TextEncoder().encode(text)));
  const all = new Uint8Array(iv.length + ct.length);
  all.set(iv);
  all.set(ct, iv.length);
  return btoa(String.fromCharCode(...all));
}

export async function decrypt(env, b64) {
  const all = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, await aesKey(env), all.slice(12));
  return new TextDecoder().decode(pt);
}

// ---------- Story videos (big files, uploaded in chunks) ----------
//
// The browser records the story as a video and sends it in chunks (each a multiple of 256 KiB)
// to the Worker, which passes them on to a Drive "resumable upload" session. The session URL
// stays on the server.

export const VIDEO_MAX_BYTES = 300 * 1024 * 1024;

/** Starts a Drive upload session for `key`; returns its URL. */
export async function driveStartUpload(env, key, type, size) {
  const folder = await getSetting(env, "drive_media");
  const res = await driveFetch(env, "POST", `${g(env).upload}/files?uploadType=resumable&fields=id,size,mimeType,parents`, {
    headers: {
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": type,
      "x-upload-content-length": String(size),
    },
    body: JSON.stringify({ name: key.replace(/\//g, "_"), parents: [folder], mimeType: type }),
  });
  const url = res.headers.get("location");
  if (!res.ok || !url) throw httpError(502, `Could not start the upload to Google Drive (${res.status}).`);
  return url;
}

/**
 * Sends one chunk. Returns { done: false, next } while more is expected, or
 * { done: true, file } with the Drive file once the last byte is in.
 */
export async function driveUploadChunk(env, sessionUrl, bytes, start, total) {
  const end = start + bytes.byteLength - 1;
  const res = await driveFetch(env, "PUT", sessionUrl, {
    headers: { "content-range": `bytes ${start}-${end}/${total}` },
    body: bytes,
  });
  if (res.status === 308) {
    const got = /bytes=0-(\d+)/.exec(res.headers.get("range") || "");
    return { done: false, next: got ? Number(got[1]) + 1 : 0 };
  }
  const text = await res.text().catch(() => "");
  let data = {}; try { data = JSON.parse(text); } catch {}
  if (!res.ok || !data.id) throw httpError(502, `Upload to Google Drive failed (${res.status}): ${String(data.error?.message || text).slice(0, 160)}`);
  return { done: true, file: data };
}

/** Records an uploaded Drive file as `key` (replacing an older one). */
export async function driveRemember(env, key, fileId, type, size) {
  const old = await env.DB.prepare("SELECT file_id FROM drive_files WHERE key = ?").bind(key).first();
  await env.DB.prepare(
    `INSERT INTO drive_files (key, file_id, type, size, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET file_id = excluded.file_id, type = excluded.type, size = excluded.size, created_at = excluded.created_at`
  ).bind(key, fileId, type, size, Date.now()).run();
  if (old && old.file_id !== fileId) await driveFetch(env, "DELETE", `${g(env).api}/files/${old.file_id}`).catch(() => null);
}

/** Bytes used in this Google account, and how many it may use (null: no limit). */
export async function driveRoom(env) {
  const { storageQuota: q = {} } = await driveJson(env, "GET", "/about?fields=storageQuota");
  return { used: Number(q.usage) || 0, limit: q.limit ? Number(q.limit) : null };
}

/** Streams `key` from Drive, passing a byte range through (video seeking); null when not in Drive. */
export async function driveStream(env, key, range) {
  const row = await env.DB.prepare("SELECT file_id, type, size FROM drive_files WHERE key = ?").bind(key).first();
  if (!row) return null;
  const res = await driveFetch(env, "GET", `${g(env).api}/files/${row.file_id}?alt=media`, range ? { headers: { range } } : {});
  if (res.status === 404) return null;
  if (res.status === 416) {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${row.size}` } });
  }
  if (!res.ok) throw httpError(502, "Could not load this video from Google Drive.");
  const headers = new Headers({
    "content-type": row.type,
    "accept-ranges": "bytes",
    "cache-control": "public, max-age=86400",
  });
  for (const h of ["content-length", "content-range"]) if (res.headers.get(h)) headers.set(h, res.headers.get(h));
  return new Response(res.body, { status: res.status === 206 ? 206 : 200, headers });
}

/** Bytes from..to (inclusive) of a Drive file, by its file id (src/hls.js). */
export async function driveRange(env, fileId, from, to) {
  const res = await driveFetch(env, "GET", `${g(env).api}/files/${fileId}?alt=media`, { headers: { range: `bytes=${from}-${to}` } });
  if (res.status !== 206 || !res.body) throw httpError(res.status === 404 ? 404 : 502, "Could not load this video from Google Drive.");
  return res;
}

// ---------- Moving older files into Drive ----------

/** Moves up to `limit` files from the D1 `media` table into Drive. Returns { moved, left }. */
export async function moveMediaToDrive(env, limit = 25) {
  if (!(await driveReady(env))) return { moved: 0, left: null, skipped: "Drive is not connected" };
  const { results } = await env.DB.prepare("SELECT key, type, data FROM media ORDER BY created_at LIMIT ?").bind(limit).all();
  let moved = 0;
  for (const row of results) {
    await drivePut(env, row.key, new Uint8Array(row.data), row.type);
    await env.DB.prepare("DELETE FROM media WHERE key = ?").bind(row.key).run();
    moved++;
  }
  const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first();
  return { moved, left: n };
}

/** A file the studio uploaded itself: its Drive info when it is in our media folder with this size, else null. */
export async function driveCheckUpload(env, fileId, size) {
  const res = await driveFetch(env, "GET", `${g(env).api}/files/${encodeURIComponent(fileId)}?fields=id,size,parents`);
  if (!res.ok) return null;
  const info = await res.json();
  const folder = await getSetting(env, "drive_media");
  return Number(info.size) === size && (info.parents || []).includes(folder) ? info : null;
}
