'use strict';
// SolveGate-compatible captcha solving: POST /v1/solve (async) + poll GET /v1/solve/:id
// Main key first, backup key on failure. Keys come from admin panel settings.
const { getSetting, log } = require('./db');

async function solveWith(base, key, kind, sitekey, url) {
  const gate = kind === 'recaptcha' ? 'recaptcha' : kind; // turnstile | hcaptcha | recaptcha
  const res = await fetch(`${base.replace(/\/$/, '')}/v1/solve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
    body: JSON.stringify({ gate, sitekey, url, async: true }),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (data.token) return data.token;
  if (!data.id) throw new Error(`solver rejected (${res.status})${data.error ? ': ' + data.error : ''}`);
  const deadline = Date.now() + 120000;
  let pollWait = 500;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollWait)); // pehle 500ms, phir 1s poll
    pollWait = 1000;
    const poll = await fetch(`${base.replace(/\/$/, '')}/v1/solve/${data.id}`, {
      headers: { 'X-API-Key': key }, signal: AbortSignal.timeout(30000),
    });
    const p = await poll.json().catch(() => ({}));
    if (p.status === 'solved' && p.token) return p.token;
    if (p.status === 'failed') throw new Error(`solver failed${p.error ? ': ' + p.error : ''}`);
  }
  throw new Error('solver timeout');
}

async function solveCaptcha(kind, sitekey, url) {
  const base = getSetting('captcha_base', 'https://api.solvegate.io');
  const main = getSetting('captcha_key_main');
  const backup = getSetting('captcha_key_backup');
  if (!main && !backup) return null; // no keys configured
  if (main) {
    try { return await solveWith(base, main, kind, sitekey, url); }
    catch (e) { log('warn', `captcha main key fail: ${e.message}`); }
  }
  if (backup) {
    try { return await solveWith(base, backup, kind, sitekey, url); }
    catch (e) { log('warn', `captcha backup key fail: ${e.message}`); }
  }
  return null;
}

async function injectToken(page, kind, token) {
  await page.evaluate(({ kind, token }) => {
    const names = kind === 'turnstile'
      ? ['cf-turnstile-response']
      : kind === 'hcaptcha'
        ? ['h-captcha-response', 'g-recaptcha-response']
        : ['g-recaptcha-response'];
    const visible = (el) => {
      let p = el;
      while (p) {
        const s = getComputedStyle(p);
        if (s.display === 'none' || s.visibility === 'hidden') return false;
        p = p.parentElement;
      }
      return el.getBoundingClientRect().width > 0;
    };
    for (const name of names) {
      // Do widget hon (Step 5 + checkpoint) to sirf DIKH rahe widget ka
      // textarea bharo — purana token dusre widget me gaya to Google
      // use reused (timeout-or-duplicate) bol kar reject karega.
      const all = [...document.querySelectorAll(`[name="${name}"]`)];
      let el = all.find((e) => {
        const w = e.closest('.g-recaptcha, .h-captcha, .cf-turnstile');
        return w ? visible(w) : visible(e);
      }) || all[0];
      if (!el) {
        el = document.createElement('textarea');
        el.name = name; el.style.display = 'none';
        // Widget container ke andar rakho — kuch pages token wahi se
        // padhte hain (body me pada textarea unhe nahi milta), khaaskar
        // jab captcha script late/blocked ho aur usne textarea na banaya ho.
        const host = [...document.querySelectorAll('.g-recaptcha, .h-captcha, .cf-turnstile')]
          .find(visible);
        (host || document.body).appendChild(el);
      }
      el.value = token;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    // Page ka data-callback ho to use token ke saath bulao (asli tick par
    // Google yahi karta hai) — kuch pages callback par hi aage badhte hain.
    const widgetSel = kind === 'recaptcha' ? '.g-recaptcha[data-callback]'
      : kind === 'hcaptcha' ? '.h-captcha[data-callback]'
      : '.cf-turnstile[data-callback]';
    const widget = [...document.querySelectorAll(widgetSel)].find(visible) ||
      document.querySelector(widgetSel);
    const cbName = widget && widget.getAttribute('data-callback');
    if (cbName && typeof window[cbName] === 'function') {
      try { window[cbName](token); } catch {}
    }
  }, { kind, token });
}

// reCAPTCHA token ~2 minute valid hota hai, single-use. Prefetch token
// 75s se purana ho to use mat karo — siteverify timeout-or-duplicate
// de sakta hai, fresh solve lao.
const TOKEN_MAX_AGE_MS = 75000;
function isTokenFresh(solvedAt, now = Date.now(), maxAgeMs = TOKEN_MAX_AGE_MS) {
  return !!solvedAt && now - solvedAt <= maxAgeMs;
}

// Background me Arkose API se token mangana shuru karo (run ke beech me,
// jab user OTP/username bhar raha ho) taaki captcha step par wait na ho.
// take() ek hi baar token deta hai; purana/fail token null deta hai.
function startCaptchaPrefetch(kind, sitekey, url) {
  const startedAt = Date.now();
  let solvedAt = null;
  let used = false;
  const promise = solveCaptcha(kind, sitekey, url)
    .then((t) => { if (t) solvedAt = Date.now(); return t; })
    .catch(() => null);
  return {
    startedAt,
    get solvedAt() { return solvedAt; },
    promise,
    async take(maxAgeMs = TOKEN_MAX_AGE_MS) {
      if (used) return null;
      used = true;
      const token = await promise;
      if (!token) return null;
      return isTokenFresh(solvedAt, Date.now(), maxAgeMs) ? token : null;
    },
  };
}

module.exports = { solveCaptcha, injectToken, startCaptchaPrefetch, isTokenFresh, TOKEN_MAX_AGE_MS };
