# KahaniTV — free AI story "movies" (PWA)

*Har idea ki kahaani, film ki tarah.* Ek line ka idea likho → AI script likhta hai → har scene ki cinematic image banata hai → narrator bolta hai → **background music** bajta hai → app use **movie ki tarah** chalata hai (slow zoom/pan, crossfade, subtitles). Video file bhi browser me hi ban jaati hai (MP4/WebM download, music ke saath).

**Features:** login/signup (email + password, password reset) · **Sirf Autopay (Cashfree, ya Razorpay): ₹1 = 1 din trial, trial khatam hote hi ₹299 apne aap katega, phir har 14 din ₹299 — cancel kabhi bhi** · account page (pass status, payment history) · admin dashboard (users, revenue) · Contact/Terms/Privacy/Refund/Delivery pages · TV-style home (My stories + Latest + mood-wise rows) · story banana sirf admin (English/Hindi, 7 visual styles, 3–10 scenes; users sirf dekhte hain) · **free AI narrator, Hindi + English (aurat/aadmi), video me bhi** ya device narrator · har story ke liye apna background music (7 moods, AI khud chunta hai) · player (play/pause, scene skip, fullscreen, music on/off, keyboard: Space ← → F M) · video download · share link · delete · "Install app" button · offline playback.

Sab kuch **Cloudflare free plan** pe chalta hai:

| Kaam | Service | Free limit |
|---|---|---|
| Script (story + scenes) | Workers AI – `llama-4-scout-17b-16e-instruct` (fail ho to `llama-3.3-70b`) | 10,000 neurons/day (sab AI milake) |
| Scene images | Workers AI – `flux-1-schnell` | ↑ |
| Narration (Hindi + English) | **Kokoro-82M** (Apache-2.0), story banane wale ke phone/computer ke browser me (`public/voice-worker.js`) | Free, unlimited (server ka kharcha 0) |
| Narration fallback (English) | Workers AI – `deepgram/aura-1`, sirf jab device Kokoro na chala sake | ↑ neurons |
| Narration "device voice" | Device ki apni voice (Web Speech API), sirf live, video me nahi | Free, unlimited |
| Background music | Browser me compose hota hai (`public/music.js`) | Free, unlimited, copyright-free |
| Images + audio storage | R2 | 10 GB, download free |
| Stories ka data | D1 (SQLite) | 5 GB |
| App hosting (PWA) + API | Workers + static assets | 100k requests/day |
| Final movie render | User ka browser (Canvas + MediaRecorder) | Free |

| Payments | Razorpay | Setup free; har payment pe ~2% fee |

Narration ab neurons nahi khaati (awaaz phone par banti hai), isliye neurons sirf script + images me lagte hain. Asli usage (6 Dec 2026, Cloudflare analytics): Flux ek picture ≈ 170 neurons, script ≈ 50 neurons, aur purani server-awaaz (Aura) ek scene ≈ 260 neurons. Yaani 6 scenes wali story ab ≈ **1,100 neurons** (pehle Aura ke saath ≈ 2,600) → free plan me roz lagbhag **8–9 stories**. Dhyan do: 10,000 neurons/day poore Cloudflare account ke hain, isliye same account ki doosri apps bhi isi me se khaati hain.

> **Users badhne par:** stories sirf admin banata hai, isliye AI ka kharcha users ke saath nahi badhta (dekhna free hai). Roz 8–9 se zyada stories banani hon to Cloudflare **Workers Paid ($5/month)** le lo; tab extra AI ~₹1 per story padta hai, aur `PBKDF2_ITERATIONS` ko 100000 kar sakte ho. Ek ₹299 pass hi ye kharcha cover kar deta hai.

> Paid video models (Kling, LTX, Wan, Seedance…) Workers AI pe hain, lekin per second paise lagte hain. Ye app unke bina "cinematic" feel deta hai. Baad me kisi ek scene ko video model se animate karna ho to `renderScene` me add kar sakte ho.

## Setup (ek baar, ~15 minute)

Zaroorat: Node.js 18+, ek Cloudflare account, aur Razorpay account (SmartTrader wala hi chalega).

```bash
cd sapnareel
npm install
npx wrangler login                          # browser me Cloudflare login

npx wrangler d1 create sapnareel            # output me "database_id" aayega
# ↑ us id ko wrangler.jsonc me dono jagah REPLACE_WITH_YOUR_D1_ID ki jagah paste karo

# R2 (optional): pictures/awaaz abhi D1 me save hote hain (src/media.js), isliye R2 ke bina bhi chalta hai.
# Baad me R2 chahiye to: Dashboard me R2 enable karo, `npx wrangler r2 bucket create sapnareel-media`,
# aur wrangler.jsonc me r2_buckets wali line uncomment karo.

npm run db:init                             # D1 me saari tables banao
```

### Secrets (password/keys — kabhi code me mat likhna)

```bash
openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET    # login cookies sign karta hai (zaroori)
npx wrangler secret put ADMIN_EMAILS             # aapka email (admin dashboard); secret hai taaki public repo me na dikhe
npx wrangler secret put RAZORPAY_KEY_ID          # rzp_test_... (pehle test) ya rzp_live_...
npx wrangler secret put RAZORPAY_KEY_SECRET      # Razorpay Dashboard → Account & Settings → API Keys
npx wrangler secret put RAZORPAY_WEBHOOK_SECRET  # neeche webhook step me jo text rakhoge, wahi
npx wrangler secret put RESEND_API_KEY           # email login code + "password bhool gaye" (resend.com, free)
npx wrangler secret put GDRIVE_CLIENT_ID         # optional: Google Drive (neeche "Google Drive" section)
npx wrangler secret put GDRIVE_CLIENT_SECRET
npx wrangler secret put ADMIN_PHONES             # optional: admin mobile number(s), comma se alag (phone login ke liye)
```

