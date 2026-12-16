'use strict';
// Shared pre-warmed Chromium manager: launch once, reuse, isolated context per run,
// auto-relaunch on crash/disconnect, launch retry with backoff, concurrency cap + queue.
const { chromium } = require('playwright');
const { getSetting, log } = require('./db');
const { proxyApiConfig, createProxySession } = require('./proxy-api');
const { startBridge } = require('./connect-bridge');

const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT_RUNS || 5));
let browser = null;
let launching = null;
let browserKind = null; // 'local' | 'remote-cdp' | 'remote-playwright'
let connectedConfig = '';
let localLaunches = 0; // test evidence: API mode me ye 0 rehna chahiye
let remoteConnects = 0;
let activeContexts = 0;
let activeRuns = 0;
const waitQueue = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseProxy(line) {
  if (!line) return undefined;
  const t = line.trim();
  if (/^https?:\/\//.test(t)) return { server: t };
  const parts = t.split(':');
  if (parts.length === 2) return { server: `http://${parts[0]}:${parts[1]}` };
  if (parts.length === 4) return { server: `http://${parts[0]}:${parts[1]}`, username: parts[2], password: parts[3] };
  return undefined;
}

// VM se Chromium ka direct internet band hai (egress proxy sirf Node/curl ke
// liye hai). Isliye jo request Arkose proxy se nahi jaati (static script/CSS,
// ya proxy down hone par fallback), use Node fetch se laakar fulfill karte
// hain — Node fetch env egress proxy use karta hai, aam server par direct.
async function fetchFulfill(route, context) {
  const req = route.request();
  const url = req.url();
  if (!/^https?:\/\//i.test(url)) return false;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(url)) return false; // local test form direct
  const headers = {};
  for (const [k, v] of Object.entries(req.headers())) {
    if (!['host', 'content-length', 'connection', 'accept-encoding'].includes(k.toLowerCase())) headers[k] = v;
  }
  try {
    const res = await fetch(url, {
      method: req.method(), headers,
      body: ['GET', 'HEAD'].includes(req.method()) ? undefined : req.postDataBuffer() || undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(req.resourceType() === 'document' ? 25000 : 15000),
    });
    const body = Buffer.from(await res.arrayBuffer());
    // Set-Cookie fulfill headers me kho jata hai (multiple cookies ek string
    // me jud jaati hain) — context me seedha add karo, warna Instagram
    // jaisi sites "page isn't available" deti hain.
    try {
      const cookies = (res.headers.getSetCookie ? res.headers.getSetCookie() : [])
        .map((sc) => {
          const [pair] = sc.split(';');
          const i = pair.indexOf('=');
          if (i < 1) return null;
          return { name: pair.slice(0, i).trim(), value: pair.slice(i + 1).trim(), url: new URL(url).origin };
        }).filter(Boolean);
      if (cookies.length && context) await context.addCookies(cookies).catch(() => {});
    } catch {}
    const respHeaders = {};
    res.headers.forEach((v, k) => {
      if (!['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'set-cookie'].includes(k)) respHeaders[k] = v;
    });
    await route.fulfill({ status: res.status, headers: respHeaders, body });
    return true;
  } catch (e) {
    log('warn', `direct fetch fail (${req.resourceType()}): ${e.message.split('\n')[0]}`);
    return false;
  }
}

// ---- Browser mode: 'api' (default fresh install; Chromium alag server
// se API key + base URL se, is machine par install hi nahi) ya 'local'
// (optional, badi machine/VPS ke liye). Existing production DB migration
// me 'local' milta hai (db.js), taaki live bot na tute.
function browserMode() {
  const m = String(getSetting('browser_mode') || '').toLowerCase();
  if (m === 'api' || m === 'local') return m;
  return getSetting('chromium_url') ? 'api' : 'local';
}
function chromiumConfig() {
  return {
    mode: browserMode(),
    url: String(getSetting('chromium_url') || '').trim(),
    key: String(getSetting('chromium_key') || '').trim(),
    auth: String(getSetting('chromium_auth') || 'x-api-key').toLowerCase(),
  };
}
const configFingerprint = (c) => `${c.mode}|${c.url}|${c.auth}|${c.key ? c.key.length + ':' + c.key.slice(-2) : ''}`;

function chromiumError(message, code) {
  const e = new Error(message);
  e.code = code || 'CHROMIUM_ERROR';
  e.chromium = true;
  return e;
}

// API key bhejne ka tareeka admin chunta hai: X-API-Key header (default),
// Authorization Bearer, ya URL query (?api_key=). Kuch services teeno me
// se ek hi maangti hain, isliye option rakha hai.
function authHeaders(cfg) {
  if (!cfg.key) return {};
  if (cfg.auth === 'bearer') return { Authorization: `Bearer ${cfg.key}` };
  if (cfg.auth === 'query' || cfg.auth === 'none') return {};
  return { 'X-API-Key': cfg.key };
}
function withKeyQuery(url, cfg) {
  if (!cfg.key || cfg.auth !== 'query') return url;
  try {
    const u = new URL(url);
    if (!u.searchParams.has('api_key')) u.searchParams.set('api_key', cfg.key);
    return u.toString();
  } catch { return url; }
}

// Remote endpoint ki pehchan URL shape se:
//  - ws/wss + /devtools/browser/...  -> CDP
//  - ws/wss (koi aur path)           -> Playwright server (connect)
//  - http/https base                 -> pehle /json/version se CDP
//    discovery; na mile aur path me playwright/pw ho to ws bana kar
//    Playwright connect; warna connectOverCDP(http) try.
// Isse Arkose second version ka jo bhi shape aaye, judne ke chances
// sabse zyada rehte hain.
async function connectRemote(cfg) {
  const raw = cfg.url;
  if (!raw) {
    throw chromiumError(
      '🌐 Chromium API URL set nahi hai. Admin panel (Telegram /admin → 🌐 Chromium, ya website panel) ' +
      'me Chromium base URL + API key dalo, phir run karo. (Chhote device par Chromium install nahi hota, ' +
      'wo alag server se API se chalta hai.)',
      'CHROMIUM_API_NOT_SET');
  }
  let u;
  try { u = new URL(raw); } catch {
    throw chromiumError(`🌐 Chromium URL sahi nahi hai: "${raw.slice(0, 80)}" — http://, https://, ws:// ya wss:// se shuru hona chahiye. Admin panel me sahi base URL dalo.`, 'CHROMIUM_API_BAD_URL');
  }
  const headers = authHeaders(cfg);
  const timeout = 30000;
  const errors = [];
  const tryCdp = async (endpoint) => {
    const b = await chromium.connectOverCDP(withKeyQuery(endpoint, cfg), { timeout, headers });
    return { browser: b, kind: 'remote-cdp' };
  };
  const tryPw = async (endpoint) => {
    const b = await chromium.connect(withKeyQuery(endpoint, cfg), { timeout, headers });
    return { browser: b, kind: 'remote-playwright' };
  };

  if (u.protocol === 'ws:' || u.protocol === 'wss:') {
    const order = /\/devtools\/browser\//.test(u.pathname) ? [tryCdp, tryPw] : [tryPw, tryCdp];
    for (const fn of order) {
      try { return await fn(raw); } catch (e) { errors.push(e.message.split('\n')[0]); }
    }
  } else if (u.protocol === 'http:' || u.protocol === 'https:') {
    // 1) CDP discovery: GET <base>/json/version (headers ke saath)
    const base = raw.replace(/\/+$/, '');
    try {
      const res = await fetch(withKeyQuery(`${base}/json/version`, cfg), {
        headers, signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        const j = await res.json().catch(() => null);
        if (j && j.webSocketDebuggerUrl) {
          // Discovery wala ws aksar server ke andar ka host deta hai;
          // bahar se judne ke liye host/port base URL wala rakho.
          let ws = j.webSocketDebuggerUrl;
          try {
            const w = new URL(ws);
            const b2 = new URL(base);
            if (w.hostname !== b2.hostname) {
              w.protocol = b2.protocol === 'https:' ? 'wss:' : 'ws:';
              w.hostname = b2.hostname;
              w.port = b2.port;
              ws = w.toString();
            }
          } catch {}
          try { return await tryCdp(ws); } catch (e) { errors.push(e.message.split('\n')[0]); }
        }
      } else {
        errors.push(`/json/version HTTP ${res.status}`);
      }
    } catch (e) { errors.push(e.message.split('\n')[0]); }
    // 2) Playwright server jaisa path ho to ws bana kar connect
    if (/playwright|\/pw(\/|$)/i.test(u.pathname)) {
      const ws = raw.replace(/^http/, 'ws');
      try { return await tryPw(ws); } catch (e) { errors.push(e.message.split('\n')[0]); }
    }
    // 3) Aakhri try: connectOverCDP seedha http base par
    try { return await tryCdp(base); } catch (e) { errors.push(e.message.split('\n')[0]); }
  } else {
    throw chromiumError(`🌐 Chromium URL ka protocol "${u.protocol}" nahi chalega — http/https/ws/wss wala base URL dalo.`, 'CHROMIUM_API_BAD_URL');
  }
  throw chromiumError(
    `🌐 Chromium API server se jud nahi paya (${u.protocol}//${u.host}). ` +
    'Base URL aur API key check karo, server chalu hai ya nahi dekho, phir dobara try karo. ' +
    `(${errors[0] || 'connection fail'})`,
    'CHROMIUM_API_CONNECT_FAIL');
}

async function launchOnce(cfg) {
  if (cfg.mode === 'api') {
    const { browser: b, kind } = await connectRemote(cfg);
    browserKind = kind;
    remoteConnects++;
    log('info', `Chromium API mode: remote server se jud gaya (${kind})`);
    return b;
  }
  try {
    const b = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
        '--disable-blink-features=AutomationControlled',
        '--no-first-run', '--disable-extensions', '--mute-audio',
      ],
    });
    browserKind = 'local';
    localLaunches++;
    return b;
  } catch (e) {
    if (/executable doesn't exist|Failed to launch|ENOENT/i.test(e.message)) {
      throw chromiumError(
        '🌐 Local Chromium is machine par install nahi hai. Ya to admin panel me Browser Mode = API karke ' +
        'Chromium base URL + API key dalo (chhote device ke liye yahi sahi hai), ya installer ko ' +
        '--with-chromium ke saath chalao.',
        'CHROMIUM_LOCAL_MISSING');
    }
    throw e;
  }
}

async function getBrowser() {
  const cfg = chromiumConfig();
  const fp = configFingerprint(cfg);
  if (browser && browser.isConnected() && connectedConfig === fp) return browser;
  if (launching) return launching;
  launching = (async () => {
    // Settings badal gayi (mode/URL/key) to purana connection band karke
    // naye se judo — admin ko restart ki zaroorat nahi.
    if (browser && connectedConfig !== fp) {
      const old = browser;
      browser = null; browserKind = null; connectedConfig = '';
      await old.close().catch(() => {});
      log('info', 'Chromium settings badli, naya connection bana raha hoon');
    }
    // API mode me ek retry (kul 2 try), local me 3 try. URL hi set na
    // ho to retry ka matlab nahi — turant saaf error.
    const maxAttempts = cfg.mode === 'api' ? 2 : 3;
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const b = await launchOnce(cfg);
        browser = b;
        connectedConfig = fp;
        b.on('disconnected', () => {
          log('warn', 'Chromium disconnect ho gaya, agle run par dobara judega');
          if (browser === b) { browser = null; browserKind = null; connectedConfig = ''; }
        });
        log('info', `Chromium ready (${browserKind}, v${b.version()})`);
        return b;
      } catch (e) {
        lastErr = e;
        if (e.code === 'CHROMIUM_API_NOT_SET' || e.code === 'CHROMIUM_API_BAD_URL' || e.code === 'CHROMIUM_LOCAL_MISSING') throw e;
        log('warn', `Chromium connect fail (try ${attempt}/${maxAttempts}): ${e.message.split('\n')[0]}`);
        if (attempt < maxAttempts) await sleep(1500);
      }
    }
    throw lastErr;
  })();
  try { return await launching; } finally { launching = null; }
}

