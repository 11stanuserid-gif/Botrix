'use strict';
// Smart flow engine: open target URL -> inspect -> ask user only what's needed ->
// fill -> submit -> repeat on next page until done. No blind number-asking.
const fs = require('fs');
const path = require('path');
const { newRunContext, acquireSlot, releaseSlot, parseProxy } = require('./browser');
const { inspectPage, classifyField, promptFor, pickButton } = require('./detect');
const { solveCaptcha, injectToken, startCaptchaPrefetch, isTokenFresh } = require('./captcha');
const { getSetting, log } = require('./db');
const { randomName, randomDob, formatDobForField } = require('./autofill');

// Wait smartly for page to settle: fields/buttons visible or network quiet, capped.
async function waitSettled(page, capMs = 6000) {
  // Field ya text-wala button dikhne tak ruko (Instagram jaisi splash screen
  // par networkidle pehle aa jata hai, fields baad me render hote hain).
  await page.waitForFunction(() => {
    const vis = (e) => e.offsetParent !== null || e.getClientRects().length;
    const fields = document.querySelectorAll('input,select,textarea');
    if ([...fields].some(vis)) return true;
    const btns = document.querySelectorAll('button,a,[role="button"]');
    return [...btns].some((e) => vis(e) && (e.innerText || '').trim().length > 1);
  }, null, { timeout: capMs }).catch(() => {});
  await page.waitForTimeout(120); // tiny settle for JS-rendered fields
}

// Kuch pages (Instagram login) par JS bundle slow render hota hai —
// fields aane me 40s+ lag sakta hai. Login-type page par fields ka
// lamba wait karo, warna inspect khaali milega aur run galat rukega.
async function waitForFields(page, capMs = 45000) {
  await page.waitForFunction(() => {
    const vis = (e) => e.offsetParent !== null || e.getClientRects().length;
    return [...document.querySelectorAll('input,select,textarea')]
      .some((e) => vis(e) && !['hidden', 'submit', 'button'].includes((e.type || '').toLowerCase()));
  }, null, { timeout: capMs }).catch(() => {});
}

async function gotoWithRetry(page, url) {
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // 'commit' = response shuru hote hi aage badho; heavy pages (Instagram)
      // par domcontentloaded proxy ke through 45s+ le sakta hai. Fields ka
      // wait waitSettled karta hai.
      await page.goto(url, { waitUntil: 'commit', timeout: 30000 });
      await waitSettled(page, 10000);
      return;
    } catch (e) {
      lastErr = e;
      log('warn', `navigation fail (try ${attempt}/2): ${e.message.split('\n')[0]}`);
      if (attempt < 2) await page.waitForTimeout(500);
    }
  }
  throw lastErr;
}

async function saveErrorShot(page) {
  try {
    const shot = await page.screenshot({ type: 'jpeg', quality: 75 });
    const dir = path.join(__dirname, '..', 'data', 'error-shots');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `error-${Date.now()}.jpg`);
    fs.writeFileSync(file, shot);
    // keep only latest 20
    const files = fs.readdirSync(dir).filter(f=>/\.(png|jpg)$/.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - 20))) fs.unlinkSync(path.join(dir, f));
    log('info', `error screenshot saved: data/error-shots/${path.basename(file)}`);
    return shot;
  } catch { return null; }
}

async function fillField(page, field, value) {
  const sel = `[data-sfb-idx="${field.idx}"]`;
  const el = page.locator(sel).first();
  if (field.kind === 'file') {
    await el.setInputFiles(value); // value = local file path
  } else if (field.kind === 'checkbox') {
    if (/^(yes|y|haan|ok|1)$/i.test(String(value).trim())) await el.check({ force: true }).catch(() => el.click({ force: true }));
  } else if (field.kind === 'select' || field.tag === 'select') {
    // DOB dropdowns ka kind dob_month/dob_day/dob_year hota hai, 'select'
    // nahi — pehle wo is branch se bahar gir kar el.fill() par jaate the
    // aur month select nahi hota tha (TestGram test me pakda gaya).
    const opts = field.options || [];
    const n = parseInt(value, 10);
    const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
    const byValueOrText = opts.find((o) =>
      o.value === String(value) || o.text.toLowerCase() === String(value).toLowerCase() ||
      (!isNaN(n) && (parseInt(o.value, 10) === n || parseInt(o.text, 10) === n)) ||
      (!isNaN(n) && n >= 1 && n <= 12 && o.text.toLowerCase().startsWith(MONTHS[n - 1].slice(0, 3))));
    const chosen = byValueOrText ? byValueOrText.value
      : ((!isNaN(n) && opts[n - 1]) ? opts[n - 1].value : value);
    await el.selectOption(chosen);
  } else if (field.kind === 'dob' && field.type === 'date') {
    // user sends DD/MM/YYYY -> input[type=date] needs YYYY-MM-DD
    const m = String(value).match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/);
    await el.fill(m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : value);
  } else {
    await el.fill(String(value)).catch(async () => { await el.click(); await el.pressSequentially(String(value)); });
  }
}

