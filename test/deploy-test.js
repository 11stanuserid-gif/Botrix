'use strict';
// Deployable product test — fresh install simulation, temp DB, mock token
// verify. Koi asli Telegram token/account use nahi hota.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

process.env.SFB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sfb-deploy-'));
delete process.env.BOT_TOKEN;
delete process.env.ADMIN_TELEGRAM_ID;

const db = require('../src/db');
const { startWeb, checkPassword } = require('../src/web');
const { userPanelOn, userPanelAllows } = require('../src/bot');

let pass = 0; let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
}

async function main() {
  // ---- Fresh DB defaults ----
  check('fresh install: User Panel OFF', db.getSetting('user_panel') === '0' && !userPanelOn());
  check('fresh install: channel gate OFF', db.getSetting('gate_enabled') === '0');
  check('User Panel OFF par non-admin blocked', userPanelAllows(999001) === false);

  // ---- Existing DB migration: User Panel ON rahe ----
  const existDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfb-existing-'));
  const seedScript = `
    process.env.SFB_DATA_DIR = ${JSON.stringify(existDir)};
    const db = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'db.js'))});
    db.upsertUser({ id: 555, username: 'purana', first_name: 'Purana' });
    db.setSetting('target_url', 'https://example.com/');
    // user_panel jaan-bujh kar delete: migration ko ON set karna chahiye
    db.db.prepare("DELETE FROM settings WHERE key='user_panel'").run();
  `;
  execFileSync(process.execPath, ['-e', seedScript], { stdio: 'pipe' });
  const readScript = `
    process.env.SFB_DATA_DIR = ${JSON.stringify(existDir)};
    const db = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'db.js'))});
    console.log(db.getSetting('user_panel'));
  `;
  const migrated = execFileSync(process.execPath, ['-e', readScript], { encoding: 'utf8' }).trim();
  check('existing DB migration: User Panel ON (live users band nahi)', migrated === '1', `got ${migrated}`);

  // ---- Web server: setup wizard ----
  const startedBots = [];
  const { server, port, setupSecret } = await startWeb({
    port: 0,
    verifyToken: async (token) => (token === '111:GOODTOKEN' || token === '222:NEWTOKEN'
      ? { username: token.startsWith('111') ? 'testbot' : 'newbot' } : null),
    onSetupComplete: async (token) => { startedBots.push(token); },
    onTokenChange: async (token) => { startedBots.push(token); },
    onRestart: async () => { startedBots.push('restart'); },
    getTelegram: () => ({ sendMessage: async () => ({}) }),
  });
  const base = `http://127.0.0.1:${port}`;
  check('setup secret bana', !!setupSecret && setupSecret.length === 32);

  let r = await fetch(`${base}/setup/${setupSecret}`);
  let html = await r.text();
  check('setup page khulta hai (token/admin/password fields)',
    r.status === 200 && html.includes('Bot Token') && html.includes('Admin Telegram ID'));
  r = await fetch(`${base}/setup/galatsecret`);
  check('galat setup link 404', r.status === 404);
  r = await fetch(`${base}/`);
  check('setup se pehle root par setup-baki message', (await r.text()).includes('Setup baaki hai'));

  const postForm = (url, data, cookie) => fetch(url, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}) },
    body: new URLSearchParams(data).toString(),
  });

  r = await postForm(`${base}/setup/${setupSecret}`, { token: '999:BAD', admin_id: '777', password: 'secret1' });
  check('galat token reject', (await r.text()).includes('verify nahi hua') && !db.getSetting('bot_token'));
  r = await postForm(`${base}/setup/${setupSecret}`, { token: '111:GOODTOKEN', admin_id: 'abc', password: 'secret1' });
  check('galat admin ID reject', (await r.text()).includes('sirf number'));
  r = await postForm(`${base}/setup/${setupSecret}`, { token: '111:GOODTOKEN', admin_id: '777', password: '123' });
  check('chhota password reject', (await r.text()).includes('6 character'));

  r = await postForm(`${base}/setup/${setupSecret}`, { token: '111:GOODTOKEN', admin_id: '777', password: 'secret1' });
  html = await r.text();
  check('setup complete: bot live page', html.includes('Bot Live Ho Gaya') && html.includes('@testbot'));
  check('setup: token/admin DB me save', db.getSetting('bot_token') === '111:GOODTOKEN' && db.getSetting('admin_id') === '777');
  check('setup: password hash save (plain nahi)', checkPassword('secret1') && !db.getSetting('web_password_hash').includes('secret1'));
  check('setup: User Panel OFF raha (sirf admin)', db.getSetting('user_panel') === '0');
  check('setup: bot start callback chala', startedBots.includes('111:GOODTOKEN'));
  r = await fetch(`${base}/setup/${setupSecret}`);
  check('setup link use ke baad expire (404)', r.status === 404);
  check('admin ko User Panel OFF par bhi allowed', userPanelAllows(777) === true);

  // ---- Login bina access nahi ----
  r = await fetch(`${base}/api/state`);
  check('bina login API 401', r.status === 401);
  r = await fetch(`${base}/`);
  check('bina login panel nahi, login page', (await r.text()).includes('Website Password'));
  r = await postForm(`${base}/login`, { password: 'galat' });
  check('galat password login reject', r.status === 401);
  r = await postForm(`${base}/login`, { password: 'secret1' });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  check('sahi password login + session cookie', r.status === 302 && cookie.startsWith('sfb_session='));
  r = await fetch(`${base}/`, { headers: { Cookie: cookie } });
  html = await r.text();
  check('login ke baad pura panel (token change section bhi)',
    html.includes('Website Admin Panel') && html.includes('Bot Token / Admin ID / Password'));

  const api = async (pathName, body) => {
    const res = await fetch(base + pathName, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  let a = await api('/api/state');
  check('state: settings + users + logs aate hain', a.status === 200 && a.json.settings.user_panel === '0');
  check('state: token/keys plain nahi dikhte', !JSON.stringify(a.json).includes('GOODTOKEN'));

  a = await api('/api/settings', { key: 'target_url', value: 'https://example.org/form' });
  check('web se target URL change DB me save (live)', a.json.ok && db.getSetting('target_url') === 'https://example.org/form');
  a = await api('/api/settings', { key: 'target_url', value: 'bina-http' });
  check('galat target URL reject', a.status === 400);
  a = await api('/api/settings', { key: 'bot_token', value: 'hack' });
  check('settings API se token change nahi (alag verified route hai)', a.status === 400 && db.getSetting('bot_token') === '111:GOODTOKEN');
  a = await api('/api/settings', { key: 'captcha_key_main', value: 'TESTKEY123' });
  check('web se captcha key save', a.json.ok && db.getSetting('captcha_key_main') === 'TESTKEY123');
  a = await api('/api/state');
  check('key masked dikhti hai', a.json.settings.captcha_key_main_mask.includes('••••')
    && !JSON.stringify(a.json).includes('TESTKEY123'));

  a = await api('/api/toggle', { key: 'user_panel' });
  check('web se User Panel ON', a.json.value === '1' && userPanelOn() && userPanelAllows(999001));
  a = await api('/api/toggle', { key: 'user_panel' });
  check('web se User Panel OFF wapas', a.json.value === '0' && !userPanelAllows(999001));
  for (const k of ['auto_name', 'auto_dob', 'desktop_mode', 'gate_enabled', 'daily_report']) {
    const before = (await api('/api/state')).json.settings[k];
    const t = await api('/api/toggle', { key: k });
    check(`toggle ${k} badla`, t.json.ok && t.json.value !== before);
    await api('/api/toggle', { key: k }); // wapas purana
  }

  // Users: points/block/bonus
  db.upsertUser({ id: 999001, username: 'u1', first_name: 'User1' });
  a = await api('/api/users/points', { id: 999001, points: 10 });
  check('web se user points diye', a.json.ok && a.json.points === 13);
  a = await api('/api/users/block', { id: 999001, blocked: true });
  check('web se user block', a.json.ok && db.getUser(999001).blocked === 1);
  a = await api('/api/users/block', { id: 999001, blocked: false });
  check('web se user unblock', a.json.ok && db.getUser(999001).blocked === 0);
  a = await api('/api/bonus', { points: 5 });
  check('web se sabko bonus', a.json.ok && db.getUser(999001).points === 18);

  // License create/revoke
  a = await api('/api/license/create', { days: 30, points: 100 });
  const licKey = a.json.key;
  check('web se license key bani', a.json.ok && /^SFB-/.test(licKey || ''));
  a = await api('/api/license/revoke', { key: licKey });
  check('web se license revoke', a.json.ok === true);

  // UPI/gate/refer settings
  await api('/api/settings', { key: 'upi_id', value: 'test@okbank' });
  await api('/api/settings', { key: 'upi_packs', value: '10:10,20:18' });
  await api('/api/settings', { key: 'gate_channels', value: '@testchannel' });
  await api('/api/settings', { key: 'referral_bonus', value: '7' });
  check('web se UPI/packs/gate/refer save',
    db.getSetting('upi_id') === 'test@okbank' && db.getSetting('referral_bonus') === '7'
    && db.getSetting('gate_channels') === '@testchannel');

  // Broadcast (mock telegram)
  a = await api('/api/broadcast', { text: 'Namaste sabko' });
  check('web se broadcast chala', a.json.ok && a.json.sent >= 1 && a.json.failed === 0);

  // Token change (verified) + restart callback
  a = await api('/api/token', { token: '999:BAD' });
  check('web se galat token reject, purana raha', a.status === 400 && db.getSetting('bot_token') === '111:GOODTOKEN');
  a = await api('/api/token', { token: '222:NEWTOKEN' });
  check('web se token change + bot restart callback',
    a.json.ok && a.json.username === 'newbot' && db.getSetting('bot_token') === '222:NEWTOKEN'
    && startedBots.includes('222:NEWTOKEN'));

  // Admin ID change
  a = await api('/api/admin-id', { admin_id: '888' });
  check('web se admin ID change (live)', a.json.ok && db.getSetting('admin_id') === '888' && userPanelAllows(888));
  a = await api('/api/admin-id', { admin_id: 'xyz' });
  check('galat admin ID reject', a.status === 400);

  // Password change
  a = await api('/api/password', { current: 'galat', new: 'naya123' });
  check('purana password galat to change reject', a.status === 401);
  a = await api('/api/password', { current: 'secret1', new: 'naya123' });
  check('web password change', a.json.ok && checkPassword('naya123') && !checkPassword('secret1'));

  a = await api('/api/restart', {});
  check('web se bot restart', a.json.ok && startedBots.includes('restart'));

  server.close();
  console.log(`\nDeploy test: ${pass} PASS, ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('TEST CRASH', e); process.exit(1); });