// Admin panel ka Test Connection: alag se jud kar version/health batao,
// chal rahe shared browser ko haath mat lagao.
async function testChromiumConnection() {
  const cfg = chromiumConfig();
  const t0 = Date.now();
  try {
    let b; let kind;
    if (cfg.mode === 'api') {
      ({ browser: b, kind } = await connectRemote(cfg));
    } else {
      b = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
        .catch((e) => { throw chromiumError(`Local Chromium launch fail: ${e.message.split('\n')[0]}`, 'CHROMIUM_LOCAL_MISSING'); });
      kind = 'local';
    }
    const version = b.version();
    const ctx = await b.newContext().catch(() => null);
    let pageOk = false;
    if (ctx) {
      const page = await ctx.newPage().catch(() => null);
      if (page) { await page.goto('about:blank').catch(() => {}); pageOk = true; }
      await ctx.close().catch(() => {});
    }
    await b.close().catch(() => {});
    return { ok: true, mode: cfg.mode, kind, version, pageOk, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, mode: cfg.mode, error: e.message, code: e.code || '', ms: Date.now() - t0 };
  }
}

// Pre-warm at bot start so first user run is fast. Non-fatal.
async function warmBrowser() {
  try { await getBrowser(); return true; }
  catch (e) { log('warn', `Chromium pre-warm fail: ${e.message}`); return false; }
}

