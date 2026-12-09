#!/usr/bin/env python3
"""Puts a studio series into the KahaniTV app as a series of stories.

  CF_ACCOUNT_ID=... CF_API_TOKEN=... python3 app_import.py series/109vi-seedhi.json 1 2 3 \
      --owner 2 --video

For each episode: a story row (series_id = episode 1's id), its scenes with a light WebP picture and
Opus narration saved in the app's media table, and, with --video, the episode film (.state/<slug>-episode-N.mp4,
made smaller) in 1 MiB pieces in video_parts, so the admin page's "Import studio videos" button moves it into Google Drive.
Running it again for an episode updates that episode (same story id), so a re-made video can be imported again.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
ACC = os.environ["CF_ACCOUNT_ID"]
TOKEN = os.environ["CF_API_TOKEN"]
PART = 1024 * 1024
DB = os.environ.get("D1_DATABASE_ID", "3e5f25a3-3034-4fc0-baa1-a466f2b44432")


def q(sql, params=()):
    req = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{ACC}/d1/database/{DB}/query",
        data=json.dumps({"sql": sql, "params": list(params)}).encode(),
        headers={"authorization": f"Bearer {TOKEN}", "content-type": "application/json"},
    )
    out = json.load(urllib.request.urlopen(req))
    if not out.get("success"):
        raise SystemExit(f"D1: {out.get('errors')}")
    return out["result"][0]["results"]


def ff(*args):
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


def put_media(key, path, type_):
    data = open(path, "rb").read()
    # A D1 statement is at most 100 KB, so the file goes in as hex in pieces.
    q("INSERT OR REPLACE INTO media (key, type, data, created_at) VALUES (?, ?, X'', ?)", (key, type_, int(time.time() * 1000)))
    for i in range(0, len(data), 45000):
        q(f"UPDATE media SET data = data || X'{data[i:i + 45000].hex()}' WHERE key = ?", (key,))


def main():
    args = sys.argv[1:]
    file = args.pop(0)
    owner = int(args.pop(args.index("--owner") + 1)) if "--owner" in args else 2
    if "--owner" in args:
        args.remove("--owner")
    video = "--video" in args
    if video:
        args.remove("--video")
    eps = [int(a) for a in args]
    series = json.load(open(file))
    slug = os.path.splitext(os.path.basename(file))[0]
    state = os.path.join(HERE, ".state")
    pics = os.path.join(os.path.dirname(os.path.abspath(file)), f"{slug}-pictures")
    ids_file = os.path.join(os.path.dirname(os.path.abspath(file)), f"{slug}-app.json")
    ids = json.load(open(ids_file)) if os.path.exists(ids_file) else {}
    now = int(time.time())
    tmp = tempfile.mkdtemp()
    for e in eps:
        ep = series["episodes"][e - 1]
        sid = ids.setdefault(str(e), str(uuid.uuid4()))
        series_id = ids.setdefault("1", str(uuid.uuid4()))
        scenes = []
        for i, sc in enumerate(ep["scenes"]):
            s = i + 1
            img_key = f"{sid}/{i}-studio.webp"
            aud_key = f"{sid}/{i}-studio.ogg"
            ff("-i", os.path.join(pics, f"e{e}-s{s}.jpg"), "-vf", "scale=540:-2", "-q:v", "62", f"{tmp}/p.webp")
            ff("-i", os.path.join(state, f"{slug}-e{e}-s{s}.wav"), "-ac", "1", "-c:a", "libopus", "-b:a", "20k", f"{tmp}/a.ogg")
            put_media(img_key, f"{tmp}/p.webp", "image/webp")
            put_media(aud_key, f"{tmp}/a.ogg", "audio/ogg")
            scenes.append((i, sc["narration"], sc["image_prompt"], sc.get("camera", "zoom-in"), img_key, aud_key))
        q("DELETE FROM scenes WHERE story_id = ?", (sid,))
        q(
            """INSERT INTO stories (id, user_id, title, idea, style, lang, voice, mood, status, cover_key, series_id, episode, format, created_at)
               VALUES (?, ?, ?, ?, ?, ?, 'ai', ?, 'ready', ?, ?, ?, 'vertical', ?)
               ON CONFLICT (id) DO UPDATE SET title = excluded.title, cover_key = excluded.cover_key, mood = excluded.mood""",
            (sid, owner, ep["title"], series.get("description") or series["series"], series.get("style", ""), series.get("lang", "hi"),
             ep.get("mood", "mystery"), scenes[0][4], series_id, e, now - e),
        )
        for row in scenes:
            q("INSERT INTO scenes (story_id, idx, narration, image_prompt, camera, image_key, audio_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
              (sid, *row))
        if video:
            ff("-i", os.path.join(state, f"{slug}-episode-{e}.mp4"), "-vf", "scale=720:-2", "-c:v", "libx264", "-preset", "medium",
               "-crf", "26", "-movflags", "+faststart", "-c:a", "aac", "-b:a", "96k", f"{tmp}/v.mp4")
            data = open(f"{tmp}/v.mp4", "rb").read()
            q("DELETE FROM video_parts WHERE story_id = ?", (sid,))
            for n in range(0, (len(data) + PART - 1) // PART):
                piece = data[n * PART:(n + 1) * PART]
                q("INSERT INTO video_parts (story_id, n, data) VALUES (?, ?, X'')", (sid, n))
                for i in range(0, len(piece), 45000):
                    q(f"UPDATE video_parts SET data = data || X'{piece[i:i + 45000].hex()}' WHERE story_id = ? AND n = ?", (sid, n))
            q("INSERT OR REPLACE INTO video_imports (story_id, url) VALUES (?, 'd1:')", (sid,))
        json.dump(ids, open(ids_file, "w"), indent=1)
        print(f"episode {e}: story {sid}")


main()
