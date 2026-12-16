# Smart Form Bot 🤖

Ye bot andhere me teer nahi chalata. Admin jo **Target URL** set kare, bot use
khud kholta hai, page ko dekhta hai ki kya-kya maang raha hai (mobile, email,
OTP, password, date of birth, photo, checkbox...), phir Telegram user se
**sirf wahi** maangta hai jo page ko chahiye. Bhar ke submit karta hai, agla
page aaye to phir dekhta hai (OTP page → OTP maangega), aise step-by-step
pura karta hai. Ant me result + screenshot bhejta hai.

Challenge aaye to bhi sambhalta hai: image grid ka screenshot bhej kar number
puchhta hai, math sawal khud solve karta hai, asli captcha (reCAPTCHA /
Turnstile / hCaptcha) tumhare captcha solver API se solve karata hai — bot
khud checkbox click nahi karta.

**Open source (MIT License)** — koi bhi deploy karke use kar sakta hai.

---

## 🚀 Deploy — ek command

### VPS / Ubuntu (halka LITE install — Chromium download nahi hota)

```bash
curl -fsSL https://raw.githubusercontent.com/11stanuserid-gif/Botrix/main/install-vps.sh | bash
```

### Android phone (Termux)

```bash
curl -fsSL https://raw.githubusercontent.com/11stanuserid-gif/Botrix/main/install-android.sh | bash
```

> Phone par bhi chalega: bot halka hai, Chromium is machine par install
> hi nahi hota — browser alag server se API se chalta hai (neeche dekho).
> Phone ko jagaye rakhne ke liye `termux-wake-lock` chalao aur Termux band mat karo.

### Apne computer par (Linux/Mac, Node 22+ chahiye)

```bash
git clone https://github.com/11stanuserid-gif/Botrix.git
cd Botrix
bash install.sh
```

### Docker se (LITE — bina Chromium, halki image)

```bash
git clone https://github.com/11stanuserid-gif/Botrix.git
cd Botrix
touch .env
docker compose -f docker-compose.lite.yml up -d --build
docker compose -f docker-compose.lite.yml logs -f
```

> Local Chromium chahiye (badi machine/VPS, browser isi machine par) to
> installer me `--with-chromium` lagao, ya full Docker chalao:
> `docker compose up -d --build` (pehli baar Chromium download hoga,
> image bhari hogi). Phir admin panel me Browser Mode = Local karo.

## 🔗 Setup (pehli baar, 1 minute)

Bot chalu hote hi logs me ek **one-time setup link** aayega:

- Apne device par ho to: `http://localhost:3102/setup/...`
- VPS par ho to: `http://SERVER-IP:3102/setup/...` (firewall me port 3102 khula rakho)

Link browser me kholo aur dalo:

1. **Bot token** — Telegram me @BotFather se banao
2. **Admin ID** — tumhari Telegram user ID (number)
3. **Website password** — admin panel ke liye

Token verify hote hi bot live ho jayega aur setup link expire ho jayega.
`.env` file chhune ki zaroorat nahi.

> ⚠️ Shuru me bot **sirf admin ke liye** chalega, baaki sabko maintenance
> message milega. Jab sab ready ho jaye, admin panel me **👥 User Panel ON**
> kar do — tab sab users bot use kar payenge. Ek tap me wapas OFF bhi hota hai.

## 🛠️ Admin Panel — do jagah, dono se sab change hota hai

### Telegram se
Bot ko `/admin` bhejo (sirf admin ID ko khulega).

### Website se
Browser me kholo: `http://localhost:3102/` ya `http://SERVER-IP:3102/`
Password se login karo. Website se **sab kuch change** hota hai, sirf dekhna nahi:

| Cheez | Website + Telegram dono se |
|---|---|
| 👥 User Panel ON/OFF | ✅ ek tap |
| 🎯 Target URL | ✅ |
| 🧩 Captcha keys + solver base URL | ✅ |
| 🔀 Proxy (API ON/OFF, key, base, proxy line) | ✅ |
| 🌐 Chromium Mode (API/Local) + base URL + API key + Test Connection | ✅ |
| 👥 Users — points dena, block/unblock, sabko bonus | ✅ |
| 💳 UPI ID + packs, pending payment approve/reject | ✅ |
| 🚪 Channel gate (channels + ON/OFF) | ✅ |
| 🤝 Refer bonus, 📊 Daily report ON/OFF | ✅ |
| 🔑 License (global expiry + keys banana/revoke) | ✅ |
| 📢 Broadcast sab users ko | ✅ |
| ❤️ Solver/proxy health + proxy IP test | ✅ |
| 🎂 Auto DOB / 👤 Auto Name / 🖥 Desktop Mode | ✅ |
| 🤖 **Bot token change** (bot naye token se restart) | ✅ website se |
| 👑 **Admin ID change** | ✅ website se |
| 🔐 Website password change | ✅ website se |
| 📜 Logs, 🔄 Bot restart | ✅ |

