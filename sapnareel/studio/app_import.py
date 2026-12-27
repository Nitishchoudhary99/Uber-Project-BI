#!/usr/bin/env python3
"""Puts a studio series into the KahaniTV app as a series of stories.

  CF_ACCOUNT_ID=... CF_API_TOKEN=... python3 app_import.py series/109vi-seedhi.json 1 2 3 \
      --owner 2 --video

For each episode: a story row (series_id = episode 1's id), its scenes with a light WebP picture and
Opus narration saved in the app's media table (plus a small cover copy, <cover>-s.webp, for posters), and, with --video, the episode film (.state/<slug>-episode-N.mp4,
made smaller) in 512 KiB pieces in video_parts, so the admin page's "Import studio videos" button moves it into Google Drive.
Running it again for an episode updates that episode (same story id), so a re-made video can be imported again.
"""
import atexit, json, random
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

import light
import qc

HERE = os.path.dirname(os.path.abspath(__file__))
STATE_DIR = os.path.join(HERE, ".state")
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


def cover_scene(ep):
    """The episode's cover: its most striking picture with people, from the first two thirds (no spoilers)."""
    scenes = ep["scenes"][: max(1, (len(ep["scenes"]) * 2 + 2) // 3)]
    def score(i_sc):
        i, sc = i_sc
        p = sc.get("image_prompt", "").lower()
        return (bool(sc.get("refs")), any(w in p for w in ("close-up", "face", "eyes", "portrait")), -i)
    return max(enumerate(scenes), key=score)[0] + 1


# A cinematic finish for covers: a touch more contrast and colour, a soft vignette, a little sharpening.
COVER_VF = "scale=720:-2,eq=contrast=1.08:saturation=1.12:brightness=-0.01,vignette=PI/4.5,unsharp=5:5:0.5:5:5:0"


def crisp(pics, name):
    """The redrawn full-HD copy of a scene picture when the film was made from one (sharpen.py), else the painted one."""
    painted = os.path.join(pics, f"{name}.jpg")
    hd = os.path.join(STATE_DIR, f"{os.path.basename(pics).removesuffix('-pictures')}-{name}.hd.jpg")
    return hd if os.path.exists(hd) and os.path.getmtime(hd) >= os.path.getmtime(painted) else painted


def make_cover(series, e, pics, tmp, sid):
    """Uploads episode e's cover (the poster for episode 1 when there is one) and its thumbnail; returns the key."""
    poster = os.path.join(pics, "poster.jpg")
    if e == 1 and os.path.exists(poster):
        src, vf, key = poster, "scale=720:-2", f"{sid}/poster-{uuid.uuid4().hex[:6]}.webp"
    else:
        src, vf, key = crisp(pics, f"e{e}-s{cover_scene(series['episodes'][e - 1])}"), COVER_VF, f"{sid}/cover-{uuid.uuid4().hex[:6]}.webp"
    ff("-i", src, "-vf", vf, "-q:v", "85", f"{tmp}/c.webp")
    put_media(key, f"{tmp}/c.webp", "image/webp")
    ff("-i", f"{tmp}/c.webp", "-vf", f"scale={THUMB_W}:-2", "-q:v", "75", f"{tmp}/t.webp")
    put_media(thumb_key(key), f"{tmp}/t.webp", "image/webp")
    return key


def ff(*args):
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


STAGE_ID = random.randint(1, 2**31)
atexit.register(lambda: q("DELETE FROM import_stage WHERE id = ?", (STAGE_ID,)))


def staged(data):
    """Sends bytes to D1 as hex text in pieces (a statement is at most 100 KB; joining BLOBs with || turns them
    into text and loses everything after a zero byte), and returns the SQL that turns them back into a BLOB.
    Each run has its own staging row, so two imports at once cannot mix their bytes; the length is checked."""
    q("CREATE TABLE IF NOT EXISTS import_stage (id INTEGER PRIMARY KEY, hex TEXT NOT NULL)")
    for attempt in range(3):
        q("INSERT OR REPLACE INTO import_stage (id, hex) VALUES (?, '')", (STAGE_ID,))
        for i in range(0, len(data), 40000):
            q("UPDATE import_stage SET hex = hex || ? WHERE id = ?", (data[i:i + 40000].hex(), STAGE_ID))
        got = q("SELECT length(hex) AS n FROM import_stage WHERE id = ?", (STAGE_ID,))
        if got and got[0]["n"] == 2 * len(data):
            return f"(SELECT unhex(hex) FROM import_stage WHERE id = {STAGE_ID})"
    raise SystemExit("D1: staged bytes came out the wrong size three times")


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
    no_qc = "--no-qc" in args
    if no_qc:
        args.remove("--no-qc")
    eps = [int(a) for a in args]
    if video and not no_qc:
        # Nothing reaches the app without passing the auto check, which also fixes what it finds (autofix.py:
        # pictures judged by Cloudflare's vision AI and re-painted with its better prompt; film, voices and
        # motion clips checked by qc.py and rebuilt).
        for e in eps:
            r = subprocess.run([sys.executable, os.path.join(HERE, "autofix.py"), file, str(e)], text=True)
            if r.returncode:
                print(f"QC held back episode {e} (see .state/qc/report.txt)")
                sys.exit(3)
    series = json.load(open(file))
    slug = os.path.splitext(os.path.basename(file))[0]
    state = os.path.join(HERE, ".state")
    pics = os.path.join(os.path.dirname(os.path.abspath(file)), f"{slug}-pictures")
    ids_file = os.path.join(os.path.dirname(os.path.abspath(file)), f"{slug}-app.json")
    ids = json.load(open(ids_file)) if os.path.exists(ids_file) else {}
    now = int(time.time())
    tmp = tempfile.mkdtemp()
    atexit.register(shutil.rmtree, tmp, ignore_errors=True)
    if cover_only:
        # Just the covers (poster for episode 1, a graded best picture for the rest), nothing else touched.
        for e in eps or [int(k) for k in ids]:
            sid = ids[str(e)]
            key = make_cover(series, e, pics, tmp, sid)
            q("UPDATE stories SET cover_key = ? WHERE id = ?", (key, sid))
            print(f"episode {e}: cover {key}")
        return
    for e in eps:
        ep = series["episodes"][e - 1]
        sid = ids.setdefault(str(e), str(uuid.uuid4()))
        json.dump(ids, open(ids_file, "w"), indent=1)  # saved at once: a failed upload must not make a second copy next run
        series_id = ids.setdefault("1", str(uuid.uuid4()))
        scenes = []
        # New names on every import: media URLs are cached for good.
        tag = uuid.uuid4().hex[:6]
        q("DELETE FROM media WHERE key LIKE ?", (f"{sid}/%",))
        for i, sc in enumerate(ep["scenes"]):
            s = i + 1
            img_key = f"{sid}/{i}-{tag}.webp"
            aud_key = f"{sid}/{i}-{tag}.ogg"
            ff("-i", crisp(pics, f"e{e}-s{s}"), "-vf", "scale=720:-2", "-q:v", "85", f"{tmp}/p.webp")
            ff("-i", os.path.join(state, f"{slug}-e{e}-s{s}.wav"), "-ac", "1", "-c:a", "libopus", "-b:a", "48k", f"{tmp}/a.ogg")
            put_media(img_key, f"{tmp}/p.webp", "image/webp")
            put_media(aud_key, f"{tmp}/a.ogg", "audio/ogg")
            scenes.append((i, sc["narration"], sc["image_prompt"], sc.get("camera", "zoom-in"), img_key, aud_key))
        cover_key = make_cover(series, e, pics, tmp, sid)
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
            # Full HD, encoded once from a clean master; the cap keeps it playable on a phone's mobile data. The settings keep
            # fine texture in dark faces, which x264 likes to wipe smooth; a film that still gets soft is encoded finer.
            for crf in ("22", "20"):
                ff("-i", os.path.join(state, f"{slug}-episode-{e}.mp4"), "-c:v", "libx264", "-preset", "slow", "-tune", "film", "-crf", crf,
                   "-x264-params", "no-dct-decimate=1:deadzone-inter=10:deadzone-intra=6", "-maxrate", "4000k", "-bufsize", "8000k",
                   "-refs", "4", "-g", "60",  # 4 refs: H.264 level 4.0, which every phone's decoder takes
                   "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-c:a", "aac", "-b:a", "128k", f"{tmp}/v.mp4")
                soft = [] if no_qc else qc.sharp_checks(slug, e, len(ep["scenes"]), f"{tmp}/v.mp4")  # the very file the viewer gets
                if not soft:
                    break
            if soft:
                sys.exit(f"episode {e}: the app's copy is not crisp, nothing uploaded: {'; '.join(soft)}")
            print(f"episode {e}: the app's copy is crisp, {os.path.getsize(f'{tmp}/v.mp4') / 1e6:.0f} MB")
            data = open(f"{tmp}/v.mp4", "rb").read()
            if os.environ.get("STUDIO_KEY"):  # straight to Drive: no video byte through the Worker or the database
                for level in light.LEVELS:  # the copies for slow connections first: the new film then has them from its first viewer on
                    try:
                        small = light.make(f"{tmp}/v.mp4", level, f"{tmp}/v{level}.mp4", os.path.join(state, f"{slug}-episode-{e}.mp4"))
                        direct_upload(sid, open(small, "rb").read(), {"level": level, "of": len(data)})
                    except (Exception, SystemExit) as err:  # light.py makes it later; the film itself must not wait for it
                        print(f"episode {e}: no {level}p copy yet: {err}")
                direct_upload(sid, data)
                json.dump(ids, open(ids_file, "w"), indent=1)
                print(f"episode {e}: story {sid}")
                continue
            # No upload may start while the parts are being replaced.
            q("DELETE FROM video_imports WHERE story_id = ?", (sid,))
            q("DELETE FROM video_uploads WHERE story_id = ?", (sid,))
            q("DELETE FROM video_parts WHERE story_id = ?", (sid,))
            for n in range(0, (len(data) + PART - 1) // PART):
                piece = data[n * PART:(n + 1) * PART]
                q(f"INSERT INTO video_parts (story_id, n, data) VALUES (?, ?, {staged(piece)})", (sid, n))
            q("INSERT OR REPLACE INTO video_imports (story_id, url) VALUES (?, 'd1:')", (sid,))
        json.dump(ids, open(ids_file, "w"), indent=1)
        print(f"episode {e}: story {sid}")


APP = os.environ.get("APP_URL", "https://kahanitv.docbrisk.com")


def direct_upload(sid, data, light=None):
    """Uploads the episode film to Google Drive itself, through a session the app opens; the app then links it.
    light: {"level": 720, "of": size of the Full HD film} for that film's lighter copy."""
    import urllib.request

    def app(body):
        body = {**body, "light": light} if light else body
        req = urllib.request.Request(f"{APP}/api/studio/direct-upload", data=json.dumps(body).encode(), method="POST",
                                     headers={"content-type": "application/json", "user-agent": "KahaniTV-Studio/1.0",
                                              "x-studio-key": os.environ["STUDIO_KEY"]})
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read())

    for attempt in range(3):
        url = app({"story_id": sid, "size": len(data)})["session_url"]
        step, at, file = 8 * 1024 * 1024, 0, None
        try:
            while at < len(data):
                piece = data[at:at + step]
                req = urllib.request.Request(url, data=piece, method="PUT",
                                             headers={"content-range": f"bytes {at}-{at + len(piece) - 1}/{len(data)}"})
                try:
                    with urllib.request.urlopen(req, timeout=300) as r:
                        file = json.loads(r.read())
                    at = len(data)
                except urllib.error.HTTPError as err:
                    if err.code != 308:
                        raise
                    got = (err.headers.get("range") or "").rpartition("-")[2]
                    at = int(got) + 1 if got else 0
            print(f"  video in Drive ({len(data)} bytes)", app({"story_id": sid, "size": len(data), "file_id": file["id"]}))
            return
        except Exception as err:
            print(f"  Drive upload try {attempt + 1} failed: {err}")
    raise SystemExit("Drive upload failed three times")


if __name__ == "__main__":
    main()
