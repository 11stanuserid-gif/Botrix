'use strict';
// Field detection: runs inside the page, returns raw metadata.
// Classification happens in Node (classifyField) so it is unit-testable.

async function inspectPage(page) {
  return page.evaluate(() => {
    const visible = (el) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const labelFor = (el) => {
      if (el.id) {
        const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (l) return l.innerText.trim();
      }
      const wrap = el.closest('label');
      if (wrap) return wrap.innerText.trim();
      return el.getAttribute('aria-label') || '';
    };
    const fields = [];
    const els = document.querySelectorAll('input, select, textarea');
    els.forEach((el, i) => {
      const type = (el.getAttribute('type') || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type)) return;
      if (!visible(el)) {
        // File input aksar label ke peeche chhupa hota hai, lekin hidden
        // step (display:none parent) wala file field abhi nahi mangna —
        // warna signup step1 par hi age-video file mang lega.
        if (type !== 'file') return;
        let p = el.parentElement;
        while (p) {
          const s = getComputedStyle(p);
          if (s.display === 'none' || s.visibility === 'hidden') return;
          p = p.parentElement;
        }
      }
      if (el.disabled || el.readOnly) return;
      if (el.value && type !== 'checkbox' && type !== 'radio') return; // already filled
      el.setAttribute('data-sfb-idx', String(i));
      // Captcha widget ke andar wala checkbox bot KHUD tick nahi karega —
      // asli captcha sirf Arkose API se solve hoga (engine isse skip karta hai)
      const capWidget = el.closest('.g-recaptcha, .h-captcha, .cf-turnstile[data-sitekey]');
      fields.push({
        idx: i,
        tag: el.tagName.toLowerCase(),
        type,
        inCaptchaWidget: capWidget
          ? (capWidget.classList.contains('g-recaptcha') ? 'recaptcha'
            : capWidget.classList.contains('h-captcha') ? 'hcaptcha' : 'turnstile')
          : null,
        checked: type === 'checkbox' || type === 'radio' ? !!el.checked : undefined,
        name: el.getAttribute('name') || '',
        id: el.id || '',
        placeholder: el.getAttribute('placeholder') || '',
        label: labelFor(el),
        autocomplete: el.getAttribute('autocomplete') || '',
        inputmode: el.getAttribute('inputmode') || '',
        maxlength: el.getAttribute('maxlength') || '',
        options: el.tagName === 'SELECT'
          ? [...el.options].map((o) => ({ value: o.value, text: o.innerText.trim() })).filter((o) => o.value)
          : undefined,
      });
    });
    const buttons = [];
    document.querySelectorAll('button, input[type=submit], input[type=button], a[role=button], a[href]').forEach((el, i) => {
      if (!visible(el) || el.disabled) return;
      if (el.classList && el.classList.contains('rc-tile')) return; // grid tiles alag handle hote hain
      const text = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
      if (!text) return;
      // Plain links sirf tab, jab wo action jaise lagein (Log in / Sign up...)
      if (el.tagName === 'A' && el.getAttribute('role') !== 'button' &&
          !/log ?in|sign ?up|get started|continue|register|next/i.test(text)) return;
      el.setAttribute('data-sfb-btn', String(i));
      buttons.push({ idx: i, text: text.slice(0, 60), type: (el.getAttribute('type') || '').toLowerCase() });
    });
    // Captcha presence — sirf VISIBLE widget. Multi-step form me captcha
    // baad wale step par hidden pada ho to pehle step par hi solver call
    // ho jata tha (TestGram test me pakda gaya).
    let captcha = null;
    // Width check: hidden step (display:none parent) par width 0 hoti hai,
    // lekin asli widget load hote waqt height 0 ho sakti hai — use miss na karo.
    const visCaptcha = (sel) => [...document.querySelectorAll(sel)].find((el) => {
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' &&
        el.getBoundingClientRect().width > 0;
    }) || null;
    // Entry "Verify you are human" box bhi cf-turnstile class use karta
    // hai lekin uspar data-sitekey nahi — use captcha mat samjho.
    const ts = visCaptcha('.cf-turnstile[data-sitekey], [data-sitekey][class*="turnstile"], iframe[src*="challenges.cloudflare.com"]');
    const rc = visCaptcha('.g-recaptcha, iframe[src*="recaptcha"]');
    const hc = visCaptcha('.h-captcha, iframe[src*="hcaptcha"]');
    const sitekeyOf = (el) => {
      if (!el) return '';
      const own = el.getAttribute?.('data-sitekey') ||
        el.closest?.('[data-sitekey]')?.getAttribute('data-sitekey');
      if (own) return own;
      if (el.tagName === 'IFRAME') {
        try {
          const u = new URL(el.src);
          return u.searchParams.get('k') || u.searchParams.get('sitekey') || '';
        } catch { return ''; }
      }
      const all = document.querySelectorAll('[data-sitekey]');
      return all.length === 1 ? all[0].getAttribute('data-sitekey') : '';
    };
    if (ts) captcha = { kind: 'turnstile', sitekey: sitekeyOf(ts) };
    else if (rc) captcha = { kind: 'recaptcha', sitekey: sitekeyOf(rc) };
    else if (hc) captcha = { kind: 'hcaptcha', sitekey: sitekeyOf(hc) };
    // Hidden captcha widget (multi-step form ke baad wale step par) —
    // engine isse token PREFETCH ke liye use karta hai, abhi solve nahi.
    let prefetchCaptcha = null;
    if (!captcha) {
      const hidden = [...document.querySelectorAll(
        '.g-recaptcha[data-sitekey], .h-captcha[data-sitekey], .cf-turnstile[data-sitekey]')]
        .find((el) => el.getBoundingClientRect().width === 0);
      if (hidden) {
        prefetchCaptcha = {
          kind: hidden.classList.contains('g-recaptcha') ? 'recaptcha'
            : hidden.classList.contains('h-captcha') ? 'hcaptcha' : 'turnstile',
          sitekey: hidden.getAttribute('data-sitekey') || '',
        };
      }
    }
    // Page solver ke liye alag halka widget page declare kare to wahi
    // URL solver ko do (signup page entry-challenge ke peeche ho sakta
    // hai, solver use load nahi kar pata). Sirf same-origin URL chalega.
    const capForUrl = captcha || prefetchCaptcha;
    if (capForUrl) {
      const meta = document.querySelector('meta[name="captcha-solve-url"]');
      const declared = meta && meta.getAttribute('content');
      if (declared) {
        try {
          const u = new URL(declared, location.href);
          if (u.origin === location.origin) capForUrl.solveUrl = u.href;
        } catch {}
      }
    }

    // ---- Challenge detection (Instagram-level pages) ----
    // Verify checkbox / math sawal / image grid / checkpoint / blocked /
    // purane accounts list / video verification — sab pehchano taaki
    // engine rukne ke bajaye user se puchh kar aage badh sake.
    const bodyRaw = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    const errText = [...document.querySelectorAll('.err, [role="alert"]')]
      .filter(visible).map((e) => (e.innerText || '').trim()).filter(Boolean).join(' ').slice(0, 300);
    let grid = null;
    const gridBox = [...document.querySelectorAll('.rc-grid')].find((el) => visible(el) && el.querySelector('.rc-tile'));
    if (gridBox) {
      const tiles = [...gridBox.querySelectorAll('.rc-tile')].filter(visible);
      tiles.forEach((el, i) => el.setAttribute('data-sfb-tile', String(i)));
      const head = gridBox.closest('.rc-box')?.querySelector('.rc-head');
      const target = (head?.querySelector('b')?.innerText || '').trim();
      grid = {
        target,
        tiles: tiles.map((el) => (el.innerText || '').replace(/^\s*\d+\s*/, '').trim()),
        selected: tiles.map((el) => el.classList.contains('selected')),
      };
    }
    const mathMatch = bodyRaw.match(/what is\s+([0-9][0-9\s+\-*/x×().]*?)\s*\?/i);
    const challenge = {
      verifyHuman: /verify you are human|checking your browser|i'?m not a robot/i.test(bodyRaw),
      checkpoint: /we detected unusual activity|security checkpoint|unusual activity/i.test(bodyRaw),
      wasThisYou: /was this you/i.test(bodyRaw),
      videoVerification: /video verification|age verify karo/i.test(bodyRaw),
      accountsList: /pehle se ye accounts|already (have|exist).*account|choose an account/i.test(bodyRaw) &&
        buttons.some((b) => /create new account/i.test(b.text)),
      blocked: /access temporarily blocked|security block|bahut zyada (suspicious|galat|attempts)|too many (requests|attempts)|temporarily blocked/i.test(bodyRaw),
      cooldownMinutes: (() => { const m = bodyRaw.match(/(\d+)\s*minute/i); return m ? Number(m[1]) : null; })(),
      mathQuestion: mathMatch ? mathMatch[1].trim() : null,
      grid,
      errText,
    };
    const demoOtp = (bodyRaw.match(/demo otp:?\s*(\d{4,8})/i) || [])[1] || null;

    return {
      url: location.href,
      title: document.title,
      heading: (document.querySelector('h1,h2')?.innerText || '').trim().slice(0, 120),
      bodyText: bodyRaw.slice(0, 1200),
      fields, buttons, captcha, prefetchCaptcha, challenge, demoOtp,
    };
  });
}

