'use strict';
// Feature logic (Refer, Daily, Wallet, UPI, License, Gate, Health, Broadcast,
// Daily report) — bot.js se alag taaki mock tests me seedha verify ho sake.
const crypto = require('crypto');
const db = require('./db');
const { proxyApiConfig } = require('./proxy-api');

// ---------- IST date ----------
function istDateStr(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now); // YYYY-MM-DD
}
function istTimeParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (type) => Number(parts.find((p) => p.type === type)?.value || 0);
  return { hour: get('hour') % 24, minute: get('minute') };
}
function prevDateStr(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// ---------- Refer & Earn ----------
// Naya user ref link se aaya ho to referred_by set karo (bonus gate ke baad).
// Return: referrerId ya null. Khud ko refer / purana user = null.
function registerReferral(newUserId, referrerId, wasNewUser) {
  const ref = Number(referrerId);
  if (!wasNewUser || !ref || ref === Number(newUserId)) return null;
  if (!db.getUser(ref)) return null;
  const me = db.getUser(newUserId);
  if (!me || me.referred_by) return null;
  db.db.prepare('UPDATE users SET referred_by = ? WHERE telegram_id = ?').run(ref, newUserId);
  return ref;
}
// Bonus ek hi baar; gate ON ho to bot gate pass hone par bulata hai.
function payReferralBonus(userId) {
  const me = db.getUser(userId);
  if (!me || !me.referred_by || me.referral_bonus_paid) return null;
  const bonus = Math.max(0, Number(db.getSetting('referral_bonus', '5')) || 0);
  db.db.prepare('UPDATE users SET referral_bonus_paid = 1 WHERE telegram_id = ?').run(userId);
  if (bonus > 0) {
    db.addPoints(me.referred_by, bonus);
    db.db.prepare('UPDATE users SET referral_earnings = referral_earnings + ? WHERE telegram_id = ?')
      .run(bonus, me.referred_by);
  }
  db.log('info', `referral bonus +${bonus} -> ${me.referred_by} (new user ${userId})`);
  return { referrerId: me.referred_by, bonus };
}
function referralStats(userId) {
  const row = db.db.prepare(
    'SELECT COUNT(*) AS c FROM users WHERE referred_by = ? AND referral_bonus_paid = 1').get(userId);
  const me = db.getUser(userId);
  return { count: row ? row.c : 0, earnings: me ? me.referral_earnings : 0 };
}
function leaderboard(limit = 10) {
  return db.db.prepare(`
    SELECT u.telegram_id, u.first_name, u.username, u.referral_earnings,
      (SELECT COUNT(*) FROM users r WHERE r.referred_by = u.telegram_id AND r.referral_bonus_paid = 1) AS refs
    FROM users u WHERE u.referral_earnings > 0
    ORDER BY u.referral_earnings DESC, refs DESC LIMIT ?`).all(limit);
}

// ---------- Daily Bonus ----------
function claimDaily(userId, now = new Date()) {
  const me = db.getUser(userId);
  if (!me) return { ok: false, reason: 'no-user' };
  const today = istDateStr(now);
  if (me.last_daily === today) return { ok: false, reason: 'already', streak: me.daily_streak };
  const streak = me.last_daily === prevDateStr(today) ? me.daily_streak + 1 : 1;
  const points = Math.min(streak, 5);
  db.db.prepare('UPDATE users SET daily_streak = ?, last_daily = ? WHERE telegram_id = ?')
    .run(streak, today, userId);
  const after = db.addPoints(userId, points);
  return { ok: true, points, streak, balance: after.points };
}

// ---------- Saved details (sirf email/username; OTP/password KABHI nahi) ----------
const SAVABLE_KINDS = ['email', 'username'];
function saveDetail(userId, kind, value) {
  if (!SAVABLE_KINDS.includes(kind)) return false;
  const me = db.getUser(userId);
  if (!me || !me.save_details) return false; // user ki marzi (toggle ON) bina save nahi
  const v = String(value || '').trim();
  if (kind === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return false;
  if (kind === 'username' && (v.length < 3 || v.length > 40 || /\s/.test(v))) return false;
  db.db.prepare(`UPDATE users SET saved_${kind} = ? WHERE telegram_id = ?`).run(v, userId);
  return true;
}
function savedDetail(userId, kind) {
  if (!SAVABLE_KINDS.includes(kind)) return null;
  const me = db.getUser(userId);
  if (!me || !me.save_details) return null;
  return me[`saved_${kind}`] || null;
}
function deleteSavedDetails(userId) {
  db.db.prepare('UPDATE users SET saved_email = NULL, saved_username = NULL WHERE telegram_id = ?').run(userId);
}
function setSaveDetails(userId, on) {
  db.db.prepare('UPDATE users SET save_details = ? WHERE telegram_id = ?').run(on ? 1 : 0, userId);
}

// ---------- UPI points selling (manual approve; auto-verify nahi) ----------
function parsePacks(str) {
  return String(str || '').split(',').map((p) => {
    const [points, amount] = p.split(':').map((x) => Number(String(x).trim()));
    return points > 0 && amount > 0 ? { points, amount } : null;
  }).filter(Boolean);
}
function upiConfig() {
  return {
    upiId: db.getSetting('upi_id').trim(),
    packs: parsePacks(db.getSetting('upi_packs', '50:50,100:90,250:200')),
  };
}
function createPayment(userId, pack, utr) {
  const cleanUtr = String(utr || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,30}$/.test(cleanUtr)) return { ok: false, reason: 'bad-utr' };
  try {
    const r = db.db.prepare(
      'INSERT INTO payments(telegram_id,pack_points,amount,utr) VALUES(?,?,?,?)')
      .run(userId, pack.points, pack.amount, cleanUtr);
    return { ok: true, id: Number(r.lastInsertRowid) };
  } catch {
    return { ok: false, reason: 'duplicate-utr' };
  }
}
function decidePayment(paymentId, approve) {
  const p = db.db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
  if (!p || p.status !== 'pending') return { ok: false, reason: 'not-pending', payment: p || null };
  const status = approve ? 'approved' : 'rejected';
  db.db.prepare("UPDATE payments SET status = ?, decided_at = datetime('now') WHERE id = ?")
    .run(status, paymentId);
  let balance = null;
  if (approve) balance = db.addPoints(p.telegram_id, p.pack_points).points;
  db.log('info', `payment ${paymentId} ${status} (user ${p.telegram_id}, ${p.pack_points} points)`);
  return { ok: true, payment: { ...p, status }, balance };
}
function pendingPayments() {
  return db.db.prepare("SELECT * FROM payments WHERE status = 'pending' ORDER BY id").all();
}

// ---------- License keys ----------
function createLicense(days, points) {
  const part = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  const key = `SFB-${part()}-${part()}-${part()}`;
  db.db.prepare('INSERT INTO licenses(key,days,points) VALUES(?,?,?)')
    .run(key, Math.max(0, Number(days) || 0), Math.max(0, Number(points) || 0));
  return key;
}
function redeemLicense(userId, rawKey, now = new Date()) {
  const key = String(rawKey || '').trim().toUpperCase();
  const lic = db.db.prepare('SELECT * FROM licenses WHERE key = ?').get(key);
  if (!lic || lic.revoked || lic.redeemed_by) return { ok: false };
  const me = db.getUser(userId);
  if (!me) return { ok: false };
  const base = me.license_until && new Date(me.license_until) > now ? new Date(me.license_until) : now;
  const until = new Date(base.getTime() + lic.days * 24 * 60 * 60 * 1000);
  const untilStr = until.toISOString().slice(0, 10);
  db.db.prepare("UPDATE licenses SET redeemed_by = ?, redeemed_at = datetime('now') WHERE id = ?")
    .run(userId, lic.id);
  db.db.prepare('UPDATE users SET license_until = ? WHERE telegram_id = ?').run(untilStr, userId);
  const after = lic.points > 0 ? db.addPoints(userId, lic.points) : db.getUser(userId);
  db.log('info', `license redeemed by ${userId} (+${lic.points} points, ${lic.days} days)`);
  return { ok: true, points: lic.points, days: lic.days, until: untilStr, balance: after.points };
}
function listLicenses(limit = 20) {
  return db.db.prepare('SELECT * FROM licenses ORDER BY id DESC LIMIT ?').all(limit);
}
function revokeLicense(key) {
  const r = db.db.prepare('UPDATE licenses SET revoked = 1 WHERE key = ? AND redeemed_by IS NULL')
    .run(String(key || '').trim().toUpperCase());
  return r.changes > 0;
}

// ---------- Channel gate ----------
function gateConfig() {
  const channels = db.getSetting('gate_channels').split(',')
    .map((c) => c.trim()).filter(Boolean)
    .map((c) => (c.startsWith('@') || c.startsWith('-') ? c : `@${c}`));
  return { enabled: db.getSetting('gate_enabled') === '1' && channels.length > 0, channels };
}
// statuses: getChatMember ke status strings; sab joined hon tabhi pass
function gatePassed(statuses) {
  return statuses.every((s) => ['member', 'administrator', 'creator'].includes(s));
}

// ---------- Solver / proxy health ----------
async function solverHealth(fetchFn = fetch) {
  const base = db.getSetting('captcha_base', 'https://api.solvegate.io').replace(/\/$/, '');
  const keySet = !!db.getSetting('captcha_key_main');
  const backupSet = !!db.getSetting('captcha_key_backup');
  const started = Date.now();
  try {
    const res = await fetchFn(`${base}/v1/types`, { signal: AbortSignal.timeout(8000) });
    return { base, keySet, backupSet, ok: res.ok, status: res.status, ms: Date.now() - started };
  } catch (e) {
    return { base, keySet, backupSet, ok: false, status: 0, ms: Date.now() - started, error: e.message };
  }
}
async function proxyIpTest(fetchFn = fetch) {
  const api = proxyApiConfig();
  const line = db.getSetting('proxy_line');
  if (line) return { ok: false, reason: 'proxy-line', note: 'Proxy line set hai, API test skip. Line wali proxy run me chalegi.' };
  if (!api.enabled) return { ok: false, reason: 'proxy-api-off', note: 'Proxy API OFF hai ya key set nahi.' };
  const started = Date.now();
  try {
    const res = await fetchFn(`${api.base}/v1/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': api.key },
      body: JSON.stringify({
        url: 'https://api.ipify.org?format=json', method: 'GET',
        session: `health-${Date.now()}`, timeout: 30,
      }),
      signal: AbortSignal.timeout(45000),
    });
    const data = await res.json().catch(() => ({}));
    let ip = data.proxy_ip || '';
    if (!ip && data.body) { try { ip = JSON.parse(data.body).ip || ''; } catch {} }
    return { ok: res.ok && !!ip, ip, status: res.status, ms: Date.now() - started, base: api.base };
  } catch (e) {
    return { ok: false, reason: 'error', error: e.message, ms: Date.now() - started, base: api.base };
  }
}

// ---------- Broadcast (mock-testable) ----------
async function broadcastTo(users, sendFn, onProgress = null) {
  let sent = 0; let failed = 0;
  for (let i = 0; i < users.length; i++) {
    try { await sendFn(users[i]); sent++; } catch { failed++; }
    if (onProgress && (i + 1) % 20 === 0) await onProgress(sent, failed, users.length);
  }
  if (onProgress) await onProgress(sent, failed, users.length);
  return { sent, failed, total: users.length };
}

// ---------- Daily admin report ----------
function dailyReportText(now = new Date()) {
  const totalUsers = db.db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  const runs = db.db.prepare(
    "SELECT status, COUNT(*) AS c FROM runs_history WHERE created_at >= ? GROUP BY status").all(since);
  const ok = runs.find((r) => r.status === 'success')?.c || 0;
  const fail = runs.find((r) => r.status !== 'success')?.c || 0;
  const pointsSum = db.db.prepare('SELECT COALESCE(SUM(points),0) AS s FROM users').get().s;
  const pending = pendingPayments().length;
  const newUsers = db.db.prepare('SELECT COUNT(*) AS c FROM users WHERE created_at >= ?').get(since).c;
  return `📊 Daily Report (${istDateStr(now)})\n` +
    `👥 Total users: ${totalUsers} (naye 24h me: ${newUsers})\n` +
    `▶️ Runs 24h: ${ok + fail} (✅ ${ok} / ❌ ${fail})\n` +
    `🪙 Users ke paas total points: ${pointsSum}\n` +
    `💳 Pending UPI payments: ${pending}`;
}

module.exports = {
  istDateStr, istTimeParts, prevDateStr,
  registerReferral, payReferralBonus, referralStats, leaderboard,
  claimDaily, saveDetail, savedDetail, deleteSavedDetails, setSaveDetails,
  parsePacks, upiConfig, createPayment, decidePayment, pendingPayments,
  createLicense, redeemLicense, listLicenses, revokeLicense,
  gateConfig, gatePassed, solverHealth, proxyIpTest, broadcastTo, dailyReportText,
};
