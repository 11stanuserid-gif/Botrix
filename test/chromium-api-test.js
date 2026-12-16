'use strict';
// Chromium API mode test:
//  - Fresh DB par Browser Mode = API, existing DB par Local (migration)
//  - Mock remote Chromium (alag process: CDP endpoint + Playwright
//    server endpoint) se jud kar TestGram mock flow pura chalta hai
//  - Saboot: local Chromium launch count = 0 (is process me browser
//    binary ka path bhi band karke chalaya ja sakta hai:
//    PLAYWRIGHT_BROWSERS_PATH=/nonexistent node test/chromium-api-test.js)
//  - URL missing/galat ho to saaf error, crash nahi
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

process.env.SFB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sfb-chrapi-'));
delete process.env.BOT_TOKEN;

const SITE_PORT = 8893;
const MOCK_PORT = 8892;
const CDP_PORT = 19334;
const PW_PORT = 19335;
const suffix = Date.now().toString(36).slice(-6);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfb-chrapi-site-'));
const MOCK_SITEKEY = '6LeMockChrApiKey1234567890abcdefgh';
const MOCK_SECRET = '6LeMockChrApiSecret1234567890abcd';

let pass = 0; let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
}

// ---- Mock captcha solver + siteverify (speed-mock jaisa, tez) ----
const usedTokens = new Set();
let jobSeq = 0;
const jobs = new Map();
const mock = http.createServer((req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'POST' && req.url === '/v1/solve') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const id = `job${++jobSeq}`;
      jobs.set(id, { readyAt: Date.now() + 500, token: `mock-token-${id}-abcdefghijklmnopqrstuv` });
      send(200, { id, status: 'pending' });
    });
    return;
  }
  const m = req.url.match(/^\/v1\/solve\/(.+)$/);
  if (req.method === 'GET' && m) {
    const job = jobs.get(m[1]);
    if (!job) return send(404, { status: 'failed' });
    if (Date.now() >= job.readyAt) return send(200, { status: 'solved', token: job.token });
    return send(200, { status: 'pending' });
  }
  if (req.method === 'POST' && req.url === '/siteverify') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const p = new URLSearchParams(body);
      const token = p.get('response') || '';
      const ok = token.startsWith('mock-token-') && !usedTokens.has(token) && p.get('secret') === MOCK_SECRET;
      if (ok) usedTokens.add(token);
      send(200, ok ? { success: true } : { success: false });
    });
    return;
  }
  send(404, {});
});

const TARGET_EMOJI = {
  cars: '🚗', buses: '🚌', 'traffic lights': '🚦', bicycles: '🚲',
  boats: '⛵', trees: '🌳', dogs: '🐶', cats: '🐱',
  airplanes: '✈️', motorcycles: '🏍️',
};
const ANSWERS = {
  email: `chr.api.${suffix}@gmail.com`, mobile: '9876543210',
  username: `chr_${suffix}`, password: 'Speed@Test123', checkbox: 'YES', text: 'test',
};
function simulatedAnswer(prompt, field) {
  if (field.kind === 'grid') {
    const emoji = TARGET_EMOJI[String(field.target || '').toLowerCase()];
    const nums = (field.tiles || []).map((t, i) => (emoji && t.includes(emoji) ? i + 1 : null)).filter(Boolean);
    return nums.length ? nums.join(',') : 'none';
  }
  if (field.kind === 'accounts') return 'naya';
  if (field.kind === 'general') return 'dobara';
  if (field.kind === 'otp') {
    const m = prompt.match(/demo otp:?\s*(\d{4,8})/i) || prompt.match(/\b(\d{6})\b/);
    return m ? m[1] : '123456';
  }
  if (field.kind === 'challenge_math') {
    const m = prompt.match(/(\d+)\s*([+\-*/x×])\s*(\d+)/);
    if (m) {
      const a = Number(m[1]); const b = Number(m[3]);
      return String(m[2] === '+' ? a + b : m[2] === '-' ? a - b : m[2] === '/' ? a / b : a * b);
    }
    return '0';
  }
  return ANSWERS[field.kind] || 'test';
}

async function waitFor(fn, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const v = await fn(); if (v) return v; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('waitFor timeout');
}