function classifyField(f) {
  const hay = `${f.type} ${f.name} ${f.id} ${f.placeholder} ${f.label} ${f.autocomplete}`.toLowerCase();
  if (f.type === 'file') return 'file';
  if (f.type === 'checkbox' || f.type === 'radio') return 'checkbox';
  if (f.tag === 'select') {
    // DOB split into day/month/year dropdowns
    if (/(dob|birth|janm).*(day|date)|(day|date).*(dob|birth)/.test(hay)) return 'dob_day';
    if (/(dob|birth|janm).*month|month.*(dob|birth)/.test(hay)) return 'dob_month';
    if (/(dob|birth|janm).*year|year.*(dob|birth)/.test(hay)) return 'dob_year';
    if (/^(day|date)$/.test((f.name||f.id||'').toLowerCase())) return 'dob_day';
    if (/^month$/.test((f.name||f.id||'').toLowerCase())) return 'dob_month';
    if (/^year$/.test((f.name||f.id||'').toLowerCase())) return 'dob_year';
    return 'select';
  }
  if (/challenge_answer|checkpoint_challenge|security challenge|security question|what is/.test(hay)) return 'challenge_math';
  if (f.type === 'password' || /pass(word)?|pwd/.test(hay)) return 'password';
  if (/otp|one.?time|verification code|verify code/.test(hay) ||
      (f.autocomplete === 'one-time-code')) return 'otp';
  if (f.type === 'date' || /dob|date of birth|birth|janm/.test(hay)) return 'dob';
  if (/username|user name/.test(hay) || /^username/.test(f.autocomplete || '')) return 'username';
  if (f.type === 'email' || /e-?mail/.test(hay) || f.autocomplete === 'email') return 'email';
  if (f.type === 'tel' || /mobile|phone|whatsapp|contact number/.test(hay) ||
      f.autocomplete === 'tel' || (f.inputmode === 'numeric' && f.maxlength === '10')) return 'mobile';
  if (/first[ _-]?name|given[ _-]?name/.test(hay) || f.autocomplete === 'given-name') return 'name_first';
  if (/last[ _-]?name|sur[ _-]?name|family[ _-]?name/.test(hay) || f.autocomplete === 'family-name') return 'name_last';
  if (/full[ _-]?name|your name|poora naam| naam/.test(hay) || f.autocomplete === 'name' ||
      /^(name|naam|fullname)$/.test((f.name || f.id || '').toLowerCase())) return 'name';
  if (/pin ?code|postal|zip/.test(hay)) return 'pincode';
  return 'text';
}

