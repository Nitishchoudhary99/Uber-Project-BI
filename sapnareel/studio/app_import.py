#!/usr/bin/env python3
"""Puts a studio series into the KahaniTV app as a series of stories.

  CF_ACCOUNT_ID=... CF_API_TOKEN=... python3 app_import.py series/109vi-seedhi.json 1 2 3 \
      --owner 2 --video

For each episode: a story row (series_id = episode 1's id), its scenes with a light WebP picture and
Opus narration saved in the app's media table (plus a small cover copy, <cover>-s.webp, for posters), and, with --video, the episode film (.state/<slug>-episode-N.mp4,
made smaller) in 512 KiB pieces in video_parts, so the admin page's "Import studio videos" button moves it into Google Drive.
Running it again for an episode updates that episode (same story id), so a re-made video can be imported again.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
ACC = os.environ["CF_ACCOUNT_ID"]
TOKEN = os.environ["CF_API_TOKEN"]
PART = 512 * 1024
DB = os.environ.get("D1_DATABASE_ID", "3e5f25a3-3034-4fc0-baa1-a466f2b44432")


def q(sql, params=()):
    req = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{ACC}/d1/database/{DB}/query",
        data=json.dumps({"sql": sql, "params": list(params)}).encode(),
        headers={"authorization": f"Bearer {TOKEN}", "content-type": "application/json"},
    )
    for wait in (0, 20, 60, 120, 300, 300):
        time.sleep(wait)
        try:
            out = json.load(urllib.request.urlopen(req))
            break
        except urllib.error.HTTPError as err:  # 429: the Cloudflare API allows about 1200 calls per 5 minutes
            if err.code != 429:
                raise
    else:
        raise SystemExit("D1: too many requests; try again later")
    time.sleep(0.25)
    if not out.get("success"):
        raise SystemExit(f"D1: {out.get('errors')}")
    return out["result"][0]["results"]


THUMB_W = 360


def thumb_key(cover_key):
    return cover_key[:-len(".webp")] + "-s.webp"


def ff(*args):
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


def staged(data):
    """Sends bytes to D1 as hex text in pieces (a statement is at most 100 KB; joining BLOBs with || turns them
    into text and loses everything after a zero byte), and returns the SQL that turns them back into a BLOB."""
    q("CREATE TABLE IF NOT EXISTS import_staging (id INTEGER PRIMARY KEY CHECK (id = 1), hex TEXT NOT NULL)")
    q("INSERT OR REPLACE INTO import_staging (id, hex) VALUES (1, '')")
    for i in range(0, len(data), 40000):
        q("UPDATE import_staging SET hex = hex || ? WHERE id = 1", (data[i:i + 40000].hex(),))
    return "(SELECT unhex(hex) FROM import_staging WHERE id = 1)"


def put_media(key, path, type_):
    data = open(path, "rb").read()
    q(f"INSERT OR REPLACE INTO media (key, type, data, created_at) VALUES (?, ?, {staged(data)}, ?)", (key, type_, int(time.time() * 1000)))


def main():
    args = sys.argv[1:]
    file = args.pop(0)
    owner = int(args.pop(args.index("--owner") + 1)) if "--owner" in args else 2
    if "--owner" in args:
        args.remove("--owner")
    video = "--video" in args
    if video:
        args.remove("--video")
    cover_only = "--cover-only" in args
    if cover_only:
        args.remove("--cover-only")
    eps = [int(a) for a in args]
    series = json.load(open(file))
    slug = os.path.splitext(os.path.basename(file))[0]
    state = os.path.join(HERE, ".state")
    pics = os.path.join(os.path.dirname(os.path.abspath(file)), f"{slug}-pictures")
    ids_file = os.path.join(os.path.dirname(os.path.abspath(file)), f"{slug}-app.json")
    ids = json.load(open(ids_file)) if os.path.exists(ids_file) else {}
    now = int(time.time())
    tmp = tempfile.mkdtemp()
    if cover_only:
        # Just the poster as episode 1's cover, nothing else touched.
        sid = ids["1"]
        key = f"{sid}/poster-{uuid.uuid4().hex[:6]}.webp"
        ff("-i", os.path.join(pics, "poster.jpg"), "-vf", "scale=720:-2", "-q:v", "85", f"{tmp}/c.webp")
        ff("-i", os.path.join(pics, "poster.jpg"), "-vf", f"scale={THUMB_W}:-2", "-q:v", "75", f"{tmp}/t.webp")
        put_media(key, f"{tmp}/c.webp", "image/webp")
        put_media(thumb_key(key), f"{tmp}/t.webp", "image/webp")
        q("UPDATE stories SET cover_key = ? WHERE id = ?", (key, sid))
        print(f"poster: {key}")
        return
    for e in eps:
        ep = series["episodes"][e - 1]
        sid = ids.setdefault(str(e), str(uuid.uuid4()))
        series_id = ids.setdefault("1", str(uuid.uuid4()))
        scenes = []
        # New names on every import: media URLs are cached for good.
        tag = uuid.uuid4().hex[:6]
        q("DELETE FROM media WHERE key LIKE ?", (f"{sid}/%",))
        for i, sc in enumerate(ep["scenes"]):
            s = i + 1
            img_key = f"{sid}/{i}-{tag}.webp"
            aud_key = f"{sid}/{i}-{tag}.ogg"
            ff("-i", os.path.join(pics, f"e{e}-s{s}.jpg"), "-vf", "scale=720:-2", "-q:v", "85", f"{tmp}/p.webp")
            ff("-i", os.path.join(state, f"{slug}-e{e}-s{s}.wav"), "-ac", "1", "-c:a", "libopus", "-b:a", "48k", f"{tmp}/a.ogg")
            put_media(img_key, f"{tmp}/p.webp", "image/webp")
            put_media(aud_key, f"{tmp}/a.ogg", "audio/ogg")
            scenes.append((i, sc["narration"], sc["image_prompt"], sc.get("camera", "zoom-in"), img_key, aud_key))
        # Episode 1 of a series with a poster (film.mjs makes pictures/poster.jpg) shows the poster as its cover.
        cover_src, cover_key = os.path.join(pics, f"e{e}-s1.jpg"), scenes[0][4]
        if e == 1 and os.path.exists(os.path.join(pics, "poster.jpg")):
            cover_src, cover_key = os.path.join(pics, "poster.jpg"), f"{sid}/poster-{tag}.webp"
            ff("-i", cover_src, "-vf", "scale=720:-2", "-q:v", "85", f"{tmp}/c.webp")
            put_media(cover_key, f"{tmp}/c.webp", "image/webp")
        # A small copy of the cover for posters and episode lists (the app asks for <cover>-s.webp).
        ff("-i", cover_src, "-vf", f"scale={THUMB_W}:-2", "-q:v", "75", f"{tmp}/t.webp")
        put_media(thumb_key(cover_key), f"{tmp}/t.webp", "image/webp")
        q("DELETE FROM scenes WHERE story_id = ?", (sid,))
        q(
            """INSERT INTO stories (id, user_id, title, idea, style, lang, voice, mood, status, cover_key, series_id, episode, format, created_at)
               VALUES (?, ?, ?, ?, ?, ?, 'ai', ?, 'ready', ?, ?, ?, 'vertical', ?)
               ON CONFLICT (id) DO UPDATE SET title = excluded.title, cover_key = excluded.cover_key, mood = excluded.mood""",
            (sid, owner, ep["title"], series.get("description") or series["series"], series.get("style", ""), series.get("lang", "hi"),
             ep.get("mood", "mystery"), cover_key, series_id, e, now - e),
        )
        for row in scenes:
            q("INSERT INTO scenes (story_id, idx, narration, image_prompt, camera, image_key, audio_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
              (sid, *row))
        if video:
            ff("-i", os.path.join(state, f"{slug}-episode-{e}.mp4"), "-vf", "scale=720:-2", "-c:v", "libx264", "-preset", "medium",
               "-crf", "21", "-movflags", "+faststart", "-c:a", "aac", "-b:a", "128k", f"{tmp}/v.mp4")
            data = open(f"{tmp}/v.mp4", "rb").read()
            q("DELETE FROM video_parts WHERE story_id = ?", (sid,))
            for n in range(0, (len(data) + PART - 1) // PART):
                piece = data[n * PART:(n + 1) * PART]
                q(f"INSERT INTO video_parts (story_id, n, data) VALUES (?, ?, {staged(piece)})", (sid, n))
            q("INSERT OR REPLACE INTO video_imports (story_id, url) VALUES (?, 'd1:')", (sid,))
        json.dump(ids, open(ids_file, "w"), indent=1)
        print(f"episode {e}: story {sid}")


if __name__ == "__main__":
    main()
