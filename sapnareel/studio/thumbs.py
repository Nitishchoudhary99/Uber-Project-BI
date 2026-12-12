#!/usr/bin/env python3
"""Makes the small poster copy (<cover>-s.webp, 360 px wide) for every story cover that does not have one yet.

  CF_ACCOUNT_ID=... CF_API_TOKEN=... python3 thumbs.py [--dry]

New imports make it themselves (app_import.py); this is for covers made before that, or in the app.
The copy goes to the app's media table, and the studio's Drive flush (or the daily job) moves it to Drive.
Until a story has one, the app shows the full cover (src/media.js).
"""
import os
import sys
import tempfile
import urllib.request

from app_import import q, ff, put_media, thumb_key, THUMB_W

SITE = os.environ.get("KAHANITV_URL", "https://kahanitv.docbrisk.com")


def main():
    dry = "--dry" in sys.argv
    rows = q("SELECT id, cover_key FROM stories WHERE status = 'ready' AND cover_key LIKE '%.webp'")
    tmp = tempfile.mkdtemp()
    made = 0
    for r in rows:
        key = thumb_key(r["cover_key"])
        have = q("SELECT 1 AS x FROM drive_files WHERE key = ? UNION ALL SELECT 1 FROM media WHERE key = ?", (key, key))
        if have:
            continue
        print("thumb:", key)
        if dry:
            continue
        url = SITE + "/media/" + "/".join(urllib.request.quote(p) for p in r["cover_key"].split("/"))
        with urllib.request.urlopen(urllib.request.Request(url, headers={"user-agent": "kahanitv-studio"})) as res, open(f"{tmp}/c.webp", "wb") as f:
            f.write(res.read())
        ff("-i", f"{tmp}/c.webp", "-vf", f"scale={THUMB_W}:-2", "-q:v", "75", f"{tmp}/t.webp")
        put_media(key, f"{tmp}/t.webp", "image/webp")
        made += 1
    print(f"{made} made, {len(rows)} covers")


if __name__ == "__main__":
    main()