const PROMPTS = {
  mobile: '📱 Apna 10-digit mobile number bhejo:',
  email: '📧 Apna email bhejo:',
  username: '👤 Apna username bhejo:',
  otp: '🔐 OTP bhejo jo abhi aaya hai:',
  password: '🔑 Password bhejo:',
  dob: '🎂 Date of birth bhejo (DD/MM/YYYY):',
  name: '👤 Apna poora naam bhejo:',
  name_first: '👤 Apna first name bhejo:',
  name_last: '👤 Apna last name bhejo:',
  dob_day: '🎂 Janm ka din (date) bhejo:',
  dob_month: '🎂 Janm ka mahina bhejo:',
  dob_year: '🎂 Janm ka saal bhejo:',
  pincode: '📍 Pincode bhejo:',
  file: '🖼️ Photo/file bhejo jo page maang raha hai:',
  text: null, // uses label
  select: null,
  checkbox: null,
};

function promptFor(field) {
  const kind = field.kind;
  if (kind === 'select') {
    const opts = (field.options || []).map((o, i) => `${i + 1}. ${o.text}`).join('\n');
    return `📋 ${field.label || field.name || 'Option'} choose karo, number bhejo:\n${opts}`;
  }
  if (kind === 'checkbox') return `☑️ "${field.label || field.name || 'Terms'}" — accept karne ke liye YES bhejo:`;
  if (kind === 'challenge_math') return `🧮 Security sawal: ${field.label || 'jawab bhejo'}\nJawab number me bhejo:`;
  if (kind === 'grid') return field.prompt || '🖼️ Grid me sahi box ke number bhejo (jaise 1,4,7):';
  if (kind === 'accounts') return field.prompt || '👥 Purana account login karna hai ya naya banana hai? "naya" ya account ka number bhejo:';
  if (kind === 'general') return field.prompt || '🤔 Page par ye dikh raha hai. Kya karun, batao:';
  if (kind === 'otp' && field.label && /\d{4,8}/.test(field.label)) {
    // Demo/test sites OTP label me dikhati hain — user ko wahi dikhao
    return `🔐 OTP bhejo (${field.label}):`;
  }
  if (PROMPTS[kind]) return PROMPTS[kind];
  const label = field.label || field.placeholder || field.name || 'detail';
  return `✍️ ${label} bhejo:`;
}

const NEXT_RE = /submit|next|continue|proceed|verify|send otp|get otp|register|sign ?up|log ?in|confirm|done|aage|bhejo|create( new)? account|activate|allow|accept|agree|get started/i;
const AVOID_RE = /resend|retake|camera|forgot|back|cancel|skip|log ?in karo|sign ?up karo|privacy|terms/i;
function pickButton(buttons) {
  if (!buttons.length) return null;
  const usable = buttons.filter((b) => !AVOID_RE.test(b.text));
  const pool = usable.length ? usable : buttons;
  return pool.find((b) => b.type === 'submit' && NEXT_RE.test(b.text)) ||
         pool.find((b) => /^(verify|next|continue|submit|sign ?up|confirm|send otp|verify otp|verify and activate|create new account)$/i.test(b.text.trim())) ||
         pool.find((b) => NEXT_RE.test(b.text)) ||
         pool.find((b) => b.type === 'submit') ||
         pool[0];
}

module.exports = { inspectPage, classifyField, promptFor, pickButton };