Saare changes **live apply** hote hain, restart ki zaroorat nahi
(token change par bot khud naye token se restart ho jata hai).

## 👤 Users ke liye features

- 🚀 Start — form bharna shuru (1 point per run, naye user ko 3 free)
- 💰 Wallet — balance, purane runs, saved details
- 🎁 Daily Bonus — roz streak ke hisaab se 1–5 points
- 🤝 Refer & Earn — dost join kare to points (default +5)
- 🛒 Buy Points — UPI se pay karo, UTR bhejo, admin approve kare to points
  (admin UPI ID set kare tabhi ON hota hai; auto-verify nahi hota)
- 🌐 Language — Hindi / English
- Queue position, fail ho to fresh IP se auto-retry (point sirf ek baar)
- License key `/redeem` se lagti hai (points + validity)

## 🌐 Chromium API mode (chhote device ke liye — default)

Fresh install par bot **Chromium API mode** me start hota hai: browser is
machine par install hi nahi hota, alag server se API key + base URL se
chalta hai. Isiliye bot phone (Termux) jaise chhote device par bhi chal
jata hai — installer sirf Node + bot code lata hai, 400 MB ka Chromium
download nahi hota.

Setup ke baad admin panel (Telegram `/admin` → 🌐 Chromium, ya website
panel) me ye dalo:

1. **Browser Mode: API** (fresh install par pehle se API hota hai)
2. **Chromium Base URL** — Chromium API server ka URL
   (`https://...`, `http://host:port`, ya `ws://...` — CDP endpoint aur
   Playwright server endpoint dono chalte hain, bot khud pehchan leta hai)
3. **Chromium API Key** — server se mili key (masked dikhti hai)
4. **Key bhejne ka tareeka** — X-API-Key header (default), Authorization
   Bearer, ya URL query — server jo maange wo chuno
5. **❤️ Test Connection** dabao — jud gaya to Chrome version dikhega

URL/key set na ho to bot start to ho jayega, lekin run par saaf message
aayega ki Chromium URL + key dalo. Crash nahi hoga.

**Local mode** (optional, badi machine ke liye): installer ko
`--with-chromium` ke saath chalao, phir admin panel me Browser Mode =
Local karo. Tab browser isi machine ka chalega.

## 🧩 Teeno API — captcha, proxy, Chromium (sab alag server se)

Bot ke package me ye teeno **nahi** aate, teeno API key + base URL se
chalte hain, admin panel me dalne hote hain:

| API | Kahan dalna hai | Na ho to |
|---|---|---|
| 🌐 Chromium | /admin → 🌐 Chromium (Mode API + base URL + key) | Run nahi hoga, saaf message aayega |
| 🧩 Captcha solver | /admin → 🧩 Captcha Keys (solver base + key, SolveGate format) | Bot chalega, asli captcha wale page par rukega |
| 🔀 Proxy | /admin → 🔀 Proxy (proxy API base + key, ya proxy line) | Direct connection chalega |

## 🔐 Security notes

- Website panel password ke bina nahi khulta; password hash hokar save hota hai.
- Setup link ek baar chalta hai, phir expire. Link kisi ko mat bhejo.
- Website panel abhi HTTP par hai — VPS par ho to password mazboot rakho,
  aur ho sake to port 3102 sirf apne IP ke liye kholo.
- Bot token/keys kabhi kisi ke saath share mat karo.

## ⚙️ Settings (.env — sab optional)

Setup link se sab ho jata hai. `.env` sirf tab chahiye jab pehle se set
karna ho (dekho `.env.example`): `BOT_TOKEN`, `ADMIN_TELEGRAM_ID`, `WEB_PORT`,
`CHROMIUM_MODE` (api/local), `CHROMIUM_URL`, `CHROMIUM_API_KEY`.

## 🧪 Tests

```bash
npm test   # features test + deploy/setup/web-panel test (mock, asli token nahi)
npm run test:chromium   # Chromium API mode test (mock remote Chromium, local launch = 0)
```

## License

MIT — free use, modify aur distribute kar sakte ho.