async function main() {
  const db = require('../src/db');
  const browserMod = require('../src/browser');

  // ---- Defaults / migration ----
  check('fresh install: Browser Mode API', db.getSetting('browser_mode') === 'api' && browserMod.browserMode() === 'api');
  const existDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfb-chr-existing-'));
  const seed = `
    process.env.SFB_DATA_DIR = ${JSON.stringify(existDir)};
    const db = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'db.js'))});
    db.upsertUser({ id: 555, username: 'purana', first_name: 'Purana' });
    db.setSetting('target_url', 'https://example.com/');
    db.db.prepare("DELETE FROM settings WHERE key='browser_mode'").run();
  `;
  execFileSync(process.execPath, ['-e', seed], { stdio: 'pipe' });
  const read = `
    process.env.SFB_DATA_DIR = ${JSON.stringify(existDir)};
    const db = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'db.js'))});
    console.log(db.getSetting('browser_mode'));
  `;
  const migrated = execFileSync(process.execPath, ['-e', read], { encoding: 'utf8' }).trim();
  check('existing DB migration: Browser Mode Local (live bot nahi tutega)', migrated === 'local', `got ${migrated}`);

  // ---- Auth tareeke (unit) ----
  const { authHeaders, withKeyQuery } = browserMod._test;
  check('auth x-api-key header', authHeaders({ key: 'k1', auth: 'x-api-key' })['X-API-Key'] === 'k1');
  check('auth bearer header', authHeaders({ key: 'k1', auth: 'bearer' }).Authorization === 'Bearer k1');
  check('auth query param', withKeyQuery('https://h:1/x', { key: 'k1', auth: 'query' }).includes('api_key=k1'));
  check('auth none: key nahi jati', Object.keys(authHeaders({ key: 'k1', auth: 'none' })).length === 0);

  // ---- Mock remote Chromium alag process me ----
  // CDP browser (remote-debugging-port) + Playwright server (launchServer).
  // Is process ke env me PLAYWRIGHT_BROWSERS_PATH band ho sakta hai,
  // isliye child ko saaf env do (asli server bhi alag machine hota hai).
  const childEnv = { ...process.env };
  delete childEnv.PLAYWRIGHT_BROWSERS_PATH;
  const remoteScript = `
    const { chromium } = require(${JSON.stringify(path.join(__dirname, '..', 'node_modules', 'playwright'))});
    (async () => {
      const cdp = await chromium.launch({ headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=${CDP_PORT}', '--remote-debugging-address=127.0.0.1'] });
      const server = await chromium.launchServer({ headless: true, port: ${PW_PORT},
        args: ['--no-sandbox', '--disable-dev-shm-usage'] });
      console.log('READY ' + server.wsEndpoint());
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  const remote = spawn(process.execPath, ['-e', remoteScript], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let remoteOut = '';
  remote.stdout.on('data', (d) => { remoteOut += d; });
  remote.stderr.on('data', (d) => process.stderr.write('[remote] ' + d));
  const wsEndpoint = await waitFor(() => {
    const m = remoteOut.match(/READY (\S+)/);
    return m && m[1];
  });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).ok);
  console.log('mock remote Chromium ready: CDP http://127.0.0.1:' + CDP_PORT + ' | Playwright ws endpoint mila');

  // ---- TestGram mock site + solver ----
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  fs.writeFileSync(path.join(tmp, 'recaptcha.json'),
    JSON.stringify({ siteKey: MOCK_SITEKEY, secretKey: MOCK_SECRET }), { mode: 0o600 });
  const site = spawn('node', [path.join(__dirname, '..', 'test-site', 'server.js')], {
    env: {
      ...process.env, TEST_SITE_PORT: String(SITE_PORT),
      TEST_SITE_DATA_FILE: path.join(tmp, 'state.json'),
      TEST_SITE_RECAPTCHA_FILE: path.join(tmp, 'recaptcha.json'),
      TEST_SITE_RECAPTCHA_SETUP_FILE: path.join(tmp, 'setup.json'),
      TEST_SITE_RECAPTCHA_SITEVERIFY_URL: `http://127.0.0.1:${MOCK_PORT}/siteverify`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  site.stderr.on('data', (d) => process.stderr.write('[site-err] ' + d));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SITE_PORT}/health`)).ok);

  db.setSetting('target_url', `http://127.0.0.1:${SITE_PORT}/`);
  db.setSetting('captcha_base', `http://127.0.0.1:${MOCK_PORT}`);
  db.setSetting('captcha_key_main', 'mock-key');
  db.setSetting('auto_name', '1');
  db.setSetting('auto_dob', '1');
  db.setSetting('desktop_mode', '1');
  db.setSetting('network_mode', 'real');
  db.setSetting('proxy_line', '');

  try {
    // ---- CDP endpoint (http base) + API key header ----
    db.setSetting('browser_mode', 'api');
    db.setSetting('chromium_url', `http://127.0.0.1:${CDP_PORT}`);
    db.setSetting('chromium_key', 'test-api-key');
    db.setSetting('chromium_auth', 'x-api-key');
    let t = await browserMod.testChromiumConnection();
    check('CDP http base: Test Connection OK', t.ok && t.kind === 'remote-cdp' && t.pageOk, JSON.stringify(t));
    console.log(`  CDP version=${t.version} ms=${t.ms}`);

    // ---- Poora flow API mode me (CDP) ----
    const { runFlow } = require('../src/engine');
    const t0 = Date.now();
    const result = await runFlow({
      progress: () => {},
      ask: async (prompt, field) => simulatedAnswer(prompt, field),
    });
    const totalS = ((Date.now() - t0) / 1000).toFixed(1);
    check('API mode (CDP) me TestGram flow pura PASS', result.ok === true, result.summary.split('\n')[0]);
    console.log(`  flow time=${totalS}s summary=${result.summary.split('\n')[0]}`);
    const accounts = await (await fetch(`http://127.0.0.1:${SITE_PORT}/api/accounts`)).json().catch(() => null);
    check('account active bana', (accounts?.accounts || []).some((a) => a.status === 'active'),
      JSON.stringify(accounts?.accounts?.map((a) => a.status)));
    let st = browserMod.browserStatus();
    check('SABOOT: local Chromium launch = 0', st.localLaunches === 0, `localLaunches=${st.localLaunches}`);
    check('remote connect hua', st.remoteConnects >= 1, `remoteConnects=${st.remoteConnects}`);

    // ---- Playwright server endpoint (ws) + bearer ----
    await browserMod.closeBrowser();
    db.setSetting('chromium_url', wsEndpoint);
    db.setSetting('chromium_auth', 'bearer');
    t = await browserMod.testChromiumConnection();
    check('Playwright ws endpoint: Test Connection OK', t.ok && t.kind === 'remote-playwright' && t.pageOk, JSON.stringify(t));
    const ctx = await browserMod.newRunContext(null, { network: 'real' });
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${SITE_PORT}/`, { waitUntil: 'domcontentloaded' });
    const title = await page.title();
    check('Playwright endpoint par page khula (desktop context)', !!title, title);
    await ctx.close();
    st = browserMod.browserStatus();
    check('SABOOT phir: local launch ab bhi 0', st.localLaunches === 0);

    // ---- Query auth ke saath CDP ----
    await browserMod.closeBrowser();
    db.setSetting('chromium_url', `http://127.0.0.1:${CDP_PORT}`);
    db.setSetting('chromium_auth', 'query');
    t = await browserMod.testChromiumConnection();
    check('query auth ke saath CDP jud gaya', t.ok, JSON.stringify(t));

    // ---- URL missing: saaf error, crash nahi ----
    await browserMod.closeBrowser();
    db.setSetting('chromium_url', '');
    t = await browserMod.testChromiumConnection();
    check('URL missing: Test Connection saaf fail', !t.ok && /URL set nahi/.test(t.error), t.error);
    const r2 = await runFlow({ progress: () => {}, ask: async () => 'test' });
    check('URL missing: run par saaf error summary', !r2.ok && /Chromium API URL set nahi/.test(r2.summary), r2.summary);
    check('statusLine admin ko URL set karne ko kehta hai', /URL set nahi/.test(browserMod.statusLine()));

    // ---- Galat URL: retry ke baad saaf error ----
    db.setSetting('chromium_url', 'http://127.0.0.1:9');
    const t3 = Date.now();
    t = await browserMod.testChromiumConnection();
    check('galat URL: saaf connect-fail error', !t.ok && /jud nahi paya/.test(t.error), t.error);
    console.log(`  galat URL error time=${Date.now() - t3}ms`);
    db.setSetting('chromium_url', 'notaurl');
    t = await browserMod.testChromiumConnection();
    check('bekaar URL shape: saaf error', !t.ok && /sahi nahi/.test(t.error), t.error);
  } finally {
    await browserMod.closeBrowser().catch(() => {});
    site.kill('SIGTERM');
    remote.kill('SIGTERM');
    mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\n=== CHROMIUM API TEST: ${pass} PASS, ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error('FAIL', e); process.exit(1); });