**Sabse aasaan setup — app ke andar:** `ADMIN_EMAILS` (Cloudflare secret) daal ke us email se login karo →
`https://kahanitv.docbrisk.com/#/setup`. Wahan Google client, Razorpay keys (+ webhook secret banane ka button),
Resend key, business details aur Firebase seedhe app me daal sakte ho — keys aapke D1 me encrypt hokar save
hoti hain (`src/settings.js`), dobara kabhi dikhti nahi, aur **Check** button Razorpay/Resend ko try karke batata
hai kya kami hai. Cloudflare me daali value app wali se upar rehti hai.

**Sab set hua ya nahi:** admin login karke `https://kahanitv.docbrisk.com/#/setup` kholo — har cheez ✓ / ✗ ke saath
dikhti hai aur kya missing hai (jab tak koi admin set nahi, koi bhi logged-in user ye page dekh sakta hai).

### Apni details (Cloudflare dashboard → sapnareel → Settings → Variables and Secrets, type *Text*)

- `ADMIN_EMAILS` / `ADMIN_PHONES` (secrets, upar dekho): aapka email / mobile → bina pass full access + `#/admin` dashboard (revenue, users) + kisi bhi story ko delete. **Stories sirf admin banate hain**: Create button, naye episode, AI awaaz jodna aur video banana sirf inhi ko dikhta hai (server bhi baaki sabko 403 deta hai). Users sirf dekhte hain.
- `BUSINESS_NAME`, `SUPPORT_EMAIL`, `SUPPORT_PHONE`, `BUSINESS_ADDRESS`: Contact/Terms/Refund pages pe dikhte hain.
- `MAIL_FROM`: login code + password-reset email ka sender (Resend me verified domain), jaise `KahaniTV <login@docbrisk.com>`.

`wrangler.jsonc` me `"keep_vars": true` hai, isliye dashboard me daale variables Git deploy pe mitte nahi.

```bash
npm run deploy        # app khulega: https://kahanitv.docbrisk.com (aur https://sapnareel.<aapka-naam>.workers.dev)
```

`kahanitv.docbrisk.com` (aur purana `sapnareel.docbrisk.com`) `wrangler.jsonc` ke `routes` me set hai. docbrisk.com isi Cloudflare account pe hona chahiye (SmartTrader ka `erp.docbrisk.com` bhi wahi hai); pehle deploy pe DNS record aur SSL apne aap ban jaate hain (pehli baar 1–5 minute lag sakte hain). Doosra address chahiye to `routes` me `pattern` badal do.

### Login: "Continue with Google" + email code (dono free)

Login page pe **Continue with Google** button aur **email pe 6-digit code** aata hai (password nahi chahiye).
Mobile OTP aur email+password neeche "Other ways" me hain.

**Google login** — ERP wala hi Google OAuth client (`GDRIVE_CLIENT_ID` / `GDRIVE_CLIENT_SECRET` secrets):
1. https://console.cloud.google.com → ERP wala project → **APIs & Services → Credentials** → ERP ka
   *OAuth 2.0 Client ID* (Web application) kholo.
2. **Authorized redirect URIs** me add karo: `https://kahanitv.docbrisk.com/api/auth/google/callback`
   aur **Authorized JavaScript origins** me `https://kahanitv.docbrisk.com` (Google One Tap ke liye) → Save.
3. **OAuth consent screen** (Google Auth Platform → Audience): *Publishing status* **In production** hona chahiye.
   *Testing* me sirf "test users" login kar paate hain. Login ke scopes (`openid email profile`) ke liye
   Google verification nahi maangta.
4. Google ke login page pe consent screen ka **app naam** dikhta hai (abhi ERP wala). Badalna ho to
   Google Auth Platform → Branding me badlo — ye naam ERP ke Google login pe bhi dikhega.
   Branding → *Authorized domains* me `docbrisk.com` hona chahiye.

**Email code** — Resend free (3,000 email/mahina, 100/din):
1. https://resend.com pe account → **Domains → Add domain** → `docbrisk.com` → jo DNS records dikhaye
   wo Cloudflare DNS me daalo → Verify.
2. **API Keys → Create** → `npx wrangler secret put RESEND_API_KEY` (ya dashboard me Secret).
3. Dashboard me Text variable `MAIL_FROM` = `KahaniTV <login@docbrisk.com>`.

**Google One Tap** — site kholte hi (logged-out) Google ka "Continue as …" popup aata hai: ek tap = account ready.
Iske liye upar wala *Authorized JavaScript origins* zaroori hai. Naam ka step nahi hai: naam Google/email se
apne aap aata hai (`ravi.kumar99@…` → "Ravi Kumar", phone → "User 1234"); Account page pe **Edit** se badlo.

Code 10 minute chalta hai, 5 galat try ke baad naya maangna padta hai, ek email pe 30 sec me ek hi code.
Google ya code se login karne wala usi email ke purane account me hi login hota hai.

### Phone number + OTP login (Firebase, SMS ka paisa lagta hai)

Ye set ho to login page ke "Other ways" me **Mobile number + OTP** aata hai (Google/email code set na ho to
yahi pehle dikhta hai). OTP SMS Google Firebase bhejta hai — DLT registration ki zaroorat nahi.

1. https://console.firebase.google.com → **Add project** → apna ERP wala Google Cloud project chuno
   (ya naya project). Google Analytics band rakh sakte ho.
2. **Build → Authentication → Get started → Sign-in method → Phone → Enable → Save.**
3. **Authentication → Settings → Authorized domains → Add domain:** `kahanitv.docbrisk.com`
4. **Project settings (⚙️) → Your apps → Web (`</>`)** → naam `sapnareel` → Register.
   Jo config dikhega usme se `apiKey` aur `projectId` copy karo (ye public values hain, secret nahi).
