"""Lighter copies (720p and 480p) of the episode films, so the app can keep playing on a slow connection (src/hls.js).

    STUDIO_KEY=... python3 light.py [--first] [--limit N]     every live film that lacks one, first episodes first

The key frames lie at the same moments as in the Full HD film: that is what lets the player change the quality
between two pieces without a jump. The sound is the same, bit by bit. app_import.py makes them for new films itself.
"""
import json, os, subprocess, sys, tempfile, time, urllib.request

APP = os.environ.get("APP_URL", "https://kahanitv.docbrisk.com")
LEVELS = {720: ("22", "1700k", "3400k"), 480: ("23", "550k", "1100k")}


def key_times(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", path],
                         capture_output=True, text=True, check=True).stdout
    return sorted(float(l.split(",")[0]) for l in out.split() if ",K" in l), len(out.split())


def make(film, level, out, picture=None):
    """film: the app's Full HD copy. picture: a cleaner file with the same frames to take the picture from, if there is one."""
    crf, rate, buf = LEVELS[level]
    keys, frames = key_times(film)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", picture or film, "-i", film, "-map", "0:v", "-map", "1:a?",
                    "-vf", f"scale={level}:-2:flags=lanczos", "-c:v", "libx264", "-preset", "medium", "-tune", "film", "-crf", crf,
                    "-maxrate", rate, "-bufsize", buf, "-g", "600", "-sc_threshold", "0",
                    "-force_key_frames", ",".join(f"{max(0, t - 0.005):.6f}" for t in keys),  # a hair early: a rounded time must not skip its frame
                    "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-c:a", "copy", out], check=True)
    keys2, frames2 = key_times(out)
    if frames != frames2 or len(keys) != len(keys2) or any(abs(a - b) > 0.001 for a, b in zip(keys, keys2)):
        raise RuntimeError(f"{level}p: other key frames than the film ({len(keys)}/{frames} against {len(keys2)}/{frames2})")
    return out


def call(path, body):
    req = urllib.request.Request(f"{APP}{path}", data=json.dumps(body).encode(), method="POST",
                                 headers={"content-type": "application/json", "user-agent": "KahaniTV-Studio/1.0", "x-studio-key": os.environ["STUDIO_KEY"]})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read())


def fetch(sid, size, path):
    """The film as the app sends it, in parts, tried again when the line breaks."""
    at = 0
    with open(path, "wb") as f:
        while at < size:
            for attempt in range(5):
                try:
                    req = urllib.request.Request(f"{APP}/media/{sid}/video.mp4?v={size}", headers={
                        "range": f"bytes={at}-{min(size, at + 4 * 1024 * 1024) - 1}", "user-agent": "KahaniTV-Studio/1.0", "x-studio-key": os.environ["STUDIO_KEY"]})
                    with urllib.request.urlopen(req, timeout=120) as r:
                        if int(r.headers["content-range"].split("/")[1]) != size:
                            raise SystemExit("the film was made again meanwhile")
                        data = r.read()
                    if not data:
                        raise OSError("empty answer")
                    break
                except OSError as err:
                    if attempt == 4:
                        raise
                    time.sleep(3 * 2 ** attempt)
            f.write(data)
            at += len(data)
    return path


def main():
    from app_import import direct_upload
    now = call("/api/studio/films", {})
    room = now["drive"]
    print(f"Google Drive: {room['used'] / 1e9:.1f} GB used of {room['limit'] / 1e9 if room['limit'] else 0:.0f} GB")
    todo = [f for f in now["films"] if len(f["light"]) < len(LEVELS)]
    todo.sort(key=lambda f: (f["episode"] > 2, f["episode"]))
    if "--first" in sys.argv:
        todo = [f for f in todo if f["episode"] <= 2]
    if "--limit" in sys.argv:
        todo = todo[:int(sys.argv[sys.argv.index("--limit") + 1])]
    print(f"{len(now['films'])} films, {len(todo)} to do")
    used = room["used"]
    for n, f in enumerate(todo, 1):
        t0 = time.time()
        with tempfile.TemporaryDirectory() as tmp:
            try:
                film = fetch(f["id"], f["size"], f"{tmp}/film.mp4")
                made = []
                for level in LEVELS:
                    if str(level) in f["light"]:
                        continue
                    data = open(make(film, level, f"{tmp}/{level}.mp4"), "rb").read()
                    if room["limit"] and used + len(data) > room["limit"] - 1.5e9:
                        raise SystemExit("Google Drive is nearly full: stopped, nothing was removed")
                    direct_upload(f["id"], data, {"level": level, "of": f["size"]})
                    used += len(data)
                    made.append(f"{level}p {len(data) / 1e6:.1f} MB")
                print(f"{n}/{len(todo)} {f['title']} ep {f['episode']}: {f['size'] / 1e6:.0f} MB -> {', '.join(made)} ({time.time() - t0:.0f} s)", flush=True)
            except Exception as err:  # the next film may work; this one is tried again on the next run
                print(f"{n}/{len(todo)} {f['title']} ep {f['episode']}: FAILED {err}", flush=True)


if __name__ == "__main__":
    main()