// Concurrency cap with FIFO queue. Queue position dikhao aur aage
// badhne par har waiting user ko update karo. progress(text, kind)
// kind='queue'|'queue-turn' — bot language ke hisaab se message banata hai;
// progress na ho to default Hinglish text jata hai.
async function acquireSlot(progress) {
  if (activeRuns < MAX_CONCURRENT) { activeRuns++; return; }
  const entry = { resolve: null, progress };
  // Entry pehle queue me daalo (sync), warna do ek-saath aane walo ko
  // dono ko position 1 mil jati hai (progress await ke beech race).
  const promise = new Promise((resolve) => { entry.resolve = resolve; waitQueue.push(entry); });
  const pos = waitQueue.length;
  try {
    await progress?.(`⏳ Queue me ho, position ${pos}. Aage badhte hi bata dunga...`, 'queue', pos);
  } catch {}
  await promise;
  activeRuns++;
  try { await progress?.('▶️ Tumhari baari aa gayi, run shuru ho raha hai...', 'queue-turn', 0); } catch {}
}
function releaseSlot() {
  activeRuns = Math.max(0, activeRuns - 1);
  const next = waitQueue.shift();
  if (next) next.resolve();
  // Baaki waiting users ko nayi position batao
  waitQueue.forEach((entry, i) => {
    const pos = i + 1;
    Promise.resolve(entry.progress?.(
      `⏳ Queue me aage badh gaye ho, ab position ${pos}...`, 'queue', pos)).catch(() => {});
  });
}