5. Cloudflare → Workers & Pages → **sapnareel** → Settings → Variables and Secrets → Add (type *Text*):
   `FIREBASE_API_KEY` = apiKey, `FIREBASE_PROJECT_ID` = projectId → Deploy.
   (`FIREBASE_AUTH_DOMAIN` optional; default `<projectId>.firebaseapp.com`.)
6. SMS ka kharcha: asli users ko OTP bhejne ke liye Firebase project ko **Blaze (pay as you go)** plan pe
   rakhna padega; har SMS ka chhota charge lagta hai (rate Firebase/Google Cloud pricing page pe).
   Testing ke liye Authentication → Sign-in method → Phone → *Phone numbers for testing* me
   apna number + fixed OTP daal sakte ho (SMS nahi jaata, paisa nahi lagta).

Jab tak ye do variables nahi daale, login page email/password wala hi dikhata hai.
Server Firebase ka ID token Google ki public keys se verify karta hai (`src/phone.js`), phir apna session cookie deta hai.

Purana database (Dec 2026 se pehle bana) deploy ke baad pehli request pe apne aap update ho jaata hai
(`src/migrate.js`: email optional + phone column). Haath se karna ho to:
`npx wrangler d1 execute sapnareel --remote --file=migrations/0001_phone_login.sql`

### Cashfree Autopay setup (abhi yahi use hota hai)

Cashfree ki keys hon to app **Cashfree** se autopay chalata hai (Razorpay ki zaroorat nahi). Sab kuch **https://kahanitv.docbrisk.com/#/setup → "2. Cashfree"** se hota hai, Cloudflare dashboard ki zaroorat nahi:

1. Cashfree dashboard (merchant.cashfree.com) me KYC poora karo, aur **Subscriptions** product activate karwao (Support form se).
2. **Developers → Whitelisting** me domain `kahanitv.docbrisk.com` add karo.
3. **Payment Gateway → Developers → API Keys**: App ID aur Secret key #/setup pe paste karke Save. Test keys = sandbox (nakli paisa), live keys = asli paisa; app khud pehchaan leta hai (`CASHFREE_ENV` se badal sakte ho).
4. **Developers → Webhooks → Add** (Subscriptions): `https://kahanitv.docbrisk.com/api/billing/cashfree/webhook`, saare subscription events. Signature Cashfree ki Secret key se check hota hai (alag webhook secret mile to `CASHFREE_WEBHOOK_SECRET` me daalo).
5. #/setup pe **Check** dabao: keys sahi hon aur Subscriptions chalu ho to "Keys work … plan ready" aayega (₹299 / 2 hafte ka plan app khud bana leta hai).
6. **Switch payments on** dabao. Tab tak Premium "coming soon" dikhta hai (`PAYMENTS_PAUSED`).

Kaise chalta hai (`src/cashfree.js`, `src/autopay.js`):
- UPI Autopay me 15 din ki frequency nahi hoti, isliye pass **14 din** ka hai (UPI ka "fortnightly").
- Naya user: mandate ke saath ₹1 (1 din trial), phir ₹299 har 14 din. Trial le chuka + pass chal raha: ₹1 check (wapas), pass khatam hote hi ₹299. Trial le chuka + koi pass nahi: aaj ₹299, phir har 14 din.
- Mobile number aur email Cashfree ko chahiye; jo login me nahi hai wo Plans page pe poocha jaata hai.
- Checkout Cashfree ke page pe hota hai, phir `/api/billing/cashfree/return` se user `#/plans/done` pe wapas aata hai.
- Har payment uske Cashfree `payment_id` se sirf ek baar credit hota hai: webhook, return page, aur Plans/Account page khulne pe Cashfree se jaanch (minute me ek baar) — webhook chhoot jaaye to bhi din jud jaate hain.
- Cancel: account page → Cancel autopay (Cashfree pe bhi cancel hota hai). User UPI app se cancel kare to webhook se status update hota hai.

### Razorpay setup (SmartTrader jaisa; Cashfree ho to zaroori nahi)

App sirf **Autopay** bechta hai, isliye `RAZORPAY_KEY_ID` + `RAZORPAY_KEY_SECRET` dono zaroori hain aur Razorpay account pe **Subscriptions** chalu hona chahiye (neeche "Autopay" section).

1. **Pehle test mode:** Razorpay Dashboard ko Test Mode pe karo, `rzp_test_` key id/secret daalo, deploy karo, aur Plans page pe "Start ₹1 trial" karo. Account page pe pass "Active" aur Autopay "On · trial running" dikhna chahiye.
2. **Webhook (zaroori — har 14 din wale debit isi se aate hain):** Dashboard → Settings → Webhooks → Add New Webhook
   - URL: `https://kahanitv.docbrisk.com/api/billing/webhook`
   - Secret: koi lamba random text (wahi `RAZORPAY_WEBHOOK_SECRET` me)
   - Events: `subscription.authenticated`, `subscription.activated`, `subscription.charged`, `subscription.pending`, `subscription.halted`, `subscription.cancelled`, `subscription.completed`

   Ek debit se din sirf ek baar judte hain.
3. **Auto-capture:** Settings → Payment Capture → Automatic hona chahiye (default yahi hota hai).
4. **Live:** Razorpay website verification me ye pages maangta hai — app me already hain: `/#/contact`, `/#/terms`, `/#/privacy`, `/#/refund`, `/#/delivery` (footer me links). Inhe ek baar padh kar apne hisaab se edit kar lo (`public/policies.js`). Phir live keys (`rzp_live_`) daal kar dobara `npm run deploy`.

**SmartTrader ke saath ek hi Razorpay account:** har KahaniTV payment pe `notes.product = "sapnareel"` lagta hai aur SmartTrader `smarttrader-erp` lagata hai. Dono apps doosre ke payments ignore karte hain, isliye dono ka webhook ek hi account me alag-alag URL pe add kar sakte ho.

