# Story TV — free AI story "movies" (PWA)

Ek line ka idea likho → AI script likhta hai → har scene ki cinematic image banata hai → narrator bolta hai → app use **movie ki tarah** chalata hai (slow zoom/pan, crossfade, subtitles). Video file bhi browser me hi ban jaati hai (MP4/WebM download).

Sab kuch **Cloudflare free plan** pe chalta hai:

| Kaam | Service | Free limit |
|---|---|---|
| Script (story + scenes) | Workers AI – `llama-3.3-70b-instruct-fp8-fast` | 10,000 neurons/day (sab AI milake) |
| Scene images | Workers AI – `flux-1-schnell` | ↑ |
| Narration (English) | Workers AI – `melotts` | ↑ |
| Narration (Hindi) | Device ki apni voice (Web Speech API) | Free, unlimited |
| Images + audio storage | R2 | 10 GB, download free |
| Stories ka data | D1 (SQLite) | 5 GB |
| App hosting (PWA) + API | Workers + static assets | 100k requests/day |
| Final movie render | User ka browser (Canvas + MediaRecorder) | Free |

Andaaza: 6 scenes wali ek story ≈ 600–800 neurons → **roz lagbhag 12–15 stories free**. (Ye andaaza hai; asli usage Cloudflare dashboard → Workers AI me dikhega.)

> Paid video models (Kling, LTX, Wan, Seedance…) Workers AI pe hain, lekin per second paise lagte hain. Ye app unke bina "cinematic" feel deta hai. Baad me kisi ek scene ko video model se animate karna ho to `renderScene` me add kar sakte ho.

## Setup (ek baar, ~10 minute)

Zaroorat: Node.js 18+ aur ek free Cloudflare account.

```bash
cd story-tv
npm install
npx wrangler login                     # browser me Cloudflare login

npx wrangler d1 create story-tv        # output me "database_id" aayega
# ↑ us id ko wrangler.jsonc me dono jagah REPLACE_WITH_YOUR_D1_ID ki jagah paste karo

npx wrangler r2 bucket create story-tv-media
# (Pehli baar R2 dashboard me "enable" karna pad sakta hai; Cloudflare card maang sakta hai,
#  lekin free limit ke andar charge nahi hota.)

npm run db:init                        # D1 me tables banao
npx wrangler secret put CREATE_KEY     # (recommended) ek password; iske bina koi bhi
                                       # aapke free neurons use karke stories bana sakta hai
npm run deploy                         # URL milega: https://story-tv.<aapka-naam>.workers.dev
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
Player: Ken Burns zoom/pan + crossfade + subtitles + narration (browser me)
Export: Canvas pe same animation + audio → MediaRecorder → .mp4/.webm download
```

Har scene alag request me banta hai, isliye free plan ki CPU/time limits me fit rehta hai, aur beech me fail ho jaaye to **Continue** se wahi se aage badhta hai.

## Files

- `src/index.js` — API (script, image, voice, storage)
- `schema.sql` — D1 tables (`stories`, `scenes`)
- `public/index.html`, `app.js`, `style.css` — PWA (Home, Create, Watch, Export)
- `public/sw.js` — offline cache
- `wrangler.jsonc` — Cloudflare bindings (AI, D1, R2)

## Google Drive (Gemini/AI Pro storage) ke baare me

Drive se public users ko video stream karna theek nahi (rate limits, "too many users" block, personal account). Videos R2 se serve karo; Drive ko sirf **backup** ke liye rakho — export ki hui MP4 files wahan upload kar sakte ho.

## API

| Method | Path | Kaam |
|---|---|---|
| GET | `/api/config` | create key chahiye ya nahi, mock mode |
| GET | `/api/stories` | ready stories (home feed) |
| POST | `/api/stories` | `{idea, style, scenes, lang: "en"\|"hi", voice: "ai"\|"browser"}` → script |
| GET | `/api/stories/:id` | story + scenes |
| POST | `/api/stories/:id/scenes/:idx/render` | ek scene ki image (+ audio) |
| POST | `/api/stories/:id/finish` | story ko home feed me daalo |
| DELETE | `/api/stories/:id` | story + media delete |
| GET | `/media/:key` | R2 se image/audio |

POST/DELETE ke liye header `x-create-key` (agar `CREATE_KEY` set hai).