// Desktop Mode admin toggle (DB setting desktop_mode, default ON).
// ON = desktop site profile (Windows Chrome, 1600x900), OFF = Pixel mobile.
function desktopMode() {
  return getSetting('desktop_mode', '1') !== '0';
}

function runProfile(browserVersion) {
  if (desktopMode()) {
    const major = String(browserVersion || '131').split('.')[0] || '131';
    return {
      viewport: { width: 1600, height: 900 },
      screen: { width: 1600, height: 900 },
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
      userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
      platform: 'Win32',
    };
  }
  return {
    viewport: { width: 412, height: 915 },
    screen: { width: 412, height: 915 },
    deviceScaleFactor: 2.625,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l',
  };
}

// Isolated context per run: desktop (default) ya mobile fingerprint.
// Network modes (opts.network ya DB setting network_mode, default 'auto'):
//  - 'proxy-api': Arkose Proxy API interception, sticky Telangana/AP IP.
//    Kuch strict sites (Instagram) interception pakad leti hain — ajax
//    calls generic error dekar block page render kar deti hain.
//  - 'real': koi interception nahi, Chromium ka apna network stack
//    (CONNECT bridge se egress proxy, ya VPS par direct). TLS/header
//    fingerprint asli browser ka rehta hai, strict sites render hoti hain.
//  - 'auto': proxy_line > proxy-api (key ho to) > real. Engine fields na
//    mile to 'real' par ek retry karta hai.
// progress(text) optional for proxy notes.
async function newRunContext(progress, opts = {}) {
  const b = await getBrowser();
  const line = getSetting('proxy_line');
  const apiCfg = proxyApiConfig();
  const mode = opts.network || getSetting('network_mode', 'auto');
  const useProxyApi = !line && apiCfg.enabled && mode !== 'real';
  const proxySession = useProxyApi ? createProxySession(progress) : null;
  if (useProxyApi) log('info', `proxy API session ${proxySession.sessionId} (base ${apiCfg.base})`);
  // Real-network mode: proxy_line (asli CONNECT proxy) ya local bridge.
  let contextProxy = parseProxy(line);
  let ignoreHTTPSErrors = false;
  if (!useProxyApi && !contextProxy) {
    const bridge = await startBridge().catch(() => null);
    if (bridge) {
      contextProxy = bridge;
      // Egress proxy MITM CA use karta hai jo Chromium ke paas nahi hai.
      ignoreHTTPSErrors = true;
      log('info', 'real-network mode: CONNECT bridge (egress proxy)');
      try { await progress?.('🌐 Real browser network mode'); } catch {}
    } else {
      log('info', 'real-network mode: direct (koi upstream proxy nahi)');
    }
  }
  const profile = runProfile(b.version());
  log('info', `browser profile: ${desktopMode() ? 'desktop (1600x900, Windows Chrome)' : 'mobile (Pixel)'}`);
  const context = await b.newContext({
    proxy: contextProxy,
    ignoreHTTPSErrors,
    viewport: profile.viewport,
    screen: profile.screen,
    deviceScaleFactor: profile.deviceScaleFactor,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    userAgent: profile.userAgent,
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    colorScheme: 'light',
  });
  context.networkMode = useProxyApi ? 'proxy-api' : 'real';
  activeContexts++;
  context.on('close', () => { activeContexts = Math.max(0, activeContexts - 1); });
  // Hide webdriver flag + consistent navigator props (platform UA se match)
  await context.addInitScript((platform) => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-IN', 'en'] });
    Object.defineProperty(navigator, 'platform', { get: () => platform });
    if (!window.chrome) window.chrome = { runtime: {} };
  }, profile.platform);
  // Real-network mode me interception bilkul nahi — images/fonts sab
  // asli browser ki tarah load honge (fingerprint consistent rehta hai).
  if (!proxySession) {
    context.proxySession = null;
    return context;
  }
  // Speed: block images/fonts/media, keep CSS/JS/documents/XHR.
  // Proxy API mode: forward everything else through Arkose /v1/proxy;
  // handle() returns false on API failure -> direct continue (fallback).
  await context.route('**/*', async (route) => {
    const type = route.request().resourceType();
    if (type === 'image' || type === 'font' || type === 'media') return route.abort().catch(() => {});
    // Static script/CSS Arkose proxy se nahi — har bundle forward karna heavy
    // pages (Instagram) ko 45s+ slow kar deta hai. Page (document) aur API
    // calls (xhr/fetch) hi proxy se jaate hain, wahi IP matter karta hai.
    if (!(proxySession && (type === 'script' || type === 'stylesheet'))) {
      if (proxySession) {
        const handled = await proxySession.handle(route, context).catch(() => false);
        if (handled) return;
      }
    }
    // Direct path (static files / proxy-down fallback): Node fetch se fulfill,
    // warna Chromium direct (local URLs ke liye).
    if (await fetchFulfill(route, context).catch(() => false)) return;
    return route.continue().catch(() => {});
  });
  context.proxySession = proxySession;
  return context;
}