### Plans aur price badalna

`src/access.js` me `PLANS`:

```js
trial: { label: "1-day trial", paise: 100,   days: 1 },   // ₹1, autopay ke saath, ek account pe ek baar
pass:  { label: "14 days",     paise: 29900, days: 14 },  // ₹299, har 14 din apne aap (UPI fortnightly)
```

- Price **final** hai (GST alag nahi joda jaata). GST registered ho to apne CA se pooch lo ki price GST-inclusive rakhna hai ya upar se jodna hai.
- Ek baar wala (bina autopay) pass ab nahi bikta — sirf Autopay. Agar koi autopay cancel kar de to paid din khatam hone pe banner "Turn on autopay (₹299 / 14 days)" dikhata hai.

### Autopay (har 14 din apne aap ₹299) — Razorpay wala tareeka

Plans page pe sirf ek card hai — **"Start ₹1 trial"**:

| User | Aaj | Phir |
|---|---|---|
| Naya (trial nahi liya) | ₹1 (1 din trial) + autopay mandate | 24 ghante baad ₹299, phir har 14 din ₹299 |
| Trial le chuka, pass chal raha hai | sirf mandate (Razorpay ka chhota refundable check ho sakta hai) | pass khatam hote hi ₹299, phir har 14 din |
| Trial le chuka, koi pass nahi | ₹299 | har 14 din ₹299 |

- Har successful debit = +14 din. User account page se ek tap me **Cancel autopay** kar sakta hai; jitne din ka paisa diya hai wo chalte rehte hain.
- Debit fail ho to Razorpay retry karta hai; app banner dikhata hai "Autopay could not debit…". Baar-baar fail ho to autopay band ho jaata hai aur user dobara "Turn on autopay" kar sakta hai.
- Account page pe autopay status + agla debit date, admin dashboard pe "Autopay on" count.

**Setup (ek baar):**
1. Razorpay Dashboard me **Subscriptions** product chalu karwao (Dashboard → Subscriptions; zaroorat ho to Razorpay support se activate karwana padta hai). UPI Autopay / e-mandate ke liye bhi account pe activation chahiye.
2. Autopay ke liye `RAZORPAY_KEY_ID` + `RAZORPAY_KEY_SECRET` dono chahiye (sirf webhook-secret se nahi chalega).
3. Webhook me ye events bhi tick karo: `subscription.authenticated`, `subscription.activated`, `subscription.charged`, `subscription.pending`, `subscription.halted`, `subscription.cancelled`, `subscription.completed` (same URL `/api/billing/webhook`).
4. Razorpay **plan** (daily, interval 14, ₹299) app pehli baar khud bana leta hai aur D1 me yaad rakhta hai. Dashboard me khud banaya ho to uski id `RAZORPAY_PLAN_ID` var me daal do. Price badaloge to naya plan apne aap banega (purane subscribers purane plan pe rahenge).

**Test mode me zaroor check karo** (main yahan asli Razorpay se test nahi kar paya):
- ₹1 trial "addon" mandate ke saath kat raha hai, aur pehla ₹299 24 ghante baad aa raha hai.
- Webhook aane par account page pe naye din dikh rahe hain.

App har debit ko Razorpay ke payment id se sirf ek baar credit karta hai. Ye credit teen jagah se aa sakta hai: Checkout, webhook, aur subscription ke invoices ki jaanch. Invoices ki jaanch webhook aane par aur account page khulne par (minute me max ek baar) hoti hai. Isliye koi webhook chhoot jaaye to bhi din jud jaate hain.

### Phone pe

URL kholo → browser menu → **"Add to Home screen" / "Install app"** (ya header me "Install app" button).
Phone pe neeche tab bar hai: **Home · Reels · Create · Me**.

**Reels (`#/reels`)** — short-drama apps jaisa feed: upar swipe = agla episode (ek series ke episode kram se aate hain),
video khatam hote hi agla khud aa jaata hai. ❤ like, ＋ My List, 🔊 awaaz, ⤢ full player, ↗ share. Agla video pehle se
load hota hai. Bina pass wale ko har video ke 15 sec dikhte hain, phir "Start for ₹1". Computer pe j/k ya ↑/↓, space, m.

## KahaniTV: Story TV jaisa, usse behtar

**Series / episodes** — Create pe *Story type* = "Series" chuno: episode 1 cliffhanger pe khatam hota hai.
Story ke page pe **"Aage kya hua? Make episode N"**: AI pichhle episodes padh ke kahani aage badhata hai, wahi
characters aur wahi look (image prompts me same description), naya twist, phir cliffhanger. Chaho to likh do kya hona
chahiye. Ek series me 30 tak episode. Drive juda ho to naya episode bhi apne aap video ban ke Drive me jaata hai.

**Vertical (phone screen)** — nayi stories default me 9:16 hoti hain (video 720x1280), jaise short-drama apps. Purani /
"Wide" stories 16:9 rehti hain. Flux square picture banata hai, isliye prompt me subject ko beech me rakhne ko kehte hain.

**Player (`#/watch/:id`, public/watch.js)**
- tap = play/pause · double-tap left/right = 10 sec peeche/aage (scene story me pichla/agla scene) · dabaa ke rakho = 2x
- speed 0.75x / 1x / 1.25x / 1.5x / 2x (yaad rehti hai) · seek bar kheencho · full screen · picture-in-picture
- jahan chhoda tha wahin se shuru ("Resumed at 1:20 · Start over") — har device pe, kyunki server pe save hota hai
- episode khatam → "Up next" card, 5 sec me agla episode (band karne ka switch page pe) · Episodes sheet (☰)
- lock screen / headphone controls (Media Session) · keyboard: space/k, j/l ya ←/→, f, m, n (agla episode), < > speed
- ❤ like, ＋ My List, ↗ share; owner ke liye Download, Make video (Drive), Delete

