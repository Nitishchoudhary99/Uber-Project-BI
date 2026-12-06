# SapnaReel — free AI story "movies" (PWA)

*Sapne jo film ban jaayein.* Ek line ka idea likho → AI script likhta hai → har scene ki cinematic image banata hai → narrator bolta hai → **background music** bajta hai → app use **movie ki tarah** chalata hai (slow zoom/pan, crossfade, subtitles). Video file bhi browser me hi ban jaati hai (MP4/WebM download, music ke saath).

**Features:** login/signup (email + password, password reset) · **Razorpay passes: ₹1 = 1 din trial, phir ₹299 = 15 din** · account page (pass status, payment history) · admin dashboard (users, revenue) · Contact/Terms/Privacy/Refund/Delivery pages · TV-style home (My stories + Latest + mood-wise rows) · story banana (English/Hindi, 7 visual styles, 3–10 scenes) · AI ya device narrator · har story ke liye apna background music (7 moods, AI khud chunta hai) · player (play/pause, scene skip, fullscreen, music on/off, keyboard: Space ← → F M) · video download · share link · delete · "Install app" button · offline playback.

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

| Payments | Razorpay | Setup free; har payment pe ~2% fee |

Andaaza: 6 scenes wali ek story ≈ 600–800 neurons → free plan me **poore app ke liye roz lagbhag 12–15 stories**. (Ye andaaza hai; asli usage Cloudflare dashboard → Workers AI me dikhega.)

> **Paying users aane par:** free neurons jaldi khatam honge. Cloudflare **Workers Paid ($5/month)** le lo: tab extra AI ~₹0.7 per story padta hai, aur `PBKDF2_ITERATIONS` ko 100000 kar sakte ho. Ek ₹299 pass hi ye kharcha cover kar deta hai.

> Paid video models (Kling, LTX, Wan, Seedance…) Workers AI pe hain, lekin per second paise lagte hain. Ye app unke bina "cinematic" feel deta hai. Baad me kisi ek scene ko video model se animate karna ho to `renderScene` me add kar sakte ho.

## Setup (ek baar, ~15 minute)

Zaroorat: Node.js 18+, ek Cloudflare account, aur Razorpay account (SmartTrader wala hi chalega).

```bash
cd sapnareel
npm install
npx wrangler login                          # browser me Cloudflare login

npx wrangler d1 create sapnareel            # output me "database_id" aayega
# ↑ us id ko wrangler.jsonc me dono jagah REPLACE_WITH_YOUR_D1_ID ki jagah paste karo

npx wrangler r2 bucket create sapnareel-media
# (Pehli baar R2 dashboard me "enable" karna pad sakta hai; card maang sakta hai,
#  free limit ke andar charge nahi hota.)

npm run db:init                             # D1 me saari tables banao
```

### Secrets (password/keys — kabhi code me mat likhna)

```bash
openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET    # login cookies sign karta hai (zaroori)
npx wrangler secret put RAZORPAY_KEY_ID          # rzp_test_... (pehle test) ya rzp_live_...
npx wrangler secret put RAZORPAY_KEY_SECRET      # Razorpay Dashboard → Account & Settings → API Keys
npx wrangler secret put RAZORPAY_WEBHOOK_SECRET  # neeche webhook step me jo text rakhoge, wahi
npx wrangler secret put RESEND_API_KEY           # optional: "password bhool gaye" email ke liye
```

### `wrangler.jsonc` me apni details

- `ADMIN_EMAILS`: aapka email → bina pass full access + `#/admin` dashboard (revenue, users) + kisi bhi story ko delete.
- `BUSINESS_NAME`, `SUPPORT_EMAIL`, `SUPPORT_PHONE`, `BUSINESS_ADDRESS`: Contact/Terms/Refund pages pe dikhte hain.
- `MAIL_FROM`: password-reset email ka sender (Resend me verified domain), jaise `SapnaReel <no-reply@docbrisk.com>`.
- `DAILY_STORY_LIMIT`: ek user din me kitni stories bana sakta hai (default 5).

```bash
npm run deploy        # URL milega: https://sapnareel.<aapka-naam>.workers.dev
```

### Razorpay setup (SmartTrader jaisa)

1. **Pehle test mode:** Razorpay Dashboard ko Test Mode pe karo, `rzp_test_` key id/secret daalo, deploy karo, aur test card/UPI se ₹1 trial kharido. Account page pe pass "Active" dikhna chahiye.
2. **Webhook (safety net):** Dashboard → Settings → Webhooks → Add New Webhook
   - URL: `https://<aapka-app>/api/billing/webhook`
   - Secret: koi lamba random text (wahi `RAZORPAY_WEBHOOK_SECRET` me)
   - Events: `payment.captured` aur `order.paid`

   Agar payment ke baad user ka browser band ho gaya, to bhi webhook se pass on ho jaata hai. Ek payment se din sirf ek baar judte hain.
3. **Auto-capture:** Settings → Payment Capture → Automatic hona chahiye (default yahi hota hai).
4. **Live:** Razorpay website verification me ye pages maangta hai — app me already hain: `/#/contact`, `/#/terms`, `/#/privacy`, `/#/refund`, `/#/delivery` (footer me links). Inhe ek baar padh kar apne hisaab se edit kar lo (`public/policies.js`). Phir live keys (`rzp_live_`) daal kar dobara `npm run deploy`.

**SmartTrader ke saath ek hi Razorpay account:** har SapnaReel payment pe `notes.product = "sapnareel"` lagta hai aur SmartTrader `smarttrader-erp` lagata hai. Dono apps doosre ke payments ignore karte hain, isliye dono ka webhook ek hi account me alag-alag URL pe add kar sakte ho.

