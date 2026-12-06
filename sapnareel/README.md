# SapnaReel — free AI story "movies" (PWA)

*Sapne jo film ban jaayein.* Ek line ka idea likho → AI script likhta hai → har scene ki cinematic image banata hai → narrator bolta hai → **background music** bajta hai → app use **movie ki tarah** chalata hai (slow zoom/pan, crossfade, subtitles). Video file bhi browser me hi ban jaati hai (MP4/WebM download, music ke saath).

**Features:** TV-style home (Latest + mood-wise rows) · story banana (English/Hindi, 7 visual styles, 3–10 scenes) · AI ya device narrator · har story ke liye apna background music (7 moods, AI khud chunta hai) · player (play/pause, scene skip, fullscreen, music on/off, keyboard: Space ← → F M) · video download · share link · delete · "Install app" button · offline playback.

Sab kuch **Cloudflare free plan** pe chalta hai:

| Kaam | Service | Free limit |
|---|---|---|
| Script (story + scenes) | Workers AI – `llama-3.3-70b-instruct-fp8-fast` | 10,000 neurons/day (sab AI milake) |
| Scene images | Workers AI – `flux-1-schnell` | ↑ |
| Narration (English) | Workers AI – `melotts` | ↑ |
| Narration (Hindi) | Device ki apni voice (Web Speech API) | Free, unlimited |
| Background music | Browser me compose hota hai (`public/music.js`) | Free, unlimited, copyright-free |
| Images + audio storage | R2 | 10 GB, download free |
| Stories ka data | D1 (SQLite) | 5 GB |
| App hosting (PWA) + API | Workers + static assets | 100k requests/day |
| Final movie render | User ka browser (Canvas + MediaRecorder) | Free |

Andaaza: 6 scenes wali ek story ≈ 600–800 neurons → **roz lagbhag 12–15 stories free**. (Ye andaaza hai; asli usage Cloudflare dashboard → Workers AI me dikhega.)

> Paid video models (Kling, LTX, Wan, Seedance…) Workers AI pe hain, lekin per second paise lagte hain. Ye app unke bina "cinematic" feel deta hai. Baad me kisi ek scene ko video model se animate karna ho to `renderScene` me add kar sakte ho.

## Setup (ek baar, ~10 minute)

Zaroorat: Node.js 18+ aur ek free Cloudflare account.

```bash
cd sapnareel
npm install
npx wrangler login                     # browser me Cloudflare login

npx wrangler d1 create sapnareel        # output me "database_id" aayega
# ↑ us id ko wrangler.jsonc me dono jagah REPLACE_WITH_YOUR_D1_ID ki jagah paste karo

npx wrangler r2 bucket create sapnareel-media
# (Pehli baar R2 dashboard me "enable" karna pad sakta hai; Cloudflare card maang sakta hai,
#  lekin free limit ke andar charge nahi hota.)

npm run db:init                        # D1 me tables banao
npx wrangler secret put CREATE_KEY     # (recommended) ek password; iske bina koi bhi
                                       # aapke free neurons use karke stories bana sakta hai
npm run deploy                         # URL milega: https://sapnareel.<aapka-naam>.workers.dev
```

Phone pe URL kholo → browser menu → **"Add to Home screen" / "Install app"**. Ab ye app ki tarah chalega, aur dekhi hui stories offline bhi chalengi.

Create screen pe **Create key** wahi daalo jo `CREATE_KEY` me set kiya tha (browser yaad rakhta hai).

## Local pe chalana

```bash
npm run db:init:local
npm run dev:mock     # AI fake hai: koi login/neurons nahi. UI banane/test karne ke liye.
npm run dev          # Asli AI (Workers AI hamesha cloud pe chalta hai, neurons lagenge; login chahiye)
```

http://localhost:8787 kholo.

## Background music kaise banta hai

Koi music file ya paid API nahi. `public/music.js` browser ke Web Audio se har story ke liye **naya music compose** karta hai: chords (pad), bass, melody (arpeggio), halka drums aur reverb. Mood ke hisaab se tempo, scale aur instruments badalte hain:

