'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// SFB_DATA_DIR sirf tests ke liye hai (temp DB); production me data/ hi chalega.
const DATA_DIR = process.env.SFB_DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'smart-form.db'));

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS users (
  telegram_id INTEGER PRIMARY KEY,
  username TEXT, first_name TEXT,
  points INTEGER NOT NULL DEFAULT 3,
  blocked INTEGER NOT NULL DEFAULT 0,
  runs INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS runs_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id INTEGER NOT NULL,
  site TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'fail',
  duration_sec INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id INTEGER NOT NULL,
  pack_points INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  utr TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT
);
CREATE TABLE IF NOT EXISTS licenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  days INTEGER NOT NULL DEFAULT 0,
  points INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  redeemed_by INTEGER,
  redeemed_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0
);
`);

// ---- Migration: purane users/points/settings bache rahein ----
const userCols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
const NEW_USER_COLS = {
  language: "TEXT NOT NULL DEFAULT 'hi'",
  referred_by: 'INTEGER',
  referral_bonus_paid: 'INTEGER NOT NULL DEFAULT 0',
  referral_earnings: 'INTEGER NOT NULL DEFAULT 0',
  total_earned: 'INTEGER NOT NULL DEFAULT 0',
  total_used: 'INTEGER NOT NULL DEFAULT 0',
  daily_streak: 'INTEGER NOT NULL DEFAULT 0',
  last_daily: 'TEXT',
  save_details: 'INTEGER NOT NULL DEFAULT 0',
  saved_email: 'TEXT',
  saved_username: 'TEXT',
  license_until: 'TEXT',
};
let addedWalletCols = false;
for (const [col, def] of Object.entries(NEW_USER_COLS)) {
  if (!userCols.has(col)) {
    db.exec(`ALTER TABLE users ADD COLUMN ${col} ${def}`);
    if (col === 'total_earned' || col === 'total_used') addedWalletCols = true;
  }
}
if (addedWalletCols) {
  // Purane users ka wallet andaz: earned = abhi ke points, used = purane runs
  db.exec('UPDATE users SET total_earned = points, total_used = runs');
}

function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, String(value ?? ''));
}
// Defaults (sirf pehli baar; admin ki set value kabhi overwrite nahi)
// User Panel: FRESH install par OFF (sirf admin chalaye, setup ke baad
// admin ON kare). Existing production DB (users/settings pehle se hain)
// par migration me ON, taaki live users band na hon.
const hadExistingData =
  db.prepare('SELECT COUNT(*) AS c FROM settings').get().c > 0 ||
  db.prepare('SELECT COUNT(*) AS c FROM users').get().c > 0;
const DEFAULT_SETTINGS = {
  referral_bonus: '5',
  upi_id: '',
  upi_packs: '50:50,100:90,250:200',
  gate_enabled: '0',
  gate_channels: '',
  daily_report: '1',
  user_panel: hadExistingData ? '1' : '0',
  // Browser Mode: FRESH install par 'api' (Chromium alag server se API
  // key + base URL se, is machine par install hi nahi — chhota device
  // bhi chalega). Existing production DB par 'local' (abhi wahi chal
  // raha hai, live bot na tute); haan, purana remote URL pehle se set
  // ho to 'api' rakho taaki admin ki setting kaam karti rahe.
  browser_mode: hadExistingData
    ? (db.prepare("SELECT value FROM settings WHERE key = 'chromium_url'").get()?.value ? 'api' : 'local')
    : 'api',
  chromium_auth: 'x-api-key',
  // Fresh deploy par Auto Name/DOB/Desktop ready ON (existing DB ki
  // admin setting kabhi overwrite nahi hoti)
  ...(hadExistingData ? {} : { auto_name: '1', auto_dob: '1', desktop_mode: '1' }),
};
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
  if (db.prepare('SELECT value FROM settings WHERE key = ?').get(k) === undefined) setSetting(k, v);
}

function log(level, message) {
  const clean = String(message).slice(0, 500);
  try { db.prepare('INSERT INTO logs(level,message) VALUES(?,?)').run(level, clean); } catch {}
  console.log(`[${level}] ${clean}`);
}
function recentLogs(limit = 20) {
  return db.prepare('SELECT level,message,created_at FROM logs ORDER BY id DESC LIMIT ?').all(limit).reverse();
}
function upsertUser(u) {
  db.prepare(`INSERT INTO users(telegram_id,username,first_name) VALUES(?,?,?)
    ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name`)
    .run(u.id, u.username || '', u.first_name || '');
  return db.prepare('SELECT * FROM users WHERE telegram_id = ?').get(u.id);
}
function getUser(id) { return db.prepare('SELECT * FROM users WHERE telegram_id = ?').get(id); }
function listUsers(limit = 30) { return db.prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT ?').all(limit); }
function listAllUsers() { return db.prepare('SELECT * FROM users WHERE blocked = 0').all(); }
function addPoints(id, n) {
  // Positive points = earned (wallet history ke liye); negative par earned nahi badhta
  db.prepare('UPDATE users SET points = MAX(0, points + ?), total_earned = total_earned + ? WHERE telegram_id = ?')
    .run(n, n > 0 ? n : 0, id);
  return getUser(id);
}
function bonusAll(n) {
  const r = db.prepare('UPDATE users SET points = points + ?, total_earned = total_earned + ? WHERE blocked = 0').run(n, n > 0 ? n : 0);
  return r.changes;
}
function setBlocked(id, blocked) {
  db.prepare('UPDATE users SET blocked = ? WHERE telegram_id = ?').run(blocked ? 1 : 0, id);
}
function countRun(id) {
  db.prepare('UPDATE users SET runs = runs + 1, points = MAX(0, points - 1), total_used = total_used + 1 WHERE telegram_id = ?').run(id);
}
function recordRun(id, site, status, durationSec, summary) {
  db.prepare('INSERT INTO runs_history(telegram_id,site,status,duration_sec,summary) VALUES(?,?,?,?,?)')
    .run(id, String(site || '').slice(0, 200), status, Math.max(0, Math.round(durationSec || 0)), String(summary || '').slice(0, 200));
}
function pastRuns(id, limit = 5) {
  return db.prepare('SELECT * FROM runs_history WHERE telegram_id = ? ORDER BY id DESC LIMIT ?').all(id, limit);
}

module.exports = {
  db, getSetting, setSetting, log, recentLogs, upsertUser, getUser, listUsers,
  listAllUsers, addPoints, bonusAll, setBlocked, countRun, recordRun, pastRuns,
};