function browserStatus() {
  const up = !!(browser && browser.isConnected());
  return {
    running: up,
    kind: up ? browserKind : null,
    version: up ? browser.version() : null,
    contexts: activeContexts,
    activeRuns,
    queued: waitQueue.length,
    maxConcurrent: MAX_CONCURRENT,
    mode: browserMode(),
    apiUrlSet: !!chromiumConfig().url,
    localLaunches,
    remoteConnects,
  };
}
function statusLine() {
  const s = browserStatus();
  const mode = desktopMode() ? '🖥 Desktop' : '📱 Mobile';
  const bmode = s.mode === 'api' ? 'Chromium API' : 'Local Chromium';
  if (s.running) return `🌐 Browser: ON (${bmode}, Chrome ${s.version}, ${mode}) | Runs: ${s.activeRuns}/${s.maxConcurrent} | Queue: ${s.queued}`;
  if (s.mode === 'api' && !s.apiUrlSet) return `🌐 Browser: Chromium API URL set nahi hai — admin panel me base URL + API key dalo (${mode})`;
  return `🌐 Browser: OFF (agle run par ${s.mode === 'api' ? 'API server se judega' : 'khulega'}, ${mode}) | Queue: ${s.queued}`;
}

// Test/maintenance helper: force-close shared browser (simulates crash).
async function closeBrowser() {
  const b = browser;
  browser = null; browserKind = null; connectedConfig = '';
  if (b) await b.close().catch(() => {});
}

module.exports = { _test: { authHeaders, withKeyQuery, connectRemote }, getBrowser, warmBrowser, newRunContext, acquireSlot, releaseSlot, browserStatus, statusLine, closeBrowser, parseProxy, desktopMode, browserMode, chromiumConfig, testChromiumConnection, MAX_CONCURRENT };
