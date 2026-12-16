'use strict';
// Features mock test — temp DB, koi asli Telegram/TestGram/account nahi.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.SFB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sfb-features-'));
process.env.MAX_CONCURRENT_RUNS = '1';

const db = require('../src/db');
const features = require('../src/features');
const { t } = require('../src/i18n');

let pass = 0; let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
}

(async () => {
  // Users: referrer 1, naya 2, purana 3
  db.upsertUser({ id: 1, username: 'referrer', first_name: 'Ref' });
  db.upsertUser({ id: 3, username: 'old', first_name: 'Old' });
  check('naye user 3 free points', db.getUser(1).points === 3);

  // Referral
  const wasNew2 = !db.getUser(2);
  db.upsertUser({ id: 2, username: 'newbie', first_name: 'New' });
  check('referral register', features.registerReferral(2, 1, wasNew2) === 1);
  check('self-referral reject', features.registerReferral(2, 2, true) === null);
  check('purana user referral reject', features.registerReferral(3, 1, false) === null);
  const pay = features.payReferralBonus(2);
  check('refer bonus +5', pay && pay.bonus === 5 && db.getUser(1).points === 8, `points=${db.getUser(1).points}`);
  check('refer bonus dobara nahi', features.payReferralBonus(2) === null && db.getUser(1).points === 8);
  const stats = features.referralStats(1);
  check('refer stats count/earnings', stats.count === 1 && stats.earnings === 5);
  check('leaderboard me referrer', features.leaderboard(10)[0]?.telegram_id === 1);

  // Daily bonus: streak + dobara claim nahi (IST date)
  const day1 = new Date('2026-12-15T10:00:00+05:30');
  const d1 = features.claimDaily(2, day1);
  check('daily day1 +1', d1.ok && d1.points === 1 && d1.streak === 1);
  const d1again = features.claimDaily(2, day1);
  check('daily dobara claim nahi', !d1again.ok && d1again.reason === 'already');
  const d2 = features.claimDaily(2, new Date('2026-12-16T10:00:00+05:30'));
  check('daily day2 streak +2', d2.ok && d2.points === 2 && d2.streak === 2);
  const dGap = features.claimDaily(2, new Date('2026-12-20T10:00:00+05:30'));
  check('daily gap par streak reset', dGap.ok && dGap.streak === 1 && dGap.points === 1);

  // Wallet numbers
  db.countRun(2); // 1 point kata
  db.recordRun(2, 'https://example.com/form', 'success', 42, 'ok');
  const u2 = db.getUser(2);
  check('wallet used=1', u2.total_used === 1);
  check('wallet earned=daily total 4', u2.total_earned === 4, `earned=${u2.total_earned}`);
  check('wallet balance 3+4-1=6', u2.points === 6, `points=${u2.points}`);
  check('past runs list', db.pastRuns(2, 5).length === 1 && db.pastRuns(2, 5)[0].duration_sec === 42);

  // Language
  check('hindi default text', t('hi', 'welcome', { points: 5 }).includes('Welcome bhai'));
  check('english text', t('en', 'welcome', { points: 5 }).includes('Tap'));
  db.db.prepare("UPDATE users SET language='en' WHERE telegram_id=2").run();
  check('language switch save', db.getUser(2).language === 'en');

  // Saved details: consent bina save nahi, OTP/password kabhi nahi
  check('consent OFF par save nahi', features.saveDetail(2, 'email', 'a@b.com') === false);
  features.setSaveDetails(2, true);
  check('email save', features.saveDetail(2, 'email', 'a@b.com') === true);
  check('username save', features.saveDetail(2, 'username', 'aryan.sharma') === true);
  check('password save kabhi nahi', features.saveDetail(2, 'password', 'secret123') === false);
  check('otp save kabhi nahi', features.saveDetail(2, 'otp', '123456') === false);
  check('saved reuse value', features.savedDetail(2, 'email') === 'a@b.com');
  features.deleteSavedDetails(2);
  check('saved delete', features.savedDetail(2, 'email') === null);

  // UPI: default OFF, packs parse, approve flow, duplicate UTR
  check('UPI default OFF', features.upiConfig().upiId === '');
  check('packs parse', features.parsePacks('50:50,100:90,bad').length === 2);
  db.setSetting('upi_id', 'test@okbank');
  const beforeBuy = db.getUser(2).points;
  const p1 = features.createPayment(2, { points: 100, amount: 90 }, 'UTR123456789');
  check('payment pending banta hai', p1.ok && features.pendingPayments().length === 1);
  check('duplicate UTR reject', features.createPayment(2, { points: 100, amount: 90 }, 'UTR123456789').ok === false);
  check('approve se pehle points nahi', db.getUser(2).points === beforeBuy);
  const dec = features.decidePayment(p1.id, true);
  check('approve par +100 points', dec.ok && db.getUser(2).points === beforeBuy + 100);
  check('dobara approve nahi', features.decidePayment(p1.id, true).ok === false);
  const p2 = features.createPayment(2, { points: 50, amount: 50 }, 'UTR987654321');
  const rej = features.decidePayment(p2.id, false);
  check('reject par points nahi', rej.ok && db.getUser(2).points === beforeBuy + 100);
  db.setSetting('upi_id', '');

  // License: create/redeem/revoke/dobara redeem nahi
  const key1 = features.createLicense(30, 100);
  const beforeLic = db.getUser(3).points;
  const red = features.redeemLicense(3, key1, new Date('2026-12-15T10:00:00Z'));
  check('license redeem +100', red.ok && db.getUser(3).points === beforeLic + 100);
  check('license expiry date', red.until === '2027-01-14', red.until);
  check('license dobara redeem nahi', features.redeemLicense(2, key1).ok === false);
  const key2 = features.createLicense(7, 10);
  check('license revoke', features.revokeLicense(key2) === true);
  check('revoked key redeem nahi', features.redeemLicense(2, key2).ok === false);
  check('galat key redeem nahi', features.redeemLicense(2, 'SFB-XXXX-XXXX-XXXX').ok === false);
  check('license list', features.listLicenses(10).length === 2);

  // Gate: default OFF, status logic
  check('gate default OFF', features.gateConfig().enabled === false);
  db.setSetting('gate_channels', '@TestChannel');
  db.setSetting('gate_enabled', '1');
  check('gate ON config', features.gateConfig().enabled === true);
  check('gate member pass', features.gatePassed(['member']) === true);
  check('gate left fail', features.gatePassed(['left']) === false);
  check('gate admin/creator pass', features.gatePassed(['administrator', 'creator']) === true);
  db.setSetting('gate_enabled', '0');
  db.setSetting('gate_channels', '');

  // Broadcast mock
  const sentTo = [];
  const bc = await features.broadcastTo(
    [{ telegram_id: 1 }, { telegram_id: 2 }, { telegram_id: 3 }],
    async (u) => { if (u.telegram_id === 3) throw new Error('blocked'); sentTo.push(u.telegram_id); });
  check('broadcast sent/fail count', bc.sent === 2 && bc.failed === 1 && bc.total === 3);

  // Health mock
  db.setSetting('captcha_base', 'https://solver.example');
  db.setSetting('captcha_key_main', 'dummy-key-for-test');
  const health = await features.solverHealth(async () => ({ ok: true, status: 200 }));
  check('solver health ok + key set', health.ok && health.keySet === true && health.backupSet === false);
  const healthDown = await features.solverHealth(async () => { throw new Error('down'); });
  check('solver health down detect', healthDown.ok === false);
  const proxyOff = await features.proxyIpTest(async () => ({ ok: true, json: async () => ({}) }));
  check('proxy test OFF par saaf jawab', proxyOff.ok === false && proxyOff.reason === 'proxy-api-off');
  db.setSetting('proxy_api_key', 'dummy-proxy-key');
  db.setSetting('proxy_api_enabled', '1');
  db.setSetting('proxy_api_base', 'https://solver.example');
  const proxyOk = await features.proxyIpTest(async () => ({
    ok: true, status: 200, json: async () => ({ proxy_ip: '1.2.3.4', body: '{"ip":"1.2.3.4"}' }),
  }));
  check('proxy IP test mock', proxyOk.ok && proxyOk.ip === '1.2.3.4');
  db.setSetting('proxy_api_key', '');
  db.setSetting('captcha_key_main', '');

  // Daily report text
  const report = features.dailyReportText();
  check('daily report numbers', /Total users: 3/.test(report) && /Runs 24h: 1/.test(report), report);

  // Queue position + updates (MAX=1)
  const { acquireSlot, releaseSlot } = require('../src/browser');
  await acquireSlot(async () => {});
  const queueMsgs = [];
  const waiting = acquireSlot(async (text, kind, pos) => queueMsgs.push([kind, pos]));
  const waiting2 = acquireSlot(async (text, kind, pos) => queueMsgs.push([kind, pos]));
  await new Promise((r) => setTimeout(r, 100));
  check('queue position 1 aur 2', JSON.stringify(queueMsgs) === JSON.stringify([['queue', 1], ['queue', 2]]),
    JSON.stringify(queueMsgs));
  releaseSlot(); // pehla khatam -> dusra aage, teesra position 1 update
  await waiting;
  await new Promise((r) => setTimeout(r, 100));
  check('queue aage badhne par update', queueMsgs.some(([k, p]) => k === 'queue' && p === 1) &&
    queueMsgs.some(([k]) => k === 'queue-turn'), JSON.stringify(queueMsgs));
  releaseSlot();
  await waiting2;
  releaseSlot();

  // Auto-retry fresh attempt + double charge nahi (local mock site)
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    res.setHeader('Content-Type', 'text/html');
    if (hits === 1) {
      res.end('<html><body><h1>Access temporarily blocked</h1><p>Security check</p></body></html>');
    } else if (req.method === 'POST') {
      res.end('<html><body><h1>Account created successfully</h1></body></html>');
    } else {
      res.end(`<html><body><form method="POST" action="/">
        <label>Email <input type="email" name="email"></label>
        <button type="submit">Sign up</button></form></body></html>`);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  db.setSetting('target_url', `http://127.0.0.1:${port}/`);
  db.setSetting('browser_mode', 'local'); // ye test local mock browser use karta hai (fresh default API hai)
  db.setSetting('auto_name', '0');
  db.setSetting('auto_dob', '0');
  const { runFlow } = require('../src/engine');
  const progressMsgs = [];
  const pointsBefore = db.getUser(2).points;
  const result = await runFlow({
    ask: async () => 'test@example.com',
    progress: async (text) => { progressMsgs.push(text); },
    retryMessage: 'RETRY-FRESH-IP',
  });
  check('block par auto-retry hua', result.retried === true && progressMsgs.includes('RETRY-FRESH-IP'),
    JSON.stringify({ retried: result.retried, ok: result.ok, summary: result.summary }));
  check('retry ke baad success', result.ok === true, result.summary);
  // Bot charge logic: final result par countRun sirf ek baar
  if (result.ok) db.countRun(2);
  check('retry par double charge nahi (sirf 1 point)', db.getUser(2).points === pointsBefore - 1,
    `${pointsBefore} -> ${db.getUser(2).points}`);
  server.close();

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('TEST CRASH', e); process.exit(1); });