**Home** — Trending hero, search, genre chips (mood), **Continue watching** (progress bar ke saath), **My List**,
**Top 10**, New episodes, My stories, aur har genre ki row. Har series ek poster card (episodes ki ginti, views).

**Logo** — `public/icons/icon.svg` (TV + speech bubble + play); PNG: 192, 512, maskable 512, apple-touch 180, favicon 32.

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
       → POST …/scenes/0/render ──►   Flux image                  ──►     Workers AI → R2
       → (saath-saath) Kokoro awaaz phone par banti hai
       → PUT …/scenes/0/audio   ──►   WAV save                    ──►     Drive / R2 / D1
       → … har scene ke liye …
       → POST …/finish          ──►   status = ready              ──►     D1
Watch  → GET /api/stories/:id   ──►   scenes list                 ──►     D1
       → GET /media/…           ──►   image / mp3                 ──►     R2
Player: Ken Burns zoom/pan + crossfade + subtitles + narration + music (browser me)
Export: Canvas pe same animation + narration + music → MediaRecorder → .mp4/.webm download
```

Har scene alag request me banta hai, isliye free plan ki CPU/time limits me fit rehta hai, aur beech me fail ho jaaye to **Continue** se wahi se aage badhta hai.

**Speed (pehli baar khulne par):** `index.html` code download hote hi `/api/config`, `/api/auth/me` aur `/api/stories` saath-saath maang leta hai (`window.__early`, `lib.js` ka `api()` inhe ek baar use karta hai). Home ke saare modules `<link rel="modulepreload">` se ek saath aate hain: **naya module `app.js` me seedha import karo to uska link bhi `index.html` me jodo.** Watch, Create aur Quality Check ka code tabhi aata hai jab woh page khule (aur watch.js page load ke baad chupchaap). Hindi ke liye phone ka apna Devanagari font use hota hai; Mukta sirf English letters ke liye. Bina login wale visitors ko `/api/stories` edge cache se milta hai (60 s). Posters aur episode list cover ki chhoti copy (`<cover>-s.webp`, 360 px, ~20 KB) dikhate hain: `app_import.py` ise khud banata hai, purane covers ke liye `python3 studio/thumbs.py`; chhoti copy na ho to server poori picture par bhej deta hai. Dheemi 4G phone par home ki main picture ~4.6 s se ~2.3 s me aati hai.
## Files

- `src/index.js` — router + stories API (script, image, voice, storage)
- `src/auth.js` — signup/login/logout, password reset, sessions, admin check
- `src/billing.js` — Razorpay webhook, payment history, admin stats
- `src/autopay.js` — Autopay (Razorpay Subscriptions): start/verify/cancel, webhook events, invoice check
- `src/access.js` — plans + prices, pass extend karna, Razorpay API helper
- `src/media.js` — pictures/awaaz kahan save hon (R2 → Google Drive → D1) aur serve karna
- `src/drive.js` — Google Drive connect, media upload, roz ka backup
- `src/util.js` — helpers (HMAC, rate limit, JSON)
- `schema.sql` — D1 tables (`users`, `payments`, `subscriptions`, `settings`, `stories`, `scenes`, `password_resets`, `rate_limits`)
- `public/app.js` — router, Home, Create, Watch
- `public/account.js` — Login/Signup, Plans + Razorpay Checkout, Account, Admin
- `public/player.js` — player + video export
- `public/music.js` — background music composer
- `public/policies.js` — Contact/Terms/Privacy/Refund/Delivery pages (templates — apne hisaab se edit karo)
- `public/fx3d.js` — 3D look: home ka ghoomta cube banner, card tilt, icon flip (scroll wale 3D effects `style.css` ke aakhir me; "reduce motion" par sab band)
- `public/sw.js` — offline cache
- `wrangler.jsonc` — Cloudflare bindings + settings
- `src/login.js` — Google login + email code
- `src/setup.js` — `#/setup` checklist
- `src/video.js` — story video → Google Drive (chunked upload)
- `src/settings.js` — `#/setup` pe daali keys (encrypted, D1)
- `src/phone.js` — Firebase phone-OTP token check
- `public/vendor/` — Firebase web SDK (Apache-2.0), self-hosted
- `src/migrate.js` + `migrations/` — purane database ko apne aap naya banata hai

## Google Drive (aapka Google One / AI Pro storage)

Drive connect karne par:
- **Story ki video file** (MP4/WebM, 720p) Drive me `KahaniTV/media` me save hoti hai: story bante hi
  app **apne aap** video banana shuru kar deta hai (story page pe chalti dikhti hai). Tab band ho gaya ho to
  story page ka **🎬 Make video (Google Drive)** button, ya admin page ka **Make N missing videos** button
  (saari bachi stories ek ke baad ek). Browser story ko video me record karta hai (story jitna time, tab khula rakhna), phir
  8 MB ke tukdon me Worker ke through Drive me upload hota hai. Uske baad **sab log wahi video Drive se
  dekhte hain** (seek bhi chalta hai) aur **⬇ Download video** bhi Drive wali file deta hai.
  ~1 minute ki story ≈ 10–20 MB. Story delete karo to Drive se video bhi hat jaati hai.
- **Nayi stories ki pictures + awaaz** aapke Drive me `KahaniTV/media` folder me save hoti hain. App unhe Worker ke through dikhata hai, aur Cloudflare ka edge cache copy rakhta hai, isliye Drive se har file ek region me lagbhag ek hi baar padhi jaati hai.
- **Roz database ka backup** (users, payments, autopay, stories) JSON file ban kar `KahaniTV/backups` me jaata hai (roz 07:47 IST, last 30 rakhe jaate hain). Admin page pe **Back up now** button bhi hai.
- Drive connect nahi hai ya upload fail ho jaaye, to picture/awaaz D1 me save hoti hai, app rukta nahi. Aisi purani
  files admin page ke **Move … older files to Drive** button se, studio ke har import ke baad wale Drive flush (`POST /api/studio/import-step`: videos ke baad 6-6 files) se, aur roz cron se (8 files) Drive me chali jaati hain. Ek request me database queries ki limit hai, isliye chhote hisse.
  R2 bind karoge to R2 sabse pehle use hoga. Video sirf Drive me save hoti hai.