// Math sawal saaf parse ho to bot khud hisaab kar deta hai; parse na ho
// to user se puchha jata hai (screenshot ke saath).
function solveMath(text) {
  const m = String(text || '').match(/what is\s+([0-9][0-9\s+\-*/x×().]*?)\s*\?/i) ||
            String(text || '').match(/^\s*([0-9][0-9\s+\-*/x×().]*[0-9)])\s*=?\s*$/);
  if (!m) return null;
  const expr = m[1].replace(/[x×]/gi, '*').trim();
  if (!/^[0-9\s+\-*/().]+$/.test(expr) || !/[+\-*/]/.test(expr)) return null;
  try {
    const val = Function(`"use strict"; return (${expr});`)();
    if (typeof val !== 'number' || !isFinite(val)) return null;
    return Number.isInteger(val) ? String(val) : String(Math.round(val * 100) / 100);
  } catch { return null; }
}

const isHumanCheckbox = (field) =>
  field.kind === 'checkbox' && /verify you are human|i'?m not a robot|not a robot|human/i.test(`${field.label} ${field.name}`);

// Navigation ke beech inspect karne par context destroyed ho jata hai —
// ruk kar dobara try karo, run fail mat karo.
async function safeInspect(page) {
  for (let i = 1; i <= 4; i++) {
    try {
      return await inspectPage(page);
    } catch (e) {
      if (i === 4) throw e;
      log('warn', `inspect retry ${i}: ${e.message.split('\n')[0]}`);
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(500);
    }
  }
}

async function shotOf(page) {
  // JPEG halka + tez hai, grid ke number/tiles q75 par saaf dikhte hain
  return page.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
}

// Button click: normal click fail ho to JS click fallback, dono log karo
// (chup-chaap fail hone se bot wahi challenge dobara puchhta rehta tha).
async function clickBtn(page, btn) {
  const el = page.locator(`[data-sfb-btn="${btn.idx}"]`).first();
  try {
    await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await el.click({ timeout: 8000 });
    return true;
  } catch (e) {
    log('warn', `button "${btn.text}" normal click fail (${e.message.split('\n')[0]}), JS click try`);
    const ok = await el.evaluate((node) => { node.click(); return true; }).catch(() => false);
    log('info', `button "${btn.text}" JS click: ${ok}`);
    return ok;
  }
}

// Image grid: screenshot user ko bhejo, number puchho, tiles click karo.
async function handleGrid(page, info, ask, progress) {
  const grid = info.challenge.grid;
  await progress(`🖼️ Image wala challenge aaya hai${grid.target ? ` — "${grid.target}" wale box` : ''}. Screenshot bhej kar tumse puchh raha hoon...`);
  const shot = await shotOf(page);
  const answer = await ask(
    `🖼️ Security challenge: screenshot me ${grid.target ? `"${grid.target}"` : 'sahi cheez'} wale box kaunse hain?\n` +
    `Box par number likhe hain (1-9). Sahi number comma se bhejo, jaise: 1,4,7\n` +
    `Agar ek bhi na ho to "none" bhejo.`,
    { kind: 'grid', target: grid.target, tiles: grid.tiles },
    { image: shot });
  if (answer === null || answer === undefined || answer === '') return 'cancel';
  const nums = /none|koi nahi|skip/i.test(String(answer))
    ? []
    : [...new Set(String(answer).match(/[1-9]/g) || [])].map(Number);
  for (const n of nums) {
    const tile = page.locator(`[data-sfb-tile="${n - 1}"]`).first();
    const already = await tile.evaluate((el) => el.classList.contains('selected')).catch(() => false);
    if (!already) {
      await tile.click({ timeout: 5000 }).catch(async () => {
        await tile.evaluate((node) => node.click()).catch(() => {});
      });
    }
    await page.waitForTimeout(120); // insaan jaisi pacing
  }
  const selectedCount = await page.evaluate(() =>
    document.querySelectorAll('.rc-tile.selected').length).catch(() => -1);
  log('info', `grid challenge: user ne ${nums.length} tile bole, page par selected=${selectedCount}`);
  return 'done';
}