| Mood | Feel |
|---|---|
| Calm | dheema, major, soft pads |
| Happy | tez, major, halke drums |
| Adventure | tez, minor, driving bass + drums |
| Mystery | dheema, dark, sparse notes |
| Emotional (sad) | dheema, minor, soft |
| Epic | badi pads, heavy drums |
| Romantic | soft sine tones, major |

Story ka id music ka "seed" hai, isliye har story ki dhun thodi alag hoti hai, lekin har baar wahi bajti hai. Narration ke time music apne aap dheema (duck) ho jaata hai. Download ki hui video me bhi yahi music mix hota hai. Kyunki music yahin banta hai, isme kisi aur ka copyright nahi hai.

## Kaise kaam karta hai

```
Browser (PWA)                         Worker (src/index.js)                Cloudflare
────────────                          ─────────────────────                ──────────
Create → POST /api/stories      ──►   LLM se JSON script          ──►     Workers AI
       → POST …/scenes/0/render ──►   Flux image + MeloTTS audio  ──►     Workers AI → R2
       → … har scene ke liye …
       → POST …/finish          ──►   status = ready              ──►     D1
Watch  → GET /api/stories/:id   ──►   scenes list                 ──►     D1
       → GET /media/…           ──►   image / mp3                 ──►     R2
Player: Ken Burns zoom/pan + crossfade + subtitles + narration + music (browser me)
Export: Canvas pe same animation + narration + music → MediaRecorder → .mp4/.webm download
```

Har scene alag request me banta hai, isliye free plan ki CPU/time limits me fit rehta hai, aur beech me fail ho jaaye to **Continue** se wahi se aage badhta hai.

## Files

- `src/index.js` — API (script, image, voice, storage)
- `schema.sql` — D1 tables (`stories`, `scenes`)
- `public/index.html`, `app.js`, `style.css` — PWA (Home, Create, Watch, Export, Share, Delete)
- `public/music.js` — background music composer + player
- `public/sw.js` — offline cache
- `wrangler.jsonc` — Cloudflare bindings (AI, D1, R2)

## Google Drive (Gemini/AI Pro storage) ke baare me

Drive se public users ko video stream karna theek nahi (rate limits, "too many users" block, personal account). Videos R2 se serve karo; Drive ko sirf **backup** ke liye rakho — export ki hui MP4 files wahan upload kar sakte ho.

## API

| Method | Path | Kaam |
|---|---|---|
| GET | `/api/config` | create key chahiye ya nahi, mock mode |
| GET | `/api/stories` | ready stories (home feed) |
| POST | `/api/stories` | `{idea, style, scenes, lang: "en"\|"hi", voice: "ai"\|"browser", mood?}` → script (mood na do to AI chunega) |
| GET | `/api/stories/:id` | story + scenes |
| POST | `/api/stories/:id/scenes/:idx/render` | ek scene ki image (+ audio) |
| POST | `/api/stories/:id/finish` | story ko home feed me daalo |
| DELETE | `/api/stories/:id` | story + media delete |
| GET | `/media/:key` | R2 se image/audio |

POST/DELETE ke liye header `x-create-key` (agar `CREATE_KEY` set hai).

## Naam ke baare me

"SapnaReel" (sapna = dream, reel = film) ke naam se search me koi app/brand nahi mila (Dec 2026). Launch se pehle phir bhi:

1. **IP India trademark search** (ipindiaonline.gov.in → Trade Marks → Public Search) me "SapnaReel" aur milte-julte naam check karo, class 9 (apps) aur class 41 (entertainment).
2. Domain (`sapnareel.com` / `.in` / `.app`) aur Play Store / App Store pe naam check karo.
3. Pasand aaye to trademark file kar do (individual/startup ke liye fee kam hai).

Naam badalna ho to: `public/index.html`, `public/manifest.webmanifest`, `wrangler.jsonc` (`name`) me badlo.
