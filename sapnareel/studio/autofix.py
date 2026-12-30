#!/usr/bin/env python3
"""KahaniTV Studio auto-fix: checks an episode, says what is wrong, and gets it fixed by itself.

  python3 autofix.py series/kali-gufa.json 3        -> exit 0 when the episode is good (fixed if needed)

1. Pictures: Cloudflare's vision AI (Mistral Small 3.1, Apache-2.0) looks at every scene picture next to the
   character's reference photo: same person? faces and hands normal? matches the scene? no text or watermark?
   When a picture is bad, the same AI writes a better picture prompt that avoids the problem; the scene is painted
   again with it (film.mjs, Cloudflare picture model).
2. Film, voices, motion clips: qc.py. Each problem has its own fix: a voice that sounds different or has dead air
   is spoken again, a black or frozen stretch has its scene clip rebuilt, wrong loudness is mixed again, a broken
   motion clip is dropped (the scene falls back to its picture with a camera move).
3. The episode is made again and checked again, at most 2 rounds. Every step goes to .state/qc/report.txt in
   plain words, so a person (or Claude) only reads one line per episode.
"""
import tempfile, shutil
import base64
import difflib
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

import qc

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = qc.STATE
ACCOUNT = os.environ.get("CF_ACCOUNT_ID", "")
TOKEN = os.environ.get("CF_API_TOKEN", "")
VISION = "@cf/mistralai/mistral-small-3.1-24b-instruct"


def say(line):
    os.makedirs(qc.QC, exist_ok=True)
    stamp = time.strftime("%H:%M", time.gmtime())
    with open(os.path.join(qc.QC, "report.txt"), "a") as r:
        r.write(f"[{stamp}] {line}\n")
    print(line, flush=True)


used_up = []  # the day's free allowance of the vision AI is gone: every further question of this run would only wait


def ask(content, max_tokens=400):
    if used_up:
        raise RuntimeError(used_up[0])
    body = json.dumps({"messages": [{"role": "user", "content": content}], "max_tokens": max_tokens, "temperature": 0.2}).encode()
    req = urllib.request.Request(f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/ai/run/{VISION}", data=body,
                                 headers={"authorization": f"Bearer {TOKEN}", "content-type": "application/json"})
    for i in range(3):
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                out = json.load(r)["result"]
            return out["choices"][0]["message"]["content"] if "choices" in out else out.get("response", "")
        except Exception as err:  # noqa: BLE001
            if getattr(err, "code", 0) == 429 and b"daily free allocation" in err.read():
                used_up.append("the vision AI's free allowance is used up for today (10,000 neurons a day, about 180 pictures; it opened again between 01:00 and 02:00 UTC on the last days)")
                raise RuntimeError(used_up[0]) from err
            if i == 2:
                raise
            time.sleep(10)


def img(path, w=448):
    small = path + ".qc.jpg"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", path, "-vf", f"scale={w}:-2", "-q:v", "4", small], check=True)
    b = base64.b64encode(open(small, "rb").read()).decode()
    os.remove(small)
    return {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b}"}}


def as_json(text):
    m = re.search(r"\{.*\}", text or "", re.S)
    try:
        return json.loads(m.group(0)) if m else None
    except json.JSONDecodeError:
        return None


def story_writing(slug, e, s):
    """The words that belong to this scene's story (a diary line, a blackboard): written on it by handwrite.py, letter by letter."""
    try:
        w = json.load(open(os.path.join(HERE, "series", "handwriting.json"))).get(slug, {}).get(f"{e}.{s}")
    except (OSError, json.JSONDecodeError):
        return []
    return [x["text"].strip() for x in (w or {}).get("lines", []) if x.get("text", "").strip()]