### Plans aur price badalna

`src/billing.js` me `PLANS`:

```js
trial:  { label: "1-day trial", paise: 100,   days: 1,  once: true },   // ₹1, ek account pe ek baar
pass15: { label: "15-day pass", paise: 29900, days: 15, once: false },  // ₹299
```

- Price **final** hai (GST alag nahi joda jaata). GST registered ho to apne CA se pooch lo ki price GST-inclusive rakhna hai ya upar se jodna hai.
- **Auto-debit nahi hai:** trial ke 1 din baad pass band ho jaata hai aur app user ko "₹299 me 15 din continue karo" dikhata hai (banner + plans page). Pass khatam hone se 2 din pehle "renew" reminder bhi aata hai. Pehle renew karne par bache hue din nahi katte, naye din upar jud jaate hain. Har 15 din apne aap paisa katna (UPI Autopay/e-mandate) Razorpay Subscriptions se ho sakta hai, par uske liye Razorpay se Subscriptions feature activate karwana padta hai.

### Phone pe

URL kholo → browser menu → **"Add to Home screen" / "Install app"** (ya header me "Install app" button).

## Local pe chalana

```bash
npm run db:init:local
npm run dev:mock     # AI aur payments fake: login, ₹1/₹299 "test payment", create, watch — sab bina paise ke
npm run dev          # Asli AI (neurons lagenge; Cloudflare login chahiye)
```

http://localhost:8787 kholo. Mock mode me `admin@example.com` se signup karoge to wo admin ban jaata hai.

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

- `src/index.js` — router + stories API (script, image, voice, storage)
- `src/auth.js` — signup/login/logout, password reset, sessions, admin check
- `src/billing.js` — plans, Razorpay order/verify/webhook, account history, admin stats
- `src/util.js` — helpers (HMAC, rate limit, JSON)
- `schema.sql` — D1 tables (`users`, `payments`, `stories`, `scenes`, `password_resets`, `rate_limits`)
- `public/app.js` — router, Home, Create, Watch
- `public/account.js` — Login/Signup, Plans + Razorpay Checkout, Account, Admin
- `public/player.js` — player + video export
- `public/music.js` — background music composer
- `public/policies.js` — Contact/Terms/Privacy/Refund/Delivery pages (templates — apne hisaab se edit karo)
- `public/sw.js` — offline cache
- `wrangler.jsonc` — Cloudflare bindings + settings

## Google Drive (Gemini/AI Pro storage) ke baare me

Drive se public users ko video stream karna theek nahi (rate limits, "too many users" block, personal account). Videos R2 se serve karo; Drive ko sirf **backup** ke liye rakho — export ki hui MP4 files wahan upload kar sakte ho.
## API

| Method | Path | Kaun | Kaam |
|---|---|---|---|
| POST | `/api/auth/signup` | sab | `{name, email, password}` |
| POST | `/api/auth/login` | sab | `{email, password}` |
| POST | `/api/auth/logout` | login | |
| GET | `/api/auth/me` | sab | logged-in user (ya `null`) |
| POST | `/api/auth/forgot` / `reset` | sab | password reset email / naya password |
| GET | `/api/billing/plans` | sab | plans + trial available hai ya nahi |
| POST | `/api/billing/start` | login | `{plan: "trial"\|"pass15"}` → Razorpay order |
| POST | `/api/billing/verify` | login | Checkout ka result → signature check → pass on |
| POST | `/api/billing/webhook` | Razorpay | signed webhook → pass on |
| GET | `/api/billing/status?ref=` / `history` | login | payment status / history |
| GET | `/api/admin/stats` | admin | users, active passes, revenue |
| GET | `/api/stories` | sab | catalogue (home) |
| POST | `/api/stories` | pass | `{idea, style, scenes, lang, voice, mood?}` → script |
| GET | `/api/stories/:id` | pass | story + scenes |
| POST | `/api/stories/:id/scenes/:idx/render` | owner | ek scene ki image (+ audio) |
| POST | `/api/stories/:id/finish` | owner | story ko home feed me daalo |
| DELETE | `/api/stories/:id` | owner/admin | story + media delete |
| GET | `/media/:key` | sab | R2 se image/audio |

"pass" = login + active pass (ya admin). Errors: `401 {code:"login"}`, `402 {code:"plan"}`.

## Security notes

- Passwords: PBKDF2-SHA256 + salt (hash me iteration count save hota hai; setting badhaoge to agle login par hash apne aap upgrade).
- Login cookie: HttpOnly, SameSite=Lax, HMAC-signed; password badalne par purane sessions band.
- Login/signup/reset/payment par rate limits (D1).
- Payment tabhi on hota hai jab Razorpay ka signature (order way) ya signed webhook sahi ho, amount match ho, aur wo payment pehle use na hua ho.
- Images/audio (`/media/*`) public URLs hain (home ke covers ke liye). Poori story ki list aur player pass ke peeche hain.

## Naam ke baare me

"SapnaReel" (sapna = dream, reel = film) ke naam se search me koi app/brand nahi mila (Dec 2026). Launch se pehle phir bhi:

1. **IP India trademark search** (ipindiaonline.gov.in → Trade Marks → Public Search) me "SapnaReel" aur milte-julte naam check karo, class 9 (apps) aur class 41 (entertainment).
2. Domain (`sapnareel.com` / `.in` / `.app`) aur Play Store / App Store pe naam check karo.
3. Pasand aaye to trademark file kar do (individual/startup ke liye fee kam hai).

Naam badalna ho to: `public/index.html`, `public/manifest.webmanifest`, `wrangler.jsonc` (`name`) me badlo.
