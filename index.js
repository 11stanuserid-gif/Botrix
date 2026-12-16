'use strict';
const fs = require('fs');
const path = require('path');

// tiny .env loader (no dependency)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/i);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const db = require('./src/db');
const { createBot } = require('./src/bot');
const { warmBrowser, browserMode, chromiumConfig } = require('./src/browser');
const { startWeb } = require('./src/web');

// Token/admin DB me rakho taaki website panel se change live apply ho
// (.env sirf pehli baar seed karta hai; DB value hamesha jeet-ti hai).
if (process.env.BOT_TOKEN && !db.getSetting('bot_token')) {
  db.setSetting('bot_token', process.env.BOT_TOKEN);
}
if (process.env.ADMIN_TELEGRAM_ID && !db.getSetting('admin_id')) {
  db.setSetting('admin_id', process.env.ADMIN_TELEGRAM_ID);
}
// Chromium API mode seed (.env se pehle se set karna ho to)
if (process.env.CHROMIUM_MODE && !db.getSetting('browser_mode')) db.setSetting('browser_mode', process.env.CHROMIUM_MODE);
if (process.env.CHROMIUM_URL && !db.getSetting('chromium_url')) db.setSetting('chromium_url', process.env.CHROMIUM_URL);
if (process.env.CHROMIUM_API_KEY && !db.getSetting('chromium_key')) db.setSetting('chromium_key', process.env.CHROMIUM_API_KEY);

let currentBot = null;
let currentToken = '';

async function stopCurrentBot() {
  if (!currentBot) return;
  const old = currentBot;
  currentBot = null;
  currentToken = '';
  try { if (old.__cleanup) old.__cleanup(); } catch {}
  try { old.stop('restart'); } catch {}
  // Polling band hone ka thoda wait, warna naya bot 409 conflict de sakta hai
  await new Promise((r) => setTimeout(r, 1200));
}

async function startBot(token) {
  if (!token) return null;
  if (currentBot && currentToken === token) return currentBot;
  await stopCurrentBot();
  const bot = createBot(token);
  currentBot = bot;
  currentToken = token;
  // Telegraf launch() ka promise pehle getUpdates long-poll ke baad resolve
  // hota hai aur egress proxy par ye kabhi minutes atak jata hai (VM restart
  // ke baad dekha gaya), jabki polling peeche chal rahi hoti hai. Isliye
  // "live" getMe success par maano; getMe hi 60s me na ho to exit karke
  // systemd/Docker Restart se dobara try karo.
  const launchWatchdog = setTimeout(() => {
    console.error('Bot getMe 60s me nahi hua, restart ke liye exit kar raha hoon...');
    process.exit(1);
  }, 60000);
  bot.telegram.getMe()
    .then((me) => {
      clearTimeout(launchWatchdog);
      // API mode me URL na ho to pre-warm ki koshish hi mat karo —
      // bot chalega, admin ko saaf message milega, crash nahi hoga.
      if (browserMode() === 'local' || chromiumConfig().url) warmBrowser();
      else console.log('🌐 Chromium API mode hai lekin base URL set nahi — /admin → 🌐 Chromium me URL + API key dalo.');
      db.log('info', `Smart Form Bot live hai (@${me.username})`);
      console.log(`✅ Smart Form Bot live hai (@${me.username}). /admin se panel kholo.`);
      console.log(`👥 User Panel: ${db.getSetting('user_panel', '0') === '1' ? 'ON (sab users)' : 'OFF (sirf admin — admin panel se ON karo)'}`);
      console.log(`🌐 Browser Mode: ${browserMode() === 'api' ? 'API (Chromium alag server se)' : 'Local (isi machine ka Chromium)'}`);
    })
    .catch((e) => { console.error('Bot getMe fail:', e.message); process.exit(1); });
  bot.launch().catch((e) => {
    if (currentBot !== bot) return; // token change par purana polling band hona normal hai
    console.error('Bot polling fail:', e.message);
    process.exit(1);
  });
  return bot;
}

async function main() {
  // Website panel hamesha chalta hai: fresh deploy par setup link deta hai,
  // setup ke baad pura editable admin panel (token/admin change bhi).
  await startWeb({
    onSetupComplete: (token) => startBot(token),
    onTokenChange: (token) => startBot(token),
    onRestart: async () => {
      const t = db.getSetting('bot_token');
      await stopCurrentBot();
      await startBot(t);
    },
    getTelegram: () => (currentBot ? currentBot.telegram : null),
  });

  const token = db.getSetting('bot_token') || process.env.BOT_TOKEN;
  if (token) {
    await startBot(token);
  } else {
    console.log('⏳ Bot token set nahi hai — upar wala SETUP LINK browser me kholo,');
    console.log('   wahan token + admin ID + password dalte hi bot live ho jayega.');
  }
}

main().catch((e) => { console.error('Start fail:', e.message); process.exit(1); });

// SIGTERM par saaf exit: Chromium/bridge handles process ko rok dete the,
// systemd ko 90s timeout par SIGKILL karna padta tha (restart atakta tha).
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    try { if (currentBot) currentBot.stop(sig); } catch {}
    setTimeout(() => process.exit(0), 1500).unref();
    setTimeout(() => process.exit(0), 3000);
  });
}