// Asli captcha (reCAPTCHA/Turnstile/hCaptcha) bot KHUD solve nahi karta —
// checkbox/iframe click bilkul nahi. Sirf Arkose API se token laakar
// inject karta hai. Fail ho to ek retry; reCAPTCHA par token na mile to
// submit nahi karta (galat submit se site block/cooldown de sakti hai).
// Return: 'none' (captcha nahi/fake test sitekey) | 'solved' | 'failed'
async function solveCaptchaStep(page, info, progress, state) {
  const cap = info.captcha;
  if (!cap || !cap.sitekey || /test|local|demo/i.test(cap.sitekey)) return 'none';
  // Prefetch token ready ho to captcha step par wait hi nahi — background
  // me Arkose API se pehle hi aa chuka hota hai. Purana (>75s) ya fail
  // ho to neeche fresh solve hoga.
  const pf = state && state.prefetch;
  if (pf && pf.kind === cap.kind && pf.sitekey === cap.sitekey) {
    state.prefetch = null;
    const ready = pf.solvedAt && isTokenFresh(pf.solvedAt);
    await progress(ready
      ? '✅ Captcha pehle se Arkose API se solve ready hai, token laga raha hoon...'
      : '🧩 Captcha background me Arkose API se solve ho raha hai, thoda wait...');
    const token = await pf.take();
    if (token) {
      await injectToken(page, cap.kind, token);
      log('info', `captcha ${cap.kind} prefetch token se solve (step par wait nahi laga)`);
      await progress('✅ Captcha Arkose API se solve ho gaya.');
      return 'solved';
    }
    log('warn', 'prefetch token purana/fail, fresh solve kar raha hoon');
  }
  // Ek run me max 4 captcha solve (prefetch + refresh + checkpoint + ek
  // extra) — page loop me atke to Arkose tokens burn na hon.
  if (state && state.count >= 4) return 'limit';
  for (let attempt = 1; attempt <= 2; attempt++) {
    await progress(attempt === 1
      ? '🧩 Arkose API se captcha solve kar raha hoon...'
      : '🧩 Captcha solve nahi hua, Arkose API se dobara try kar raha hoon...');
    const solveUrl = cap.solveUrl || info.url;
    log('info', `captcha ${cap.kind} solver ko URL diya: ${solveUrl}`);
    const token = await solveCaptcha(cap.kind, cap.sitekey, solveUrl);
    if (token) {
      if (state) state.count++;
      await injectToken(page, cap.kind, token);
      log('info', `captcha ${cap.kind} Arkose API se solve ho gaya (try ${attempt})`);
      await progress('✅ Captcha Arkose API se solve ho gaya.');
      return 'solved';
    }
    log('warn', `captcha ${cap.kind} token nahi mila (try ${attempt}/2)`);
  }
  return 'failed';
}

/**
 * runFlow({ ask, progress, testOnly })
 * ask(promptText, field) -> Promise<value>  (file fields: returns local path)
 * progress(text) -> void
 * Returns { ok, summary, screenshot(Buffer|null), steps:[...] }
 */
async function runFlow({ ask, progress, testOnly = false, onInspect = null, retryMessage = null }) {
  const targetUrl = getSetting('target_url');
  if (!targetUrl) return { ok: false, summary: 'Target URL set nahi hai. Admin panel se set karo.' };
  await acquireSlot(progress);
  try {
    const first = await runAttempt({ ask, progress, testOnly, targetUrl, onInspect });
    if (first.ok || !first.retryable) return first;
    // Auto-retry (sirf ek baar): transport/block par fail ho to fresh
    // proxy session = fresh IP se dobara try. Naya context har attempt
    // me naya proxy session banata hai, isliye IP badal jata hai.
    // Point bot sirf final result par ek baar kaat-ta hai — double
    // charge nahi hota. Cancel/grid-galat/captcha-fail par retry nahi
    // (unme retryable false/undefined hota hai).
    const noFieldsAsked = (first.steps || []).every((x) => !x.fields.length);
    if (first.networkMode === 'proxy-api' && noFieldsAsked) {
      // Proxy-API interception par fields hi nahi mile (strict site ne
      // block page diya) — real browser network par retry (Instagram
      // wala proven raasta).
      log('info', 'proxy-api par fields nahi mile, real-network retry');
      await progress(retryMessage ||
        '🔁 Proxy par page nahi khula, real browser network se dobara try kar raha hoon (point sirf ek baar katega)...');
      const second = await runAttempt({ ask, progress, testOnly, targetUrl, network: 'real', onInspect, allowCooldownWait: false });
      return { ...second, retried: true };
    }
    log('info', 'transport/block fail, fresh IP (naya proxy session) se auto-retry');
    await progress(retryMessage ||
      '🔁 Page/IP par dikkat aayi, fresh IP se khud dobara try kar raha hoon (point sirf ek baar katega)...');
    const second = await runAttempt({ ask, progress, testOnly, targetUrl, onInspect, allowCooldownWait: false });
    return { ...second, retried: true };
  } finally {
    releaseSlot();
  }
}