- Users ka login/payment data hamesha D1 me hi rehta hai. Drive database nahi hai, sirf files rakhta hai.
- Permission sirf `drive.file` hai: app sirf apni banayi files dekh sakta hai, aapki baaki Drive nahi.
- Backup me password hash aur emails hote hain; `KahaniTV` folder kisi ke saath share mat karna.

**Setup — SmartTrader ERP wala Google OAuth client hi use hota hai (~3 minute):**
1. https://console.cloud.google.com → ERP wala project → **Google Auth Platform → Clients** → ERP ka Web client kholo.
2. **Authorized redirect URIs → Add URI:** `https://kahanitv.docbrisk.com/api/admin/drive/callback` → **Save**. (ERP ka `https://erp.docbrisk.com/api/gdrive/callback` waisa hi rehne do.)
3. Cloudflare → Workers & Pages → **sapnareel** → Settings → Variables and Secrets → type **Secret**:
   - `GDRIVE_CLIENT_ID` = ERP wale client ka Client ID
   - `GDRIVE_CLIENT_SECRET` = uska Client secret. Purana secret na mile to Google me client pe **Add secret** se naya bana lo; ERP ka purana secret chalta rehta hai.
4. App me admin email se login → `#/admin` → **Connect Google Drive** → apna Google account → Allow. Google ke page pe naam "SmartTrader ERP" dikhega, kyunki client wahi hai.

Same client hone se `drive.file` ke andar KahaniTV ko ERP ki banayi files bhi dikh sakti hain, par app sirf apne `KahaniTV` folder me kaam karta hai.

Alag client chahiye ho to naya OAuth client (Web) bana lo aur yahi do secrets usse bhar do.

`SESSION_SECRET` badaloge to Drive ka saved token khul nahi payega; bas dobara **Connect** kar dena. Har nayi connection naya `KahaniTV` folder banati hai (`drive.file` purane folder nahi dekh sakta), par purani files ka link D1 me yaad rehta hai, isliye wo bhi chalti rehti hain.

## API

| Method | Path | Kaun | Kaam |
|---|---|---|---|
| POST | `/api/stories/:id/video/start` | admin | `{type, size}` → Drive upload shuru |
| PUT | `/api/stories/:id/video/chunk?start=N` | admin | video ka 8 MB tukda → Drive |
| GET | `/media/:id/video.mp4` | sab | video Drive se stream (Range/seek; `?download=1`) |
| POST | `/api/admin/drive/move` | admin | D1 ki purani files Drive me (25 per call) |
| GET/POST | `/api/admin/settings` (+ `/check`, `/webhook-secret`) | admin | app me keys save / try karna |
| GET | `/api/admin/drive/videos-missing` | admin | bina video wali stories |
| GET | `/api/setup` | admin | setup checklist (kya set hai, kya missing; values kabhi nahi) |
| GET | `/api/auth/google` | sab | Google login (wapas `/api/auth/google/callback` → `#/signed-in/new\|ok`) |
| POST | `/api/auth/google/one-tap` | sab | `{credential}` — Google One Tap ID token → `{user, created}` |
| POST | `/api/auth/profile` | login | `{name}` — naam badlo |
| POST | `/api/auth/otp/send` / `otp/verify` | sab | `{email}` / `{email, code, name?}` — email code login |
| POST | `/api/auth/phone` | sab | `{id_token, name?}` — Firebase OTP ke baad; naya number turant sign up |
| POST | `/api/auth/signup` | sab | `{name, email, password}` |
| POST | `/api/auth/login` | sab | `{email, password}` |
| POST | `/api/auth/logout` | login | |
| GET | `/api/auth/me` | sab | logged-in user (ya `null`) |
| POST | `/api/auth/forgot` / `reset` | sab | password reset email / naya password |
| POST | `/api/billing/webhook` | Razorpay | signed `subscription.*` webhook → har debit pe +14 din |
| POST | `/api/billing/cashfree/webhook` | Cashfree | signed subscription events → status + har debit pe +14 din |
| GET | `/api/billing/cashfree/return?ref=` | — | Cashfree checkout ke baad: Cashfree se status padhta hai, `#/plans/done` pe bhejta hai |
| GET | `/api/billing/history` | login | payment history |
| GET | `/api/billing/autopay` | sab | autopay status (trial available, agla debit) |
| POST | `/api/billing/autopay/start` | login | Razorpay subscription banao → Checkout |
| POST | `/api/billing/autopay/verify` | login | Checkout signature (`payment_id\|subscription_id`) → trial/pass on |
| POST | `/api/billing/autopay/cancel` | login | aage ke debits band |
| GET | `/api/admin/stats` | admin | users, active passes, revenue |
| GET | `/api/admin/drive` | admin | Google Drive status |
| GET | `/api/admin/drive/connect` → `callback` | admin | Google login → Drive connect |
| POST | `/api/admin/drive/backup` / `disconnect` | admin | abhi backup / Drive hatao |
| GET | `/api/stories` | sab | catalogue (home) |
| POST | `/api/stories` | admin | `{idea, style, scenes, lang, voice, mood?, series?, format?}` → script; agla episode: `{continue_of, idea?, scenes}` (sirf owner) |
| POST | `/api/stories` + `script` | admin/studio | `{script: {title, mood?, scenes: [{narration, image_prompt, camera?}]}, lang, voice, format, style}` — apni likhi script, AI script nahi (agla episode: `{continue_of, script}`) |
| GET | `/api/stories/:id` | pass | story + scenes + episodes + likes/liked/saved + progress |
| POST | `/api/stories/:id/like` / `save` | login | `{on}` — like / My List (poori series pe) |
| PUT | `/api/stories/:id/progress` | pass | `{position, duration}` — Continue watching; naya watch = +1 view |
| POST | `/api/stories/:id/scenes/:idx/render` | admin | ek scene ki image |
| PUT | `/api/stories/:id/scenes/:idx/audio?voice=ai\|ai-male` | admin | phone par bani narration (WAV/MP3/WebM/Ogg, max 1.9 MB) save karo |
| POST | `/api/stories/:id/scenes/:idx/voice` | admin | `{voice}` — server ki English awaaz (Aura), jab device na bana sake |
| POST | `/api/stories/:id/finish` | admin | story ko home feed me daalo |
| DELETE | `/api/stories/:id` | owner/admin | story + media delete |
| GET | `/media/:key` | sab | R2 se image/audio |