def only_story_words(read, want):
    """What the AI read in the picture against the story's words. Any other word, letter or number is a problem, as in every scene."""
    if not isinstance(read, list):
        return "the check did not say what is written in the picture"
    letters = lambda x: re.sub(r"[^\w\u0900-\u097f]", "", str(x)).replace("\u093c", "").lower()  # no spaces, dots or nukta
    whole = letters("".join(want))
    if not any(letters(line) for line in read):
        return "the story's writing cannot be read"
    for line in read:
        got = letters(line)
        if not got:
            continue
        if re.search(r"[a-z]", got) and not re.search(r"[a-z]", whole):
            return f"other writing in the picture: {line}"
        same = sum(m.size for m in difflib.SequenceMatcher(None, got, whole, autojunk=False).get_matching_blocks() if m.size > 1 or len(got) == 1)
        if same < 0.7 * len(got):  # it misreads a Hindi vowel sign now and then; another word stays far below this
            return f"other writing in the picture: {line}"
    return ""


def judge_picture(series, slug, e, s, sc):
    # 640 px for the scene and 448 for the portrait: at 448 and 320 the check could not see tears, bangles or whose face it is
    pic = os.path.join(STATE, f"{slug}-e{e}-s{s}.jpg")
    if not os.path.exists(pic):
        return None
    refs = [r for r in sc.get("refs") or [] if r in (series.get("cast") or {})][:2]
    content = []
    for r in refs:
        ref = os.path.join(STATE, f"{slug}-cast-{r}.jpg")
        if not os.path.exists(ref):
            ref = os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])), f"{slug}-pictures", f"cast-{r}.jpg")
        if os.path.exists(ref):
            content += [{"type": "text", "text": f"Reference photo of the character {r}: {series['cast'][r].get('look') or series['cast'][r].get('prompt') or series['cast'][r].get('description') or ''}"}, img(ref, 448)]
    want = story_writing(slug, e, s)
    no_text = "visible text, letters or watermarks" if not want else (
        "any visible text, letters, numbers or watermark other than the story's own words given below, or those words smudged or misspelled")
    content += [{"type": "text", "text": "The scene picture to check:"}, img(pic, 768 if want else 640), {"type": "text", "text": (
        f"This picture is for a vertical Indian film scene. The scene should show: {sc['image_prompt']}\n"
        "Check strictly and answer only with JSON: {\"ok\": true/false, \"problem\": \"short reason or empty\", "
        "\"better_prompt\": \"a rewritten picture prompt that fixes the problem, or empty\"}.\n"
        "Mark ok=false only for real problems a viewer would notice: a character clearly not the same person as the "
        "reference photo (different age, gender or face), deformed or extra faces, hands or limbs, wrong number of "
        f"people, {no_text}, the main person or main object out of focus or blurry, or a picture "
        "that does not show the scene at all. Small style "
        "differences are fine. The better_prompt must keep the scene's meaning and say plainly what to avoid."
        + ("" if not want else "\nThe story's own words, handwritten in Hindi in this picture on purpose: " + " / ".join(want) + "\nThese words "
           "are part of the scene and are not a problem. Add to the JSON \"writing\": a list of every piece of text, letter or "
           "number you can see anywhere in the picture, exactly as it is written there, not as it should be."))}]
    v = as_json(ask(content))
    if want and v and v.get("ok") is True:
        wrong = only_story_words(v.get("writing"), want)
        if wrong:
            v.update(ok=False, problem=wrong)
    return v


def film_dirs(slug, e):
    """where film.mjs keeps an episode's scene clips: film3d, or film for --flat"""
    return [os.path.join(STATE, d, slug, f"e{e}-open") for d in ("film3d", "film")]


def scene_at(slug, e, t, n):
    """The scene playing at second t of the film (scene clips play one after another, 0.5 s crossfades)."""
    d = next((x for x in film_dirs(slug, e) if os.path.isdir(x)), None)
    at = 0.0
    for s in range(1, n + 1):
        f = None
        if d:
            for name in (f"c{s:02d}m.mp4", f"c{s:02d}.mp4"):
                if os.path.exists(os.path.join(d, name)):
                    f = os.path.join(d, name)
                    break
        dur = float(qc.probe(f).get("format", {}).get("duration", 0)) if f else 12.0
        if t < at + dur:
            return s
        at += max(1.0, dur - 0.5)
    return n