async function runAttempt({ ask, progress, testOnly = false, targetUrl, network, onInspect = null, allowCooldownWait = true }) {
  let context = null;
  let page = null;
  const steps = [];
  const runIdentity = { name: null, dob: null, nameNoted: false, dobNoted: false };
  let askedAny = false;
  try {
    context = await newRunContext(progress, network ? { network } : {});
    page = await context.newPage();
    page.on('pageerror', (e) => log('warn', `page JS error: ${String(e.message || e).slice(0, 200)}`));
    page.on('response', (res) => {
      const u = res.url();
      if (/\/__cf\/verify|\/api\//.test(u)) log('info', `API ${res.request().method()} ${new URL(u).pathname} -> ${res.status()}`);
    });
    page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(45000);
    await progress('🌐 Page khol raha hoon, dekh raha hoon kya maang raha hai...');
    await gotoWithRetry(page, targetUrl);

    let gridAsks = 0;
    let generalAsks = 0;
    const captchaState = { count: 0, prefetch: null };
    let cooldownWaited = false;
    let lastSignature = '';
    let sameSignatureCount = 0;
    for (let step = 1; step <= 25; step++) {
      const stepStartedAt = Date.now();
      let info = await safeInspect(page);
      // Login-type page par fields late render hote hain (Instagram ~40s)
      if (!info.fields.length && /log ?in|sign ?in/i.test(`${info.url} ${info.title}`) &&
          !/isn.t available|not available/i.test(info.bodyText)) {
        await waitForFields(page, 45000);
        info = await safeInspect(page);
      }
      // Splash screen: na field na button — render ka aur wait karo
      if (step === 1 && !info.fields.length && !info.buttons.length) {
        await waitSettled(page, 30000);
        await waitForFields(page, 15000);
        info = await safeInspect(page);
      }
      const fields = info.fields.map((f) => ({ ...f, kind: classifyField(f) }));
      // Captcha token PREFETCH: hidden captcha widget dikhe aur flow
      // OTP/username step par ho to background me Arkose API se token
      // mangana shuru kar do — user ke jawab + baaki steps ke time me
      // token ready ho jayega, captcha step par 26s wait nahi lagega.
      if (!captchaState.prefetch && info.prefetchCaptcha?.sitekey &&
          !/test|local|demo/i.test(info.prefetchCaptcha.sitekey) &&
          fields.some((f) => ['otp', 'username', 'password'].includes(f.kind))) {
        const cap = info.prefetchCaptcha;
        captchaState.count++;
        const pf = startCaptchaPrefetch(cap.kind, cap.sitekey, cap.solveUrl || info.url);
        pf.kind = cap.kind; pf.sitekey = cap.sitekey;
        captchaState.prefetch = pf;
        log('info', `captcha ${cap.kind} token prefetch shuru (background, Arkose API)`);
        Promise.resolve(progress('🧩 Captcha background me Arkose API se solve kar raha hoon...')).catch(() => {});
      }
      steps.push({ url: info.url, fields: fields.map((f) => f.kind), captcha: info.captcha?.kind || null });
      if (onInspect) { try { await onInspect({ step, info, fields, page }); } catch {} }
      log('info', `step ${step}: ${info.url} fields=[${fields.map((f) => f.kind).join(',')}] captcha=${info.captcha?.kind || 'none'} challenge=${JSON.stringify({ verify: !!info.challenge?.verifyHuman, grid: !!info.challenge?.grid, math: info.challenge?.mathQuestion || null, checkpoint: !!info.challenge?.checkpoint, blocked: !!info.challenge?.blocked })}`);

      // Security block / cooldown: ruk kar wait karo, phir dobara kholo.
      if (info.challenge?.blocked && !fields.length) {
        const mins = info.challenge.cooldownMinutes;
        if (allowCooldownWait && !cooldownWaited && mins && mins <= 12 && !testOnly) {
          cooldownWaited = true;
          await progress(`⏳ Site ne security block lagaya hai (${mins} minute). Wait karke dobara try karunga, run band mat karo...`);
          log('warn', `security cooldown ${mins}min, waiting`);
          await page.waitForTimeout((mins * 60 + 15) * 1000);
          await gotoWithRetry(page, targetUrl);
          continue;
        }
        const shot = await shotOf(page);
        return { ok: false, screenshot: shot, steps, networkMode: context.networkMode, retryable: true,
          summary: `⛔ Site ne security block laga diya hai${mins ? ` — ${mins} minute baad try karo` : ''}.\n${info.bodyText.slice(0, 250)}` };
      }
      if (info.challenge?.checkpoint) {
        await progress('⚠️ Checkpoint aaya hai (unusual activity). Jo manga jayega step-by-step puchh kar bharunga...');
      } else if (info.challenge?.wasThisYou) {
        await progress('⚠️ "Was this you?" verification aaya hai. Code puchh kar bharunga...');
      } else if (info.challenge?.videoVerification) {
        await progress('🎥 Video verification manga hai — ye tumhe khud banana hoga. Video file bhej do, main upload kar dunga. Photo nahi chalegi.');
      }

      if (testOnly) {
        // Field nahi mila lekin action button/link hai (jaise Instagram
        // "Log in") — ek hop click karke agle page ke fields dekho.
        const hopBtn = !fields.length && step === 1 ? pickButton(info.buttons) : null;
        if (hopBtn) {
          await clickBtn(page, hopBtn);
          await waitSettled(page, 10000);
          const afterHop = await safeInspect(page).catch(() => null);
          if (!afterHop || !/isn.t available|not available/i.test(afterHop.bodyText)) {
            await waitForFields(page, 45000);
          }
          continue;
        }
        if (fields.length) {
          // Splash ke peeche fields pehle aa jaate hain; screenshot me
          // form dikhe isliye render settle ka chhota wait.
          await page.waitForFunction(() =>
            /password|log in|sign up|send otp/i.test(document.body?.innerText || ''),
            null, { timeout: 20000 }).catch(() => {});
          await page.waitForTimeout(1000);
        }
        const shot = await page.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
        return {
          ok: true, testOnly: true, screenshot: shot, steps, networkMode: context.networkMode, retryable: !fields.length && !askedAny,
          summary: fields.length
            ? `🧪 Test Run OK\nPage: ${info.title || info.url}\nFields mile: ${fields.map((f) => `${f.kind} (${f.label || f.placeholder || f.name || f.type})`).join(', ')}\nCaptcha: ${info.captcha?.kind || 'nahi'}\nButton: ${pickButton(info.buttons)?.text || 'nahi mila'}`
            : `🧪 Test Run: page khula lekin koi field nahi mila.\n${info.heading || info.bodyText.slice(0, 200)}`,
        };
      }

      // Success page par captcha/checkbox dikhta rahe to bhi ruk jao —
      // warna bot wahi captcha baar-baar Arkose se solve karta rahega.
      if (step > 1 && /account created|successfully|thank you|congratulations|welcome to/i.test(info.bodyText) &&
          !info.challenge?.checkpoint) {
        const shot = await shotOf(page);
        return { ok: true, screenshot: shot, steps, networkMode: context.networkMode, retryable: false,
          summary: `✅ Ho gaya!\n${info.bodyText.slice(0, 400)}` };
      }

      if (!fields.length) {
        const doneText = /thank|success|congrat|account created|welcome to/i.test(info.bodyText);
        if (doneText) {
          const shot = await shotOf(page);
          return { ok: true, screenshot: shot, steps, networkMode: context.networkMode, retryable: false,
            summary: `✅ Ho gaya!\n${info.bodyText.slice(0, 400)}` };
        }
        // Purane accounts list: user se puchho login ya naya
        if (info.challenge?.accountsList) {
          askedAny = true;
          const shot = await shotOf(page);
          const answer = await ask(
            '👥 Is email/number par pehle se account bane hain (screenshot dekho).\n' +
            'Purana login karna hai to account ka username bhejo, naya banana hai to "naya" bhejo:',
            { kind: 'accounts' }, { image: shot });
          if (!answer) return { ok: false, steps, summary: '❌ Cancel ho gaya.' };
          let btn = null;
          if (/naya|new|create/i.test(String(answer))) {
            btn = info.buttons.find((b) => /create new account/i.test(b.text));
          } else {
            // username ke paas wala Login button: buttons me pehla login
            btn = info.buttons.find((b) => /log ?in/i.test(b.text));
          }
          if (btn) {
            await clickBtn(page, btn);
            await waitSettled(page, 15000);
            continue;
          }
        }
        // Grid bina fields ke bhi aa sakta hai
        if (info.challenge?.grid && gridAsks < 6) {
          gridAsks++; askedAny = true;
          const r = await handleGrid(page, info, ask, progress);
          if (r === 'cancel') return { ok: false, steps, summary: '❌ Cancel ho gaya.' };
          const btn = pickButton(info.buttons);
          if (btn) await clickBtn(page, btn);
          await waitSettled(page, 15000);
          continue;
        }
        // Sirf captcha + button wala page (real reCAPTCHA Step 5): field
        // koi nahi hota, phir bhi pehle Arkose API se solve, tab submit.
        if (info.captcha?.sitekey && !/test|local|demo/i.test(info.captcha.sitekey)) {
          const solved = await solveCaptchaStep(page, info, progress, captchaState);
          if ((solved === 'failed' || solved === 'limit') && info.captcha.kind === 'recaptcha') {
            const shot = await shotOf(page);
            return { ok: false, screenshot: shot, steps, networkMode: context.networkMode, retryable: false,
              summary: '⚠️ reCAPTCHA Arkose API se solve nahi hua (2 try). Bot khud solve nahi karta — Arkose server/keys check karke dobara try karo.' };
          }
        }
        const btn = pickButton(info.buttons);
        // Captcha step par prefetch token ready ho to submit bahut tez ho
        // jata hai aur site too_fast flag de deti hai — step ko kam se
        // kam 2.3s ka rakho (security flag se bachna speed se zyada zaroori).
        if (btn && info.captcha) {
          const pacedMs = 2300 - (Date.now() - stepStartedAt);
          if (pacedMs > 0) await page.waitForTimeout(pacedMs);
        }
        if (btn && (step === 1 || /continue|next|verify|get started|sign ?up|log ?in|create/i.test(btn.text))) {
          await progress(`▶️ "${btn.text}" dabaa raha hoon...`);
          await clickBtn(page, btn);
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          await waitSettled(page, 15000);
          continue;
        }
        // Kuch samajh na aaye to seedha fail mat karo — screenshot bhej
        // kar user se puchho, jawab par button dabao / dobara dekho.
        if (generalAsks < 3) {
          generalAsks++; askedAny = true;
          const shot = await shotOf(page);
          const btnList = info.buttons.map((b, i) => `${i + 1}. ${b.text}`).join('\n');
          const answer = await ask(
            `🤔 Page par ye dikh raha hai (screenshot dekho):\n${info.bodyText.slice(0, 250)}\n` +
            (btnList ? `Kaunsa button dabaaun? Number ya naam bhejo:\n${btnList}\n` : '') +
            `"dobara" bhejo to page phir se check karunga.`,
            { kind: 'general', buttons: info.buttons.map((b) => b.text) }, { image: shot });
          if (!answer) return { ok: false, steps, summary: '❌ Cancel ho gaya.' };
          const num = parseInt(String(answer).trim(), 10);
          const chosen = (!isNaN(num) && info.buttons[num - 1]) ||
            info.buttons.find((b) => b.text.toLowerCase().includes(String(answer).trim().toLowerCase()));
          if (chosen) {
            await clickBtn(page, chosen);
            await waitSettled(page, 15000);
          } else {
            await page.waitForTimeout(3000);
            await waitSettled(page, 15000);
          }
          continue;
        }
        const shot = await shotOf(page);
        const retryable = !askedAny && steps.every((x) => !x.fields.length);
        return { ok: false, screenshot: shot, steps, networkMode: context.networkMode, retryable,
          summary: `⚠️ Page par aage badhne ka raasta nahi mila.\n${info.heading || info.bodyText.slice(0, 300)}` };
      }

      // Ask user for each needed field, fill as we go.
      // Admin auto-fill toggles: Auto Name / Auto DOB (18+) — live from DB settings.
      for (const field of fields) {
        if (field.checked) continue; // pehle se tick hai (Verify checkbox dobara mat puchho)
        // Asli captcha widget ka checkbox bot KHUD tick nahi karega —
        // reCAPTCHA sirf Arkose API se solve hoga. (Fake test captcha
        // keys setup hone tak purane tareeke se tick hota rahega.)
        if (field.inCaptchaWidget === 'recaptcha' ||
            (info.captcha?.kind === 'recaptcha' && isHumanCheckbox(field))) {
          log('info', 'reCAPTCHA checkbox skip — Arkose API se solve hoga, khud tick nahi');
          continue;
        }
        let value = null;
        if (isHumanCheckbox(field)) {
          value = 'YES';
          await progress('☑️ "Verify you are human" tick kar raha hoon...');
        } else if (field.kind === 'challenge_math') {
          const solved = solveMath(field.label) || solveMath(info.bodyText);
          if (solved !== null) {
            value = solved;
            await progress(`🧮 Security sawal ka jawab bhar raha hoon (${field.label || info.challenge?.mathQuestion || ''})...`);
          }
        }
        if (getSetting('auto_name') === '1' && ['name', 'name_first', 'name_last'].includes(field.kind)) {
          if (!runIdentity.name) runIdentity.name = randomName();
          value = field.kind === 'name_first' ? runIdentity.name.first
            : field.kind === 'name_last' ? runIdentity.name.last
            : runIdentity.name.full;
          if (!runIdentity.nameNoted) { runIdentity.nameNoted = true; await progress('👤 Name auto-filled'); }
          log('info', 'auto name filled');
        } else if (getSetting('auto_dob') === '1' && ['dob', 'dob_day', 'dob_month', 'dob_year'].includes(field.kind)) {
          if (!runIdentity.dob) runIdentity.dob = randomDob();
          const d = runIdentity.dob;
          value = field.kind === 'dob_day' ? String(d.day)
            : field.kind === 'dob_month' ? String(d.month)
            : field.kind === 'dob_year' ? String(d.year)
            : formatDobForField(d, field);
          if (!runIdentity.dobNoted) { runIdentity.dobNoted = true; await progress('🎂 DOB auto-filled (18+)'); }
          log('info', 'auto dob filled (18+)');
        }
        if (value === null) {
          askedAny = true;
          let prompt = promptFor(field);
          const opts = {};
          if (field.kind === 'otp' && info.demoOtp && !prompt.includes(info.demoOtp)) {
            prompt = `🔐 OTP bhejo (Demo OTP: ${info.demoOtp}):`;
          }
          if (field.kind === 'challenge_math' || info.challenge?.checkpoint || info.challenge?.wasThisYou) {
            opts.image = await shotOf(page);
            if (info.challenge?.checkpoint) prompt = `⚠️ Checkpoint verification:\n${prompt}`;
          }
          if (field.kind === 'file' && info.challenge?.videoVerification) {
            prompt = '🎥 Video verification hai — apni 5-10 second ki video file bhejo (chehra dikhe, sir left-right). Photo nahi chalegi:';
            opts.image = await shotOf(page);
          }
          value = await ask(prompt, field, opts);
        }
        if (value === null || value === undefined || value === '') {
          return { ok: false, steps, summary: '❌ Cancel ho gaya.' };
        }
        await fillField(page, field, value);
        // never log values (OTP/password safety)
      }

      // Checkbox tick karne par challenge (math/grid) baad me render hota
      // hai — thoda ruk kar page dobara dekho. Naya sawal/grid aaya ho to
      // agle loop me use handle karo, submit par mat atko.
      await page.waitForTimeout(info.challenge?.verifyHuman ? 600 : 250);
      if (info.challenge?.verifyHuman) {
        // PoW + fingerprint ke baad sawal/grid late render hota hai
        await page.waitForFunction(() => {
          const vis = (e) => e && (e.offsetParent !== null || e.getClientRects().length);
          return vis(document.querySelector('.rc-grid .rc-tile')) ||
            [...document.querySelectorAll('input')].some((e) => vis(e) && /challenge_answer/.test(e.name || '')) ||
            /mobile number or email|account created|access temporarily blocked/i.test(document.body?.innerText || '') ||
            (document.querySelector('.err')?.innerText || '').trim().length > 0;
        }, null, { timeout: 25000 }).catch(() => {});
      }
      await waitSettled(page, 6000);
      const afterFill = await safeInspect(page).catch(() => null);
      if (afterFill) {
        const afterFields = afterFill.fields.map((f) => ({ ...f, kind: classifyField(f) }));
        const newMath = afterFields.some((f) => f.kind === 'challenge_math') &&
          !fields.some((f) => f.kind === 'challenge_math');
        const newGrid = !!afterFill.challenge?.grid && !info.challenge?.grid;
        const newFields = afterFields.filter((f) => !f.checked &&
          !fields.some((old) => old.idx === f.idx && old.kind === f.kind));
        if (newMath || newGrid || (newFields.length && !pickButton(afterFill.buttons))) {
          log('info', `fill ke baad naya challenge/field aaya (math=${newMath} grid=${newGrid}), agla loop handle karega`);
          continue;
        }
        info = afterFill;
      }

      // Image grid challenge (step5 captcha / verify page)
      if (info.challenge?.grid) {
        if (gridAsks >= 6) {
          const shot = await shotOf(page);
          return { ok: false, screenshot: shot, steps, summary: '⚠️ Image challenge baar-baar galat ho raha hai, ruk gaya. Screenshot dekho.' };
        }
        gridAsks++; askedAny = true;
        const r = await handleGrid(page, info, ask, progress);
        if (r === 'cancel') return { ok: false, steps, summary: '❌ Cancel ho gaya.' };
      }

      // Captcha: sirf Arkose API se solve (bot khud tick/solve nahi karta)
      const captchaResult = await solveCaptchaStep(page, info, progress, captchaState);
      if ((captchaResult === 'failed' || captchaResult === 'limit') && info.captcha?.kind === 'recaptcha') {
        const shot = await shotOf(page);
        return { ok: false, screenshot: shot, steps, networkMode: context.networkMode, retryable: false,
          summary: '⚠️ reCAPTCHA Arkose API se solve nahi hua (2 try). Bot khud solve nahi karta — Arkose server/keys check karke dobara try karo.' };
      }

      const btn = pickButton(info.buttons);
      if (!btn) {
        // Submit button nahi mila to fail mat karo — page dobara dekho,
        // phir bhi na mile to screenshot bhej kar user se puchho.
        await waitSettled(page, 15000);
        const again = await safeInspect(page).catch(() => null);
        if (again && (again.fields.length || again.challenge?.grid || pickButton(again.buttons))) continue;
        if (generalAsks < 3) {
          generalAsks++; askedAny = true;
          const shot = await shotOf(page);
          const answer = await ask(
            `🤔 Form bhar diya lekin aage badhne wala button nahi mil raha (screenshot dekho).\n` +
            `Page par: ${info.bodyText.slice(0, 250)}\n"dobara" bhejo to phir check karunga, ya batao kya karun:`,
            { kind: 'general', buttons: [] }, { image: shot });
          if (!answer) return { ok: false, steps, summary: '❌ Cancel ho gaya.' };
          await page.waitForTimeout(2000);
          continue;
        }
        const shot = await shotOf(page);
        return { ok: false, screenshot: shot, steps, summary: '⚠️ Form bhar diya lekin submit button nahi mila. Screenshot dekho.' };
      }
      const pacedMs = 2100 - (Date.now() - stepStartedAt); // site ka too-fast flag <2000ms par hai
      if (pacedMs > 0) await page.waitForTimeout(pacedMs);
      await progress(`▶️ "${btn.text}" dabaa raha hoon...`);
      const sigOf = () => page.evaluate(() =>
        location.href + '|' + (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 800) +
        '|' + document.querySelectorAll('.rc-tile.selected').length).catch(() => '');
      const beforeSig = await sigOf();
      await clickBtn(page, btn);
      // Proxy ke through API jawab late aa sakta hai (15s+) — page badalne
      // ka lamba wait karo, warna wahi challenge dobara puchh lega.
      const pageChanged = await page.waitForFunction((sig) => {
        const cur = location.href + '|' + (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 800) +
          '|' + document.querySelectorAll('.rc-tile.selected').length;
        return cur !== sig;
      }, beforeSig, { timeout: 35000 }).then(() => true).catch(() => {
        log('warn', `button "${btn.text}" ke baad page nahi badla (35s)`);
        return false;
      });
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      // Captcha solve karke submit kiya ho to server verify (siteverify)
      // me time lagta hai — jawab aane tak ruko, warna agla loop wahi
      // captcha dobara solve karke duplicate submit kar deta hai
      // (live test me dusra token burn + 429 hua tha).
      if (captchaResult === 'solved' && !pageChanged) {
        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      }
      await waitSettled(page, 4000);
    }
    const shot = await page.screenshot({ type: 'jpeg', quality: 75 }).catch(() => null);
    return { ok: false, screenshot: shot, steps, summary: '⚠️ Bahut steps ho gaye, ruk gaya. Screenshot dekho.' };
  } catch (e) {
    log('error', `runFlow fail: ${e.message}`);
    const shot = page ? await saveErrorShot(page) : null;
    return { ok: false, screenshot: shot, steps, networkMode: context?.networkMode, retryable: e.chromium ? false : !askedAny, summary: e.chromium ? e.message : '❌ Kuch gadbad ho gayi, dobara try karo.' };
  } finally {
    if (context) await context.close().catch(() => {});
  }
}

module.exports = { runFlow, parseProxy };