"admin" wale sab rasto par `Authorization: Bearer <STUDIO_TOKEN>` bhi chalta hai (neeche **Studio** dekho).
"pass" = login + active pass (ya admin). Errors: `401 {code:"login"}`, `402 {code:"plan"}`.

## Security notes

- Passwords: PBKDF2-SHA256 + salt (hash me iteration count save hota hai; setting badhaoge to agle login par hash apne aap upgrade).
- Login cookie: HttpOnly, SameSite=Lax, HMAC-signed; password badalne par purane sessions band.
- Login/signup/reset/payment par rate limits (D1).
- Pass tabhi on hota hai jab Razorpay ka signature (Checkout: `payment_id|subscription_id`) ya signed webhook sahi ho, subscription hamara ho (`notes.product`), aur wo payment id pehle credit na hua ho.
- Images/audio (`/media/*`) public URLs hain (home ke covers ke liye). Poori story ki list aur player pass ke peeche hain.

## Naam ke baare me

App ka naam **KahaniTV** hai (pehle "SapnaReel", phir kuch der "KahaniTV").
Dhyan rahe: Play Store pe **"Kahaani TV"** (double aa, Echo Wave Innovations) naam ka short-drama app already hai —
spelling me sirf ek "a" ka farak hai aur bolne me same lagta hai, isliye confusion/naam pe complaint ka risk hai.
YouTube pe "Best Kahani TV" stories channel aur Pakistan me "Geo Kahani" channel bhi hai. Launch se pehle:

1. **IP India trademark search** (ipindiaonline.gov.in → Trade Marks → Public Search) me "KahaniTV", "Kahaani TV",
   "Kahani" check karo, class 9 (apps) aur class 41 (entertainment).
2. Domain (`kahanitv.com` / `.in`) aur Play Store / App Store pe naam check karo.
3. Pasand aaye to trademark file kar do (individual/startup ke liye fee kam hai).

Andar ke naam (Worker `sapnareel`, D1 `sapnareel`, purana address `sapnareel.docbrisk.com` (naya `kahanitv.docbrisk.com`; dono chalte hain), cookies, Razorpay `notes.product`)
jaan-boojh ke nahi badle: unhe badalne se deploy, purane login aur payment matching toot jaate.
Dikhne wala naam: `public/index.html`, `public/manifest.webmanifest`, `public/policies.js`, emails (`src/login.js`, `src/auth.js`).

## Free AI awaaz (Hindi + English)

Story ki narration ab **bilkul free** hai: awaaz story banane wale ke apne phone/computer ke browser me banti hai,
server par nahi. Isliye na API key chahiye, na credits, na Workers AI ke neurons.