def clip_files(slug, e, s):
    files = [os.path.join(d, f"c{s:02d}{m}.mp4") for d in film_dirs(slug, e) for m in ("", "m")]
    return [f for f in files if os.path.exists(f)]


def drop(*paths):
    for p in paths:
        if p and os.path.exists(p):
            os.remove(p)


def main():
    file, e = sys.argv[1], int(sys.argv[2])
    slug = os.path.basename(file).replace(".json", "")
    episode_mp4 = os.path.join(STATE, f"{slug}-episode-{e}.mp4")
    pics_dir = os.path.join(os.path.dirname(os.path.abspath(file)), f"{slug}-pictures")
    softest = []
    for rnd in (1, 2, 3):
        series = json.load(open(file))
        scenes = series["episodes"][e - 1]["scenes"]
        n = len(scenes)
        fixes = []
        # 1. pictures (Cloudflare vision AI), only in the first two rounds
        if rnd < 3 and ACCOUNT and TOKEN:
            changed = False
            for s, sc in enumerate(scenes, 1):
                if sc.get("qc_ok"):
                    continue
                try:
                    v = judge_picture(series, slug, e, s, sc)
                except Exception as err:  # noqa: BLE001
                    say(f"{slug} e{e} s{s}: picture check skipped ({str(err)[:80]})")
                    continue
                if v is None:
                    continue
                if v.get("ok") is False and v.get("better_prompt"):
                    fixes.append(f"s{s} tasveer: {v.get('problem')}")
                    sc.setdefault("image_prompt_first", sc["image_prompt"])
                    sc["image_prompt"] = v["better_prompt"]
                    drop(os.path.join(STATE, f"{slug}-e{e}-s{s}.jpg"), os.path.join(pics_dir, f"e{e}-s{s}.jpg"),
                         os.path.join(STATE, f"{slug}-e{e}-s{s}.motion.mp4"), *clip_files(slug, e, s), episode_mp4)
                    changed = True
                else:
                    sc["qc_ok"] = True
                    changed = True
            if changed:
                json.dump(series, open(file, "w"), ensure_ascii=False, indent=1)
        # 2. film, voices, motion (qc.py)
        bad, _ = qc.voice_checks(slug, e, n)
        bad += qc.motion_checks(slug, e, n)
        blurred = qc.face_checks(slug, e, n)
        if blurred and not fixes:  # filming it again does not help: the scene goes into series/repaint.json with a new description
            say(f"{slug} e{e} FAIL: " + "; ".join(blurred))
            return 1
        if os.path.exists(episode_mp4) and not fixes:
            bad += qc.film_checks(episode_mp4)
            bad += qc.sharp_checks(slug, e, n, episode_mp4)
        for p in bad:
            m = re.match(r"s(\d+) ", p)
            s = int(m.group(1)) if m else None
            if "voice" in p or "dead air" in p:
                fixes.append(f"{p} -> awaaz dobara")
                drop(os.path.join(STATE, f"{slug}-e{e}-s{s}.wav") if s else None, *(clip_files(slug, e, s) if s else []), episode_mp4)
            elif "motion clip" in p:
                fixes.append(f"{p} -> motion clip hataya, tasveer + camera")
                drop(os.path.join(STATE, f"{slug}-e{e}-s{s}.motion.mp4"), *clip_files(slug, e, s), episode_mp4)
            elif p.startswith("blurred") and p.endswith("(recap)"):  # "previously", from the picture of the episode before
                fixes.append(f"{p} -> pichhle episode ka hissa dobara")
                drop(*(os.path.join(d, "r00.mp4") for d in film_dirs(slug, e)), episode_mp4)
            elif p.startswith("blurred"):  # the crisp copy of the picture and the scene clip are made again
                s = int(re.search(r"scene (\d+)", p).group(1))
                fixes.append(f"{p} -> saaf picture se scene dobara")
                drop(os.path.join(STATE, f"{slug}-e{e}-s{s}.hd.jpg"), os.path.join(STATE, f"{slug}-e{e}-s{s}.motion.hd.mp4"), *clip_files(slug, e, s), episode_mp4)
            elif p.startswith("black") or p.startswith("frozen"):
                t = float(re.search(r"at (\d+)", p).group(1))
                s = scene_at(slug, e, t, n)
                fixes.append(f"{p} (scene {s}) -> scene clip dobara")
                drop(*clip_files(slug, e, s), episode_mp4)
            elif "loudness" in p or "clipping" in p:
                fixes.append(f"{p} -> mix dobara")
                drop(episode_mp4)
            elif "film missing" in p:
                pass
            else:
                fixes.append(f"{p} -> film dobara")
                drop(episode_mp4)
        if not fixes and os.path.exists(episode_mp4):
            unseen = [s for s, sc in enumerate(json.load(open(file))["episodes"][e - 1]["scenes"], 1) if not sc.get("qc_ok")]
            say(f"{slug} e{e} PASS (round {rnd})" + (f", but the picture AI has not looked at scene {', '.join(map(str, unseen))}" if unseen else ""))
            return 0
        if fixes:
            say(f"{slug} e{e} round {rnd} theek kar raha: " + "; ".join(fixes))
        soft = sorted(p for p in bad if p.startswith("blurred"))
        if soft and soft == softest:  # the same picture gives the same film: it has to be painted again (series/repaint.json)
            break
        softest = soft
        if rnd == 3:
            break
        # voices of Parler series come from the Kaggle GPU, the rest from film.mjs
        if series.get("parler_desc") and any(not os.path.exists(os.path.join(STATE, f"{slug}-e{e}-s{s}.wav")) for s in range(1, n + 1)):
            kslug = f"kahanitv-voice-{slug}"[:50]  # one Kaggle notebook per series: two lines never overwrite each other
            env = dict(os.environ, KAGGLE_SLUG=kslug)
            # only the missing scenes, in another take; then wait while Kaggle has it queued or running
            missing = ",".join(f"{e}.{s}" for s in range(1, n + 1) if not os.path.exists(os.path.join(STATE, f"{slug}-e{e}-s{s}.wav")))
            if os.environ.get("LOCAL_VOICE") == "1":
                # Kaggle busy or stuck: the same voice on this machine's CPU, straight into .state
                d = tempfile.mkdtemp(dir=STATE, prefix="lv-")
                subprocess.run(["node", "kaggle.mjs", "voice", file, f"{e}-{e}", "--only", missing, "--seed", str(7 + rnd), "--local", d], cwd=HERE, env=env)
                for f in [f for f in os.listdir(d) if f.endswith((".wav", ".json"))]:
                    shutil.move(os.path.join(d, f), os.path.join(STATE, f"{slug}-{f}"))
                shutil.rmtree(d, ignore_errors=True)
                subprocess.run(["node", "film.mjs", file, "--episodes", str(e)], cwd=HERE)
                continue
            subprocess.run(["node", "kaggle.mjs", "voice", file, f"{e}-{e}", "--only", missing, "--seed", str(7 + rnd)], cwd=HERE, env=env)
            time.sleep(90)
            while re.search(r'"(running|queued)"', subprocess.run(["curl", "-s", "https://www.kaggle.com/api/v1/kernels/status?userName="
                                                 f"{os.environ.get('KAGGLE_USER', 'nitishchoudhary99')}&kernelSlug={kslug}", "-H", "Authorization: Bearer x"],
                                                capture_output=True, text=True).stdout):
                time.sleep(30)
            subprocess.run(["node", "kaggle.mjs", "fetch", file], cwd=HERE, env=env)
        subprocess.run(["node", "film.mjs", file, "--episodes", str(e)], cwd=HERE)
    say(f"{slug} e{e} FAIL after fixes: needs a person to look")
    return 1


if __name__ == "__main__":
    sys.exit(main())