- **Model:** [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (Apache-2.0, commercial use allowed).
  Awaazein: Hindi aurat `hf_alpha`, Hindi aadmi `hm_omega`, English aurat `af_heart`, English aadmi `am_michael`.
- **Kaise:** `public/voice-worker.js` (Web Worker) eSpeak NG se shabdon ki awaaz (phonemes) nikalta hai, ONNX Runtime Web
  me Kokoro chalata hai aur WAV banata hai. `public/voice.js` har scene ki WAV `PUT …/scenes/:idx/audio` se save karta hai.
  Images server par bante rehte hain aur awaaz saath-saath phone par, isliye zyada time nahi lagta.
- **Pehli baar** lagbhag **125 MB** download hota hai (model Hugging Face se, baaki is app se), phir browser cache me rehta hai.
  Test me (laptop jaisa CPU): pehli line download + load ke saath ~12 s, uske baad ek scene kuch second.
  Purane/sasta phone par zyada time lag sakta hai.
- **Video me awaaz:** narration story ke saath save hoti hai, isliye Drive wali video me bhi record hoti hai.
- **Purani stories:** watch page par owner ko **🎙 Add AI voice (free)** button dikhta hai (aurat/aadmi chuno).
  Awaaz jud jaati hai aur Drive wali video dobara ban jaati hai.
- **Agar device na chala sake** (bahut purana browser, download fail): English ke liye server ki Aura awaaz aati hai,
  Hindi ke liye device ki apni Hindi voice (live) padhti hai, aur baad me button se AI awaaz jod sakte ho.
- **Kyun Piper nahi:** Piper ki Hindi awaazein (Priyamvada, Pratham) CC BY-NC-SA (non-commercial) license par hain,
  aur KahaniTV paid app hai. Inworld/ElevenLabs jaisi Hindi awaazein paid hain.
- Licenses aur source: `public/vendor/NOTICE.md` (eSpeak NG GPL-3.0 hai; uska license text `public/vendor/piper/` me hai).

## Quality Check agent (#/admin/quality) aur AI keys

**AI keys:** #/setup → "5. AI keys" me Claude (console.anthropic.com), Gemini, OpenAI, ElevenLabs ki keys daal sakte ho — encrypted save hoti hain, kabhi bhi badal sakte ho, **Check** se test hoti hain.

**Quality Check** (Admin dashboard → Quality Check), har series ke liye:
- **AI script review:** Claude (key na ho to Gemini) poori series padhta hai aur 3-3 episode ka review karta hai — plot hole, continuity, logic, Hindi, hook, cliffhanger. Har episode ko 0–10 score, har problem ke saath us scene ki **nayi narration** (edit kar sakte ho). Poori series har baar saath jaati hai (prompt cache se sasta).
- **Sound & picture check:** aapke browser me hi har episode ki file naapi jaati hai — loudness (phone ke liye ~-14/-16), clipping, 2.5 s se lambi khamoshi, kaala screen, 10 s tak ruki picture, resolution, file ka size. Server ka kharcha zero.
- **Approve fix / Queue re-make:** fix studio ke liye queue hota hai. Studio me `STUDIO_KEY=… node studio/qc.mjs` approved fixes uthata hai, series JSON me lagata hai, sirf badle scene ki awaaz/clips dobara banata hai, film banata hai, app me daalta hai, video turant Google Drive bhejta hai (database nahi bharta) aur fix "done" karta hai. `--dry` se pehle dekh lo.
- Code: `src/quality.js` (API + tables `qc_reports`, `qc_fixes`), `src/claude.js` (Anthropic SDK, model `claude-opus-5-5`, refusal pe server-side fallback), `src/gemini.js`, `public/quality.js`, `studio/qc.mjs`.

## Studio: team ki likhi series upload karna

`studio/` folder se KahaniTV team apni likhi hui series (jaise `studio/series/aakhri-chitthi.json`) seedha app par daal sakti hai,
bina kisi ke login ke:

- Script hum khud likhte hain (narration Hindi me, image_prompt English me, har scene me kirdaar ka same hulia,
  taaki har tasveer me wahi chehra/kapde lage). Isliye script ke liye AI neurons nahi lagte.
- Tasveerein server par Workers AI (Flux) banata hai: ~170 neurons per scene, yaani 8 scene ke 3 episode ≈ 4,100 neurons.
- Awaaz `studio/voice.mjs` computer par banata hai (wahi free Kokoro jo app me hai), phir `PUT …/audio` se upload.
- Kaam ruk jaye (jaise roz ki free limit khatam), to dobara chalao: `studio/.state/` se wahi se aage badhta hai.

```bash
# ek baar: lamba random token Cloudflare secret me (32+ characters)
openssl rand -hex 32            # isse copy karo
npx wrangler secret put STUDIO_TOKEN

cd studio && npm install
KAHANITV_URL=https://kahanitv.docbrisk.com STUDIO_TOKEN=... node upload.mjs series/aakhri-chitthi.json
node upload.mjs series/aakhri-chitthi.json --voice-only   # sirf awaaz banao, pehle sun lo
```

Token wala "KahaniTV Studio" account (`studio@kahanitv.invalid`, bina password) sirf apni stories bana/badal sakta hai:
admin page, payments, users kuch nahi. Band karna ho to `STUDIO_TOKEN` secret delete kar do.

### Cinematic film (MP4) banana: `studio/film.mjs`

Ek series ke har episode ki poori vertical film (1080×1920, phone/Reels/Shorts ke liye) computer par banti hai:

- **Tasveerein:** Workers AI ka `flux-2-klein-4b` (768×1344, seedha vertical). Har scene ke `refs` (jaise `"1.1"` = episode 1 scene 1)
  pichhli tasveerein reference ki tarah bhejte hain, isliye Meera/Harish ka chehra aur kapde har scene me wahi rehte hain.
- **Awaaz:** wahi free Kokoro (`voice.mjs`).
- **3D motion (`motion.py`):** har tasveer ki depth (Depth Anything V2 Small, Apache-2.0, CPU par) nikal ke camera asli 3D me chalta hai:
  dolly (aage/peeche) ya truck (side me), jisme paas ki cheezein door ke pahadon se tez sarakti hain. Upar se scene ka `fx`:
  `fog` (udta kohra), `dust` (roshni me dhool), `embers` (chingariyan), `flicker` (lamp), `glow` (dhoop ki chamak).
  `--flat` dene par purana 2D zoom/pan. Iske liye `pip install numpy opencv-python-headless onnxruntime`.
- **Film:** scenes ke beech cross-fade, Hindi subtitle (Noto Sans Devanagari, complex shaping),
  title card, "अगले एपिसोड में…"/"समाप्त" card, halka music (sine waves se, apna banaya), vignette aur film grain.
- **Series ki settings (sab optional):** `cast` me har kirdaar ka `look` (ek line me chehra aur kapde): pehle uska saaf portrait
  banta hai, aur jis scene ke `refs` me uska naam ho, use wo portrait aur `look` dono milte hain (prompt me sirf naam likhna kaafi).
  `voice_speed` (jaise 0.9, dheemi awaaz), `pause` (har line ke baad kitne second ruke, default 0.9), `recap: true`
  (har episode pichhle episode ke aakhri scene se "पिछले एपिसोड में…" ke saath shuru hota hai), `grade` (ffmpeg colour, jaise
  thanda horror look), aur episode ka `mood: "horror"` (neeche dissonant drone aur dhadkan). Misaal: `series/109vi-seedhi.json`.

```bash
sudo apt install -y ffmpeg fonts-noto-core
cd studio && npm install
CF_ACCOUNT_ID=... CF_API_TOKEN=... node film.mjs series/aakhri-chitthi.json          # sab episodes
node film.mjs series/aakhri-chitthi.json --episodes 2                                 # sirf episode 2
```

`CF_API_TOKEN` ko sirf *Workers AI* permission chahiye. Films `studio/.state/<series>-episode-N.mp4` me bante hain.
