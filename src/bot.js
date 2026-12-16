'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Telegraf, Markup } = require('telegraf');
const db = require('./db');
const features = require('./features');
const { t } = require('./i18n');
const { runFlow } = require('./engine');
const { statusLine, browserMode, testChromiumConnection, closeBrowser } = require('./browser');
const { proxyApiConfig } = require('./proxy-api');

// DB pehle: website panel se admin ID change live apply ho (.env purana ho tab bhi)
const ADMIN_ID = () => Number(db.getSetting('admin_id') || process.env.ADMIN_TELEGRAM_ID || 0);
const userPanelOn = () => db.getSetting('user_panel', '0') === '1';
// User Panel OFF ho to sirf admin; ON ho to sab. (Test ke liye export bhi hai)
const userPanelAllows = (userId) => userPanelOn() || Number(userId) === ADMIN_ID();
const isAdmin = (ctx) => ctx.from && ctx.from.id === ADMIN_ID();
const mask = (v) => (v ? `${String(v).slice(0, 4)}••••${String(v).slice(-2)}` : '(set nahi)');
const langOf = (user) => (user && user.language === 'en' ? 'en' : 'hi');

function licenseExpired() {
  const exp = db.getSetting('license_expiry');
  if (!exp) return false;
  return new Date(exp) < new Date(new Date().toDateString());
}

// pending text/photo waiters per user: {resolve, kind}
const waiters = new Map();
const savedWaiters = new Map(); // userId -> resolve('use'|'new'|null)
const adminState = new Map(); // userId -> {action, data}
const userState = new Map(); // userId -> {action, data} (UTR / redeem key)
const broadcastPending = new Map(); // adminId -> text
const running = new Set();

function waitForInput(userId, kind) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { waiters.delete(userId); resolve(null); }, 5 * 60 * 1000);
    waiters.set(userId, { kind, resolve: (v) => { clearTimeout(timer); resolve(v); } });
  });
}

function mainMenu() {
  return Markup.keyboard([
    ['🚀 Start'],
    ['💰 Wallet', '🎁 Daily Bonus'],
    ['🤝 Refer & Earn', '🛒 Buy Points'],
    ['🌐 Language'],
  ]).resize();
}

function adminKeyboard() {
  const gate = features.gateConfig();
  return Markup.inlineKeyboard([
    [Markup.button.callback('🎯 Target URL', 'adm:target')],
    [Markup.button.callback('🧩 Captcha Keys', 'adm:captcha'), Markup.button.callback('🌐 Chromium', 'adm:chromium')],
    [Markup.button.callback('🔀 Proxy', 'adm:proxy'), Markup.button.callback('❤️ Solver/Proxy Health', 'adm:health')],
    [Markup.button.callback('👥 Users', 'adm:users'), Markup.button.callback('📢 Broadcast', 'adm:broadcast')],
    [Markup.button.callback('🧪 Test Run', 'adm:test'), Markup.button.callback('📜 Logs', 'adm:logs')],
    [Markup.button.callback('🎁 Bonus Points', 'adm:bonus'), Markup.button.callback('🔑 License', 'adm:license')],
    [Markup.button.callback('💳 UPI / Buy Points', 'adm:upi'),
     Markup.button.callback(`🚪 Channel Gate: ${gate.enabled ? 'ON ✅' : 'OFF'}`, 'adm:gate')],
    [Markup.button.callback('🤝 Refer Bonus', 'adm:referbonus'),
     Markup.button.callback(`📊 Daily Report 9AM: ${db.getSetting('daily_report', '1') === '1' ? 'ON ✅' : 'OFF'}`, 'adm:reporttoggle')],
    [Markup.button.callback(`🎂 Auto DOB (18+): ${db.getSetting('auto_dob') === '1' ? 'ON ✅' : 'OFF'}`, 'adm:autodob'),
     Markup.button.callback(`👤 Auto Name: ${db.getSetting('auto_name') === '1' ? 'ON ✅' : 'OFF'}`, 'adm:autoname')],
    [Markup.button.callback(`🖥 Desktop Mode: ${db.getSetting('desktop_mode', '1') !== '0' ? 'ON ✅' : 'OFF (Mobile)'}`, 'adm:desktop')],
    [Markup.button.callback(`👥 User Panel: ${userPanelOn() ? 'ON ✅ (sab users)' : 'OFF (sirf admin)'}`, 'adm:userpanel')],
    [Markup.button.callback('🌐 Web Panel', 'adm:webpanel'), Markup.button.callback('🔄 Restart Bot', 'adm:restart')],
  ]);
}

// English user ke liye engine ke aam progress messages ka anuvaad
function translateProgress(text, lang) {
  if (lang !== 'en') return text;
  return text
    .replace('🌐 Page khol raha hoon, dekh raha hoon kya maang raha hai...', '🌐 Opening the page, checking what it needs...')
    .replace('🧩 Arkose API se captcha solve kar raha hoon...', '🧩 Solving captcha via Arkose API...')
    .replace('🧩 Captcha background me Arkose API se solve kar raha hoon...', '🧩 Solving captcha in the background via Arkose API...')
    .replace('✅ Captcha Arkose API se solve ho gaya.', '✅ Captcha solved via Arkose API.')
    .replace('👤 Name auto-filled', '👤 Name auto-filled')
    .replace('🎂 DOB auto-filled (18+)', '🎂 DOB auto-filled (18+)');
}

function createBot(token) {
  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy;
  const options = proxyUrl
    ? { telegram: { agent: new (require('https-proxy-agent').HttpsProxyAgent)(proxyUrl) } }
    : undefined;
  const bot = new Telegraf(token, options);

  // User Panel OFF (fresh deploy default): non-admin ko maintenance,
  // admin hamesha chala sake. Chal raha run beech me band nahi hota.
  bot.use(async (ctx, next) => {
    if (!ctx.from || isAdmin(ctx) || userPanelOn()) return next();
    if (running.has(ctx.from.id) || waiters.has(ctx.from.id)) return next();
    const user = db.getUser(ctx.from.id);
    const text = t(langOf(user), 'maintenance', { id: ctx.from.id });
    if (ctx.callbackQuery) await ctx.answerCbQuery(text, { show_alert: true }).catch(() => {});
    else await ctx.reply(text).catch(() => {});
  });

  async function notifyReferrer(pay) {
    if (!pay || !pay.bonus) return;
    const referrer = db.getUser(pay.referrerId);
    await bot.telegram.sendMessage(pay.referrerId,
      `🎉 Referral bonus! Naya user tumhare link se join hua, +${pay.bonus} points mil gaye. Balance: ${referrer ? referrer.points : ''}`)
      .catch(() => {});
  }

  // Channel gate: OFF (default) ho to seedha pass. ON ho to har channel
  // me membership check; pass hone par referral bonus bhi pay hota hai.
  async function ensureGate(ctx, user) {
    const lang = langOf(user);
    if (isAdmin(ctx)) return true;
    const gate = features.gateConfig();
    if (!gate.enabled) {
      await notifyReferrer(features.payReferralBonus(ctx.from.id));
      return true;
    }
    const statuses = [];
    for (const ch of gate.channels) {
      try {
        const member = await ctx.telegram.getChatMember(ch, ctx.from.id);
        statuses.push(member.status);
      } catch { statuses.push('left'); }
    }
    if (features.gatePassed(statuses)) {
      await notifyReferrer(features.payReferralBonus(ctx.from.id));
      return true;
    }
    const rows = gate.channels
      .filter((c) => c.startsWith('@'))
      .map((c) => [Markup.button.url(`📢 Join ${c}`, `https://t.me/${c.slice(1)}`)]);
    rows.push([Markup.button.callback(t(lang, 'gateJoinedBtn'), 'usr:gatecheck')]);
    await ctx.reply(t(lang, 'gateJoin'), Markup.inlineKeyboard(rows));
    return false;
  }

  function welcomeText(ctx, user) {
    const lang = langOf(user);
    let text = t(lang, 'welcome', { points: isAdmin(ctx) ? 'Unlimited (Admin)' : user.points });
    if (user.license_until) text += `\n${t(lang, 'licenseUntil', { until: user.license_until })}`;
    return text;
  }

  bot.start(async (ctx) => {
    const wasNew = !db.getUser(ctx.from.id);
    const user = db.upsertUser(ctx.from);
    const payload = ctx.startPayload || '';
    const refMatch = payload.match(/^ref_(\d+)$/);
    if (refMatch) features.registerReferral(ctx.from.id, Number(refMatch[1]), wasNew);
    if (user.blocked) return ctx.reply(t(langOf(user), 'blocked'));
    if (!isAdmin(ctx) && licenseExpired()) return ctx.reply(t(langOf(user), 'licenseExpired'));
    if (!(await ensureGate(ctx, user))) return;
    await ctx.reply(welcomeText(ctx, db.getUser(ctx.from.id)), mainMenu());
  });

  // ---------- Wallet / Daily / Refer / Buy / Language ----------
  async function showWallet(ctx) {
    const user = db.upsertUser(ctx.from);
    const lang = langOf(user);
    const stats = features.referralStats(ctx.from.id);
    const runs = db.pastRuns(ctx.from.id, 5);
    const siteOf = (u) => { try { return new URL(u).hostname; } catch { return u || '-'; } };
    let text = `${t(lang, 'walletTitle')}\n` +
      `${t(lang, 'balance', { points: isAdmin(ctx) ? 'Unlimited (Admin)' : user.points })}\n` +
      `${t(lang, 'totalUsed', { n: user.total_used })}\n` +
      `${t(lang, 'totalEarned', { n: user.total_earned })}\n` +
      `${t(lang, 'referrals', { n: stats.count })} (🪙 ${stats.earnings})\n` +
      `🎁 Daily streak: ${user.daily_streak}`;
    if (user.license_until) text += `\n${t(lang, 'licenseUntil', { until: user.license_until })}`;
    text += `\n\n${t(lang, 'pastRuns')}\n` + (runs.length
      ? runs.map((r) => `${r.status === 'success' ? '✅' : '❌'} ${String(r.created_at).slice(0, 16)} | ${siteOf(r.site)} | ${r.duration_sec}s`).join('\n')
      : t(lang, 'noRuns'));
    if (user.saved_email || user.saved_username) {
      text += `\n\n💾 Saved: ${[user.saved_email, user.saved_username].filter(Boolean).join(' | ')}`;
    }
    await ctx.reply(text, Markup.inlineKeyboard([
      [Markup.button.callback('🛒 Buy Points', 'usr:buy'), Markup.button.callback('🤝 Refer & Earn', 'usr:refer')],
      [Markup.button.callback(`💾 Details yaad rakho: ${user.save_details ? 'ON ✅' : 'OFF'}`, 'usr:savetoggle'),
       Markup.button.callback('🗑 Saved delete', 'usr:savedelete')],
      [Markup.button.callback('🌐 Language', 'usr:language')],
    ]));
  }

  async function showDaily(ctx) {
    const user = db.upsertUser(ctx.from);
    if (!(await ensureGate(ctx, user))) return;
    const lang = langOf(user);
    const r = features.claimDaily(ctx.from.id);
    if (r.ok) return ctx.reply(t(lang, 'dailyClaimed', { points: r.points, streak: r.streak }) +
      `\n${t(lang, 'balance', { points: r.balance })}`, mainMenu());
    return ctx.reply(t(lang, 'dailyAlready', { streak: r.streak || 0 }), mainMenu());
  }

  async function showRefer(ctx) {
    const user = db.upsertUser(ctx.from);
    if (!(await ensureGate(ctx, user))) return;
    const lang = langOf(user);
    const stats = features.referralStats(ctx.from.id);
    const botUsername = ctx.botInfo?.username || 'Valtessa_bot';
    const link = `https://t.me/${botUsername}?start=ref_${ctx.from.id}`;
    let text = `${t(lang, 'referTitle')}\n` + t(lang, 'referText', {
      bonus: db.getSetting('referral_bonus', '5'), link,
      count: stats.count, earnings: stats.earnings,
    });
    const top = features.leaderboard(10);
    if (top.length) {
      text += `\n\n${t(lang, 'leaderboard')}\n` + top.map((u, i) =>
        `${i + 1}. ${u.first_name || ''} @${u.username || '-'} — ${u.refs} refer, 🪙${u.referral_earnings}`).join('\n');
    }
    await ctx.reply(text, mainMenu());
  }

  async function showBuy(ctx) {
    const user = db.upsertUser(ctx.from);
    if (!(await ensureGate(ctx, user))) return;
    const lang = langOf(user);
    const { upiId, packs } = features.upiConfig();
    if (!upiId || !packs.length) return ctx.reply(t(lang, 'buyOff'), mainMenu());
    const rows = packs.map((p) => [
      Markup.button.callback(`🪙 ${p.points} points — ₹${p.amount}`, `usr:pack:${p.points}:${p.amount}`),
    ]);
    await ctx.reply(t(lang, 'buyChoose'), Markup.inlineKeyboard(rows));
  }

  async function showLanguage(ctx) {
    const user = db.upsertUser(ctx.from);
    await ctx.reply(t(langOf(user), 'languageChoose'), Markup.inlineKeyboard([
      [Markup.button.callback('🇮🇳 Hindi', 'usr:lang:hi'), Markup.button.callback('🇬🇧 English', 'usr:lang:en')],
    ]));
  }

  bot.command('points', showWallet);
  bot.command('wallet', showWallet);
  bot.hears('🪙 Points', showWallet);
  bot.hears('💰 Wallet', showWallet);
  bot.command('daily', showDaily);
  bot.hears('🎁 Daily Bonus', showDaily);
  bot.command('refer', showRefer);
  bot.hears('🤝 Refer & Earn', showRefer);
  bot.command('buy', showBuy);
  bot.hears('🛒 Buy Points', showBuy);
  bot.command('language', showLanguage);
  bot.hears('🌐 Language', showLanguage);

  bot.command('redeem', async (ctx) => {
    const user = db.upsertUser(ctx.from);
    const lang = langOf(user);
    const key = (ctx.message.text.split(/\s+/)[1] || '').trim();
    if (!key) {
      userState.set(ctx.from.id, { action: 'redeem' });
      return ctx.reply(t(lang, 'redeemAsk'));
    }
    const r = features.redeemLicense(ctx.from.id, key);
    if (!r.ok) return ctx.reply(t(lang, 'redeemBad'), mainMenu());
    return ctx.reply(t(lang, 'redeemOk', { points: r.points, until: r.until, balance: r.balance }), mainMenu());
  });

  // User inline callbacks
  bot.action(/^usr:(.+)$/, async (ctx) => {
    const user = db.upsertUser(ctx.from);
    const lang = langOf(user);
    const action = ctx.match[1];
    await ctx.answerCbQuery().catch(() => {});
    if (action === 'gatecheck') {
      if (await ensureGate(ctx, user)) await ctx.reply(t(lang, 'gatePassed') + '\n' + welcomeText(ctx, db.getUser(ctx.from.id)), mainMenu());
      else await ctx.reply(t(lang, 'gateNotYet'));
      return;
    }
    if (action === 'wallet') return showWallet(ctx);
    if (action === 'refer') return showRefer(ctx);
    if (action === 'buy') return showBuy(ctx);
    if (action === 'language') return showLanguage(ctx);
    if (action.startsWith('lang:')) {
      const next = action.slice(5) === 'en' ? 'en' : 'hi';
      db.db.prepare('UPDATE users SET language = ? WHERE telegram_id = ?').run(next, ctx.from.id);
      return ctx.reply(t(next, 'languageSet'), mainMenu());
    }
    if (action === 'savetoggle') {
      const next = user.save_details ? 0 : 1;
      features.setSaveDetails(ctx.from.id, !!next);
      await ctx.reply(next
        ? '💾 ON ho gaya — agle run me email/username yaad rakhunga aur reuse ka button dunga. OTP/password kabhi save nahi hota.'
        : '💾 OFF ho gaya — naye details save nahi honge. Purane saved Wallet se delete kar sakte ho.');
      return showWallet(ctx);
    }
    if (action === 'savedelete') {
      features.deleteSavedDetails(ctx.from.id);
      await ctx.reply('🗑 Saved details delete ho gaye.');
      return showWallet(ctx);
    }
    if (action === 'saveduse' || action === 'savednew') {
      const resolve = savedWaiters.get(ctx.from.id);
      if (resolve) { savedWaiters.delete(ctx.from.id); resolve(action === 'saveduse' ? 'use' : 'new'); }
      return;
    }
    if (action.startsWith('pack:')) {
      const [, points, amount] = action.split(':').map(Number);
      const { upiId, packs } = features.upiConfig();
      const pack = packs.find((p) => p.points === points && p.amount === amount);
      if (!upiId || !pack) return ctx.reply(t(lang, 'buyOff'), mainMenu());
      userState.set(ctx.from.id, { action: 'utr', data: pack });
      return ctx.reply(t(lang, 'buyPay', { points: pack.points, amount: pack.amount, upi: upiId }),
        { parse_mode: 'Markdown' });
    }
  });

  // ---------- Run ----------
  async function startRun(ctx, testOnly = false) {
    const user = db.upsertUser(ctx.from);
    const lang = langOf(user);
    if (user.blocked) return ctx.reply(t(lang, 'blocked'));
    if (!testOnly && !(await ensureGate(ctx, user))) return;
    if (!isAdmin(ctx)) {
      if (licenseExpired()) return ctx.reply(t(lang, 'licenseExpired'));
      if (!testOnly && user.points < 1) return ctx.reply(t(lang, 'noPoints'), mainMenu());
    }
    if (running.has(ctx.from.id)) return ctx.reply(t(lang, 'alreadyRunning'));
    running.add(ctx.from.id);
    const startedAt = Date.now();
    let statusMsg = await ctx.reply(t(lang, 'starting'));
    // Progress NON-BLOCKING: queue + 700ms throttle (speed round)
    let pendingProgress = null;
    let progressTimer = null;
    let lastProgressAt = 0;
    let progressChain = Promise.resolve();
    const flushProgress = () => {
      progressTimer = null;
      const text = pendingProgress;
      pendingProgress = null;
      if (!text) return;
      lastProgressAt = Date.now();
      progressChain = progressChain.then(async () => {
        try { statusMsg = await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, text); }
        catch { try { statusMsg = await ctx.reply(text); } catch {} }
      });
    };
    const progress = (text, kind, pos) => {
      if (kind === 'queue') text = t(lang, 'queuePosition', { pos });
      else if (kind === 'queue-turn') text = t(lang, 'queueTurn');
      else text = translateProgress(text, lang);
      pendingProgress = text;
      if (!progressTimer) {
        const wait = Math.max(0, 700 - (Date.now() - lastProgressAt));
        progressTimer = setTimeout(flushProgress, wait);
      }
      return Promise.resolve();
    };
    const drainProgress = async () => {
      if (progressTimer) { clearTimeout(progressTimer); flushProgress(); }
      await Promise.race([progressChain, new Promise((r) => setTimeout(r, 2500))]);
    };
    const askOnce = async (prompt, field, opts = {}) => {
      const text = prompt + '\n' + t(lang, 'cancelHint');
      if (opts.image) {
        await ctx.replyWithPhoto({ source: opts.image }, { caption: text.slice(0, 1024) })
          .catch(async () => { await ctx.reply(text); });
      } else {
        await ctx.reply(text);
      }
      const reminder = setTimeout(() => {
        if (waiters.has(ctx.from.id)) ctx.reply(t(lang, 'reminder')).catch(() => {});
      }, 2 * 60 * 1000);
      try {
        return await waitForInput(ctx.from.id, field.kind);
      } finally {
        clearTimeout(reminder);
      }
    };
    const ask = async (prompt, field, opts = {}) => {
      // Saved email/username ho to reuse ka button do (sirf user ki marzi
      // se save hota hai; OTP/password kabhi save/reuse nahi hota)
      if (['email', 'username'].includes(field.kind)) {
        const saved = features.savedDetail(ctx.from.id, field.kind);
        if (saved) {
          await ctx.reply(t(lang, 'savedUse', { kind: field.kind, value: saved }),
            Markup.inlineKeyboard([[
              Markup.button.callback(t(lang, 'useSavedBtn'), 'usr:saveduse'),
              Markup.button.callback(t(lang, 'newBtn'), 'usr:savednew'),
            ]]));
          const choice = await new Promise((resolve) => {
            const timer = setTimeout(() => { savedWaiters.delete(ctx.from.id); resolve(null); }, 5 * 60 * 1000);
            savedWaiters.set(ctx.from.id, (v) => { clearTimeout(timer); resolve(v); });
          });
          if (choice === 'use') return saved;
          if (choice === null) return null; // timeout = cancel
        }
      }
      const value = await askOnce(prompt, field, opts);
      if (value && ['email', 'username'].includes(field.kind)) {
        features.saveDetail(ctx.from.id, field.kind, value); // consent toggle andar check hota hai
      }
      return value;
    };
    try {
      const result = await runFlow({
        ask, progress, testOnly,
        retryMessage: t(lang, 'retryFreshIp'),
      });
      await drainProgress();
      // Point sirf ek baar — auto-retry ho ya na ho, charge yahi ek jagah hai
      if (result.ok && !testOnly && !isAdmin(ctx)) db.countRun(ctx.from.id);
      db.recordRun(ctx.from.id, db.getSetting('target_url'),
        testOnly ? 'test' : (result.ok ? 'success' : 'fail'),
        (Date.now() - startedAt) / 1000, result.summary);
      await ctx.reply(result.summary);
      if (result.screenshot) {
        await ctx.replyWithPhoto({ source: result.screenshot }).catch(() => {});
      }
      const after = db.getUser(ctx.from.id);
      if (!testOnly && after) {
        await ctx.reply(t(lang, 'pointsLeft', { points: isAdmin(ctx) ? 'Unlimited' : after.points }), mainMenu());
      }
    } finally {
      running.delete(ctx.from.id);
      waiters.delete(ctx.from.id);
      savedWaiters.delete(ctx.from.id);
    }
  }

  bot.command('run', (ctx) => startRun(ctx));
  bot.hears('🚀 Start', (ctx) => startRun(ctx));
  bot.hears('▶️ Run', (ctx) => startRun(ctx));
  bot.command('cancel', async (ctx) => {
    const w = waiters.get(ctx.from.id);
    if (w) { waiters.delete(ctx.from.id); w.resolve(null); }
    const sw = savedWaiters.get(ctx.from.id);
    if (sw) { savedWaiters.delete(ctx.from.id); sw(null); }
    adminState.delete(ctx.from.id);
    userState.delete(ctx.from.id);
    broadcastPending.delete(ctx.from.id);
    const user = db.getUser(ctx.from.id);
    await ctx.reply(t(langOf(user), 'cancelled'), mainMenu());
  });

  // ---------- Admin panel ----------
  bot.command('admin', async (ctx) => {
    if (!isAdmin(ctx)) return; // others ignored
    await ctx.reply(`🛠️ Admin Panel\n${statusLine()}`, adminKeyboard());
  });

  bot.action(/^adm:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery();
    const action = ctx.match[1];
    await ctx.answerCbQuery().catch(() => {});
    const setState = (a, data) => adminState.set(ctx.from.id, { action: a, data });
    const backRow = [Markup.button.callback('⬅️ Back', 'adm:menu')];

    if (action === 'menu') return ctx.editMessageText(`🛠️ Admin Panel\n${statusLine()}`, adminKeyboard()).catch(() => ctx.reply(`🛠️ Admin Panel\n${statusLine()}`, adminKeyboard()));
    if (action === 'target') {
      setState('target');
      return ctx.reply(`🎯 Target URL abhi:\n${db.getSetting('target_url') || '(set nahi)'}\n\nNaya URL bhejo (cancel: /cancel):`);
    }
    if (action === 'captcha') {
      return ctx.reply(
        `🧩 Captcha Settings\nSolver Base: ${db.getSetting('captcha_base', 'https://api.solvegate.io')}\n` +
        `Main Key: ${mask(db.getSetting('captcha_key_main'))}\nBackup Key: ${mask(db.getSetting('captcha_key_backup'))}`,
        Markup.inlineKeyboard([
          [Markup.button.callback('Main Key Set', 'adm:capmain'), Markup.button.callback('Backup Key Set', 'adm:capbackup')],
          [Markup.button.callback('Solver Base URL Set', 'adm:capbase')],
          backRow,
        ]));
    }
    if (action === 'capmain') { setState('capmain'); return ctx.reply('🧩 Main captcha API key bhejo:'); }
    if (action === 'capbackup') { setState('capbackup'); return ctx.reply('🧩 Backup captcha API key bhejo:'); }
    if (action === 'capbase') { setState('capbase'); return ctx.reply('🧩 Solver base URL bhejo (jaise https://api.solvegate.io):'); }
    if (action === 'chromium') {
      const mode = browserMode();
      const auth = db.getSetting('chromium_auth', 'x-api-key');
      return ctx.reply(
        `🌐 Chromium\n${statusLine()}\nMode: ${mode === 'api' ? 'API (alag server se, is machine par install nahi)' : 'Local (isi machine ka Chromium)'}\n` +
        `Base URL: ${db.getSetting('chromium_url') || '(set nahi)'}\nAPI Key: ${mask(db.getSetting('chromium_key'))}\nKey bhejne ka tareeka: ${auth}`,
        Markup.inlineKeyboard([
          [Markup.button.callback(`Mode: ${mode === 'api' ? 'API ✅' : 'API'}`, 'adm:chrmodeapi'),
           Markup.button.callback(`Mode: ${mode === 'local' ? 'Local ✅' : 'Local'}`, 'adm:chrmodelocal')],
          [Markup.button.callback('Base URL Set', 'adm:chrurl'), Markup.button.callback('API Key Set', 'adm:chrkey')],
          [Markup.button.callback('Key Tareeka Badlo', 'adm:chrauth'), Markup.button.callback('❤️ Test Connection', 'adm:chrtest')],
          backRow,
        ]));
    }
    if (action === 'chrmodeapi' || action === 'chrmodelocal') {
      const mode = action === 'chrmodeapi' ? 'api' : 'local';
      db.setSetting('browser_mode', mode);
      await closeBrowser().catch(() => {});
      return ctx.reply(mode === 'api'
        ? '✅ Browser Mode: API. Ab Chromium alag server se chalega — Base URL + API key set karo, phir Test Connection dabao.'
        : '✅ Browser Mode: Local. Ab isi machine ka Chromium chalega (install hona chahiye).');
    }
    if (action === 'chrauth') {
      const order = ['x-api-key', 'bearer', 'query', 'none'];
      const cur = db.getSetting('chromium_auth', 'x-api-key');
      const next = order[(order.indexOf(cur) + 1) % order.length];
      db.setSetting('chromium_auth', next);
      await closeBrowser().catch(() => {});
      return ctx.reply(`🔑 API key bhejne ka tareeka ab: ${next}\n(x-api-key = X-API-Key header, bearer = Authorization Bearer, query = URL me ?api_key=, none = key nahi bhejni)`);
    }
    if (action === 'chrtest') {
      await ctx.reply('❤️ Chromium connection test kar raha hoon...');
      const r = await testChromiumConnection();
      return ctx.reply(r.ok
        ? `✅ Chromium jud gaya!\nMode: ${r.mode} (${r.kind})\nChrome version: ${r.version}\nPage test: ${r.pageOk ? 'OK' : 'fail'}\nTime: ${r.ms}ms`
        : `❌ Chromium connection fail:\n${r.error}`);
    }
    if (action === 'chrurl') { setState('chrurl'); return ctx.reply('🌐 Chromium base URL bhejo (jaise https://tumhara-chromium-server.com ya ws://host:port/...):'); }
    if (action === 'chrkey') { setState('chrkey'); return ctx.reply('🌐 Chromium API key bhejo:'); }
    if (action === 'proxy') {
      const line = db.getSetting('proxy_line');
      const api = proxyApiConfig();
      return ctx.reply(
        `🔀 Proxy Settings\n` +
        `Proxy API (Arkose Telangana/AP): ${api.enabled ? 'ON ✅' : 'OFF'}\n` +
        `API Base: ${api.base}\nAPI Key: ${mask(api.key)}\n` +
        `Proxy Line (host:port): ${line ? mask(line) : '(set nahi)'}\n\n` +
        `Order: Proxy Line set ho to wahi chalegi, warna Proxy API (ON ho to), warna direct. ` +
        `Proxy API down ho to run direct connection par fallback karega, fail nahi hoga.`,
        Markup.inlineKeyboard([
          [Markup.button.callback(`Proxy API: ${api.enabled ? 'ON ✅' : 'OFF'}`, 'adm:proxyapitoggle')],
          [Markup.button.callback('API Key Set', 'adm:proxyapikey'), Markup.button.callback('API Base Set', 'adm:proxyapibase')],
          [Markup.button.callback('API Key Hatao', 'adm:proxyapiremove')],
          [Markup.button.callback('Proxy Line Set', 'adm:proxyset'), Markup.button.callback('Proxy Line Hatao', 'adm:proxyremove')],
          backRow,
        ]));
    }
    if (action === 'proxyapitoggle') {
      const api = proxyApiConfig();
      const next = api.enabled ? '0' : '1';
      db.setSetting('proxy_api_enabled', next);
      db.log('info', `admin proxy_api_enabled = ${next === '1' ? 'ON' : 'OFF'}`);
      return ctx.reply(`🔀 Proxy API ab ${next === '1' ? 'ON ✅ — har run Telangana/AP IP se jayega (API down ho to direct fallback)' : 'OFF — direct connection chalega (proxy line set ho to wahi)'}`);
    }
    if (action === 'proxyapikey') { setState('proxyapikey'); return ctx.reply('🔀 Proxy API key bhejo:'); }
    if (action === 'proxyapibase') { setState('proxyapibase'); return ctx.reply('🔀 Proxy API base URL bhejo (jaise https://tumhara-solver-server.com):'); }
    if (action === 'proxyapiremove') { db.setSetting('proxy_api_key', ''); return ctx.reply('✅ Proxy API key hata di.'); }
    if (action === 'proxyset') { setState('proxyset'); return ctx.reply('🔀 Proxy line bhejo (host:port ya host:port:user:pass):'); }
    if (action === 'proxyremove') { db.setSetting('proxy_line', ''); return ctx.reply('✅ Proxy line hata di.'); }

    if (action === 'health') {
      await ctx.reply('❤️ Health check kar raha hoon...');
      const solver = await features.solverHealth();
      const api = proxyApiConfig();
      return ctx.reply(
        `❤️ Solver / Proxy Health\n\n` +
        `🧩 Solver: ${solver.ok ? 'ON ✅' : 'DOWN ❌'} (${solver.base}, HTTP ${solver.status || '-'}, ${solver.ms}ms)\n` +
        `Captcha Main Key: ${solver.keySet ? 'set hai ✅' : 'set nahi ❌'} | Backup: ${solver.backupSet ? 'set hai ✅' : 'set nahi'}\n` +
        `🔀 Proxy API: ${api.enabled ? 'ON ✅' : 'OFF'} (${api.base})\n` +
        `Proxy Line: ${db.getSetting('proxy_line') ? 'set hai' : 'set nahi'}\n` +
        statusLine(),
        Markup.inlineKeyboard([
          [Markup.button.callback('🔀 Proxy IP Test', 'adm:proxytest')],
          backRow,
        ]));
    }
    if (action === 'proxytest') {
      await ctx.reply('🔀 Proxy IP test kar raha hoon (30s tak lag sakta hai)...');
      const r = await features.proxyIpTest();
      if (r.ok) return ctx.reply(`✅ Proxy chal raha hai!\nExit IP: ${r.ip}\nTime: ${r.ms}ms`);
      return ctx.reply(`❌ Proxy test fail: ${r.note || r.error || `HTTP ${r.status || '-'}`}${r.ms ? ` (${r.ms}ms)` : ''}`);
    }

    if (action === 'users') {
      const users = db.listUsers(20);
      if (!users.length) return ctx.reply('👥 Abhi koi user nahi.');
      const lines = users.map((u) =>
        `${u.blocked ? '🚫' : '👤'} ${u.first_name || ''} @${u.username || '-'} (ID: ${u.telegram_id}) 🪙${u.points} runs:${u.runs}`);
      return ctx.reply('👥 Users:\n' + lines.join('\n') +
        '\n\nPoints/block ke liye bhejo:\npoints <id> <+/-number>\nblock <id> / unblock <id>');
    }
    if (action === 'logs') {
      const logs = db.recentLogs(20);
      return ctx.reply('📜 Recent Logs:\n' + (logs.map((l) => `[${l.created_at}] ${l.level}: ${l.message}`).join('\n') || 'khaali'));
    }
    if (action === 'test') return startRun(ctx, true);
    if (action === 'bonus') {
      setState('bonus');
      return ctx.reply('🎁 Bonus points bhejo:\nSirf number = sab users ko\nYa: <user_id> <points> = ek user ko');
    }
    if (action === 'referbonus') {
      setState('referbonus');
      return ctx.reply(`🤝 Refer bonus abhi: ${db.getSetting('referral_bonus', '5')} points\nNaya number bhejo:`);
    }
    if (action === 'reporttoggle') {
      const next = db.getSetting('daily_report', '1') === '1' ? '0' : '1';
      db.setSetting('daily_report', next);
      return ctx.editMessageText(
        `🛠️ Admin Panel\n📊 Daily Report (roz subah 9 baje IST) ab ${next === '1' ? 'ON ✅' : 'OFF'}`,
        adminKeyboard()).catch(() => ctx.reply(`📊 Daily Report ab ${next === '1' ? 'ON ✅' : 'OFF'}`));
    }
    if (action === 'broadcast') {
      setState('broadcast');
      return ctx.reply(`📢 Broadcast message bhejo (sab ${db.listAllUsers().length} users ko jayega). Pehle confirm karunga, cancel: /cancel`);
    }
    if (action === 'bcastconfirm') {
      const text = broadcastPending.get(ctx.from.id);
      broadcastPending.delete(ctx.from.id);
      if (!text) return ctx.reply('⚠️ Broadcast message nahi mila, dobara bhejo.');
      const users = db.listAllUsers();
      const status = await ctx.reply(`📢 Broadcast bhej raha hoon... 0/${users.length}`);
      const r = await features.broadcastTo(users,
        (u) => ctx.telegram.sendMessage(u.telegram_id, text),
        async (sent, failed, total) => {
          await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined,
            `📢 Broadcast: ${sent + failed}/${total} (✅ ${sent} / ❌ ${failed})`).catch(() => {});
        });
      db.log('info', `broadcast done: sent=${r.sent} failed=${r.failed}`);
      return ctx.reply(`📢 Broadcast ho gaya!\n✅ Bheja: ${r.sent}\n❌ Fail: ${r.failed}\nTotal: ${r.total}`);
    }
    if (action === 'bcastcancel') {
      broadcastPending.delete(ctx.from.id);
      return ctx.reply('❌ Broadcast cancel ho gaya.');
    }

    // ---- License: global expiry (purana) + license keys (naya) ----
    if (action === 'license') {
      return ctx.reply(
        `🔑 License\nGlobal expiry: ${db.getSetting('license_expiry') || '(set nahi, hamesha chalega)'}\n` +
        `License keys: user /redeem se lagata hai, points + validity milti hai.`,
        Markup.inlineKeyboard([
          [Markup.button.callback('➕ Nayi Key Banao', 'adm:liccreate'), Markup.button.callback('📋 Keys List', 'adm:liclist')],
          [Markup.button.callback('🚫 Key Revoke', 'adm:licrevoke'), Markup.button.callback('📅 Global Expiry', 'adm:licglobal')],
          backRow,
        ]));
    }
    if (action === 'licglobal') {
      setState('license');
      return ctx.reply(`🔑 License expiry: ${db.getSetting('license_expiry') || '(set nahi, hamesha chalega)'}\n\nNayi date bhejo (YYYY-MM-DD), ya "off" likho hatane ke liye:`);
    }
    if (action === 'liccreate') {
      setState('liccreate');
      return ctx.reply('🔑 Nayi license key ke liye bhejo: <din> <points>\nJaise: 30 100  (30 din validity, 100 points)');
    }
    if (action === 'liclist') {
      const keys = features.listLicenses(20);
      if (!keys.length) return ctx.reply('🔑 Abhi koi license key nahi bani.');
      return ctx.reply('🔑 License Keys:\n' + keys.map((k) =>
        `${k.revoked ? '🚫' : k.redeemed_by ? '✅' : '🟢'} ${k.key} | ${k.days} din | ${k.points} points` +
        (k.redeemed_by ? ` | user ${k.redeemed_by}` : '')).join('\n'));
    }
    if (action === 'licrevoke') {
      setState('licrevoke');
      return ctx.reply('🚫 Revoke karne wali key bhejo (sirf unused key band hogi):');
    }

    // ---- UPI / Buy Points ----
    if (action === 'upi') {
      const { upiId, packs } = features.upiConfig();
      const pending = features.pendingPayments();
      return ctx.reply(
        `💳 UPI / Buy Points\nUPI ID: ${upiId || '(set nahi — Buy Points users ke liye OFF hai)'}\n` +
        `Packs: ${packs.map((p) => `${p.points} points = ₹${p.amount}`).join(', ') || '(koi pack nahi)'}\n` +
        `Pending payments: ${pending.length}\n\n` +
        `User pay karke UTR bhejega, tum approve karoge tabhi points milenge (auto-verify nahi hota).`,
        Markup.inlineKeyboard([
          [Markup.button.callback('💳 UPI ID Set', 'adm:upiset'), Markup.button.callback('📦 Packs Set', 'adm:upipacks')],
          [Markup.button.callback(`⏳ Pending Payments (${pending.length})`, 'adm:upipending'),
           Markup.button.callback('🚫 UPI Hatao (OFF)', 'adm:upioff')],
          backRow,
        ]));
    }
    if (action === 'upiset') { setState('upiset'); return ctx.reply('💳 Apni UPI ID bhejo (jaise naam@okhdfcbank):'); }
    if (action === 'upipacks') {
      setState('upipacks');
      return ctx.reply(`📦 Packs bhejo is format me: points:rupees,points:rupees\nJaise: 50:50,100:90,250:200\nAbhi: ${db.getSetting('upi_packs')}`);
    }
    if (action === 'upioff') { db.setSetting('upi_id', ''); return ctx.reply('🚫 UPI hata diya — Buy Points ab users ke liye OFF hai.'); }
    if (action === 'upipending') {
      const pending = features.pendingPayments();
      if (!pending.length) return ctx.reply('⏳ Koi pending payment nahi hai.');
      for (const p of pending) {
        await ctx.reply(
          `💳 Payment #${p.id}\nUser: ${p.telegram_id}\nPack: ${p.pack_points} points = ₹${p.amount}\nUTR: ${p.utr}\nTime: ${p.created_at}`,
          Markup.inlineKeyboard([[
            Markup.button.callback('✅ Approve', `adm:payapprove:${p.id}`),
            Markup.button.callback('❌ Reject', `adm:payreject:${p.id}`),
          ]]));
      }
      return;
    }
    if (action.startsWith('payapprove:') || action.startsWith('payreject:')) {
      const approve = action.startsWith('payapprove:');
      const id = Number(action.split(':')[1]);
      const r = features.decidePayment(id, approve);
      if (!r.ok) return ctx.reply('⚠️ Ye payment pehle hi decide ho chuka hai.');
      const buyer = db.getUser(r.payment.telegram_id);
      const blang = langOf(buyer);
      await bot.telegram.sendMessage(r.payment.telegram_id, approve
        ? t(blang, 'buyApproved', { points: r.payment.pack_points, balance: r.balance })
        : t(blang, 'buyRejected')).catch(() => {});
      return ctx.reply(`${approve ? '✅' : '❌'} Payment #${id} ${approve ? 'approve' : 'reject'} ho gaya. User ko bata diya.`);
    }

    // ---- Channel gate ----
    if (action === 'gate') {
      const gate = features.gateConfig();
      return ctx.reply(
        `🚪 Channel Join Gate: ${gate.enabled ? 'ON ✅' : 'OFF (default)'}\n` +
        `Channels: ${gate.channels.join(', ') || '(koi set nahi)'}\n\n` +
        `⚠️ Note: Bot ko har channel me ADMIN hona chahiye, warna join check nahi hoga aur users atke rahenge.`,
        Markup.inlineKeyboard([
          [Markup.button.callback(`Gate: ${gate.enabled ? 'ON ✅' : 'OFF'}`, 'adm:gatetoggle'),
           Markup.button.callback('📢 Channels Set', 'adm:gateset')],
          backRow,
        ]));
    }
    if (action === 'gatetoggle') {
      const next = db.getSetting('gate_enabled') === '1' ? '0' : '1';
      db.setSetting('gate_enabled', next);
      const gate = features.gateConfig();
      return ctx.reply(next === '1'
        ? (gate.channels.length
          ? `🚪 Gate ON ✅ — users ko pehle ${gate.channels.join(', ')} join karna hoga. Bot ko channel me admin rakhna mat bhoolna!`
          : '⚠️ Gate ON kiya lekin channels set nahi hain — pehle Channels Set karo, tab tak gate kaam nahi karega.')
        : '🚪 Gate OFF — sab bina join kiye bot use kar sakte hain.');
    }
    if (action === 'gateset') {
      setState('gateset');
      return ctx.reply('📢 Channel usernames bhejo, comma se alag (jaise: @GoldDrop2026,@dusrachannel)\nBot ko in channels me admin hona chahiye.');
    }

    if (action === 'autodob' || action === 'autoname') {
      const key = action === 'autodob' ? 'auto_dob' : 'auto_name';
      const next = db.getSetting(key) === '1' ? '0' : '1';
      db.setSetting(key, next);
      db.log('info', `admin ${key} = ${next === '1' ? 'ON' : 'OFF'}`);
      const label = key === 'auto_dob'
        ? `🎂 Auto DOB (18+) ab ${next === '1' ? 'ON ✅ — DOB field aane par bot khud 18+ date bharega, user se nahi puchega' : 'OFF — bot user se DOB puchega'}`
        : `👤 Auto Name ab ${next === '1' ? 'ON ✅ — naam field aane par bot khud real lagne wala naam bharega, user se nahi puchega' : 'OFF — bot user se naam puchega'}`;
      return ctx.editMessageText(`🛠️ Admin Panel\n${label}`, adminKeyboard())
        .catch(() => ctx.reply(label + '\n\n🛠️ Admin Panel', adminKeyboard()));
    }
    if (action === 'desktop') {
      const next = db.getSetting('desktop_mode', '1') !== '0' ? '0' : '1';
      db.setSetting('desktop_mode', next);
      db.log('info', `admin desktop_mode = ${next === '1' ? 'ON' : 'OFF'}`);
      const label = `🖥 Desktop Mode ab ${next === '1' ? 'ON ✅ — sites desktop side me khulengi (Windows Chrome, 1600x900), proxy session ke saath' : 'OFF — sites mobile (Pixel) profile me khulengi'}`;
      return ctx.editMessageText(`🛠️ Admin Panel\n${label}`, adminKeyboard())
        .catch(() => ctx.reply(label + '\n\n🛠️ Admin Panel', adminKeyboard()));
    }
    if (action === 'userpanel') {
      const next = userPanelOn() ? '0' : '1';
      db.setSetting('user_panel', next);
      db.log('info', `admin user_panel = ${next === '1' ? 'ON' : 'OFF'}`);
      const label = `👥 User Panel ab ${next === '1' ? 'ON ✅ — sab users bot use kar sakte hain' : 'OFF — sirf admin chala sakta hai, baaki ko maintenance message milega'}`;
      return ctx.editMessageText(`🛠️ Admin Panel\n${label}`, adminKeyboard())
        .catch(() => ctx.reply(label + '\n\n🛠️ Admin Panel', adminKeyboard()));
    }
    if (action === 'webpanel') {
      const { webPanelInfo } = require('./web');
      return ctx.reply(webPanelInfo());
    }
    if (action === 'restart') {
      await ctx.reply('🔄 Bot restart ho raha hai...');
      db.log('info', 'admin restart');
      setTimeout(() => process.exit(0), 500);
      return;
    }
  });

  // ---------- Text / photo input routing ----------
  bot.on('photo', async (ctx) => {
    const w = waiters.get(ctx.from.id);
    if (!w || w.kind !== 'file') return;
    waiters.delete(ctx.from.id);
    try {
      const photo = ctx.message.photo[ctx.message.photo.length - 1];
      const link = await ctx.telegram.getFileLink(photo.file_id);
      const res = await fetch(link.href);
      const buf = Buffer.from(await res.arrayBuffer());
      const file = path.join(os.tmpdir(), `sfb-${ctx.from.id}-${Date.now()}.jpg`);
      fs.writeFileSync(file, buf);
      w.resolve(file);
    } catch { w.resolve(null); }
  });

  bot.on('document', async (ctx) => {
    const w = waiters.get(ctx.from.id);
    if (!w || w.kind !== 'file') return;
    waiters.delete(ctx.from.id);
    try {
      const doc = ctx.message.document;
      const link = await ctx.telegram.getFileLink(doc.file_id);
      const res = await fetch(link.href);
      const buf = Buffer.from(await res.arrayBuffer());
      const file = path.join(os.tmpdir(), `sfb-${ctx.from.id}-${Date.now()}-${doc.file_name || 'file'}`);
      fs.writeFileSync(file, buf);
      w.resolve(file);
    } catch { w.resolve(null); }
  });

  bot.on('text', async (ctx) => {
    const text = ctx.message.text.trim();
    // 1) smart-flow waiter
    const w = waiters.get(ctx.from.id);
    if (w) { waiters.delete(ctx.from.id); return w.resolve(text); }

    // 2) user state: UTR / redeem key
    const ust = userState.get(ctx.from.id);
    if (ust) {
      userState.delete(ctx.from.id);
      const user = db.upsertUser(ctx.from);
      const lang = langOf(user);
      if (ust.action === 'utr') {
        const pack = ust.data;
        const r = features.createPayment(ctx.from.id, pack, text);
        if (!r.ok) {
          return ctx.reply(r.reason === 'duplicate-utr'
            ? '⚠️ Ye UTR pehle hi use ho chuka hai.'
            : '⚠️ UTR sahi nahi laga (6-30 akshar/number). Buy Points se dobara try karo.', mainMenu());
        }
        await ctx.reply(t(lang, 'buyUtrReceived'), mainMenu());
        const adminId = ADMIN_ID();
        if (adminId) {
          await bot.telegram.sendMessage(adminId,
            `💳 Naya UPI payment #${r.id}\nUser: ${ctx.from.first_name || ''} @${ctx.from.username || '-'} (${ctx.from.id})\n` +
            `Pack: ${pack.points} points = ₹${pack.amount}\nUTR: ${text.trim().toUpperCase()}\n\n` +
            `Apne UPI app me check karke approve/reject karo:`,
            Markup.inlineKeyboard([[
              Markup.button.callback('✅ Approve', `adm:payapprove:${r.id}`),
              Markup.button.callback('❌ Reject', `adm:payreject:${r.id}`),
            ]])).catch(() => {});
        }
        return;
      }
      if (ust.action === 'redeem') {
        const r = features.redeemLicense(ctx.from.id, text);
        if (!r.ok) return ctx.reply(t(lang, 'redeemBad'), mainMenu());
        return ctx.reply(t(lang, 'redeemOk', { points: r.points, until: r.until, balance: r.balance }), mainMenu());
      }
    }

    // 3) admin input state
    if (isAdmin(ctx)) {
      const st = adminState.get(ctx.from.id);
      if (st) {
        adminState.delete(ctx.from.id);
        const done = async (msg) => { await ctx.reply(msg); await ctx.reply('🛠️ Admin Panel', adminKeyboard()); };
        switch (st.action) {
          case 'target':
            if (!/^https?:\/\//.test(text)) return ctx.reply('⚠️ Sahi URL bhejo (https:// se shuru).');
            db.setSetting('target_url', text); return done(`✅ Target URL set:\n${text}`);
          case 'capmain': db.setSetting('captcha_key_main', text); return done('✅ Main captcha key set.');
          case 'capbackup': db.setSetting('captcha_key_backup', text); return done('✅ Backup captcha key set.');
          case 'capbase': db.setSetting('captcha_base', text.replace(/\/$/, '')); return done('✅ Solver base URL set.');
          case 'chrurl': db.setSetting('chromium_url', text); db.setSetting('browser_mode', 'api'); await closeBrowser().catch(() => {}); return done('✅ Chromium base URL set, Browser Mode API ho gaya. Ab Test Connection dabao.');
          case 'chrkey': db.setSetting('chromium_key', text); await closeBrowser().catch(() => {}); return done('✅ Chromium API key set.');
          case 'proxyset': db.setSetting('proxy_line', text); return done('✅ Proxy line set.');
          case 'proxyapikey': db.setSetting('proxy_api_key', text); db.setSetting('proxy_api_enabled', '1'); return done('✅ Proxy API key set, Proxy API ON.');
          case 'proxyapibase':
            if (!/^https?:\/\//.test(text)) return ctx.reply('⚠️ Sahi URL bhejo (https:// se shuru).');
            db.setSetting('proxy_api_base', text.replace(/\/$/, '')); return done('✅ Proxy API base set.');
          case 'license':
            if (/^off$/i.test(text)) { db.setSetting('license_expiry', ''); return done('✅ License expiry hata diya.'); }
            if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return ctx.reply('⚠️ Date YYYY-MM-DD format me bhejo.');
            db.setSetting('license_expiry', text); return done(`✅ License expiry: ${text}`);
          case 'liccreate': {
            const parts = text.split(/\s+/).map(Number);
            if (parts.length !== 2 || parts.some((n) => isNaN(n) || n < 0)) {
              return ctx.reply('⚠️ Format: <din> <points> — jaise 30 100');
            }
            const key = features.createLicense(parts[0], parts[1]);
            return done(`🔑 Nayi license key ban gayi:\n\`${key}\`\n${parts[0]} din validity, ${parts[1]} points. User /redeem se lagayega.`);
          }
          case 'licrevoke':
            return done(features.revokeLicense(text)
              ? '🚫 Key revoke ho gayi, ab kaam nahi karegi.'
              : '⚠️ Key nahi mili ya pehle hi use ho chuki hai (used key revoke nahi hoti).');
          case 'referbonus': {
            const n = Number(text);
            if (isNaN(n) || n < 0 || n > 1000) return ctx.reply('⚠️ Sahi number bhejo (0-1000).');
            db.setSetting('referral_bonus', String(Math.round(n)));
            return done(`🤝 Refer bonus ab ${Math.round(n)} points hai.`);
          }
          case 'upiset':
            if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(text)) return ctx.reply('⚠️ Sahi UPI ID bhejo (jaise naam@okhdfcbank).');
            db.setSetting('upi_id', text);
            return done('💳 UPI ID set ho gayi — Buy Points ab users ke liye ON hai.');
          case 'upipacks': {
            const packs = features.parsePacks(text);
            if (!packs.length) return ctx.reply('⚠️ Format: points:rupees,points:rupees — jaise 50:50,100:90');
            db.setSetting('upi_packs', packs.map((p) => `${p.points}:${p.amount}`).join(','));
            return done(`📦 Packs set: ${packs.map((p) => `${p.points} points = ₹${p.amount}`).join(', ')}`);
          }
          case 'gateset': {
            const channels = text.split(',').map((c) => c.trim()).filter(Boolean)
              .map((c) => (c.startsWith('@') || c.startsWith('-') ? c : `@${c}`));
            if (!channels.length) return ctx.reply('⚠️ Channel username bhejo (jaise @GoldDrop2026).');
            db.setSetting('gate_channels', channels.join(','));
            return done(`📢 Channels set: ${channels.join(', ')}\n⚠️ Bot ko in channels me ADMIN rakhna, phir Admin Panel se Gate ON karna.`);
          }
          case 'broadcast': {
            broadcastPending.set(ctx.from.id, text);
            const count = db.listAllUsers().length;
            return ctx.reply(
              `📢 Broadcast preview (${count} users ko jayega):\n\n${text}\n\nPakka bhejun?`,
              Markup.inlineKeyboard([[
                Markup.button.callback('✅ Haan, bhejo', 'adm:bcastconfirm'),
                Markup.button.callback('❌ Cancel', 'adm:bcastcancel'),
              ]]));
          }
          case 'bonus': {
            const parts = text.split(/\s+/);
            if (parts.length === 1 && /^\d+$/.test(parts[0])) {
              const n = db.bonusAll(Number(parts[0]));
              return done(`🎁 Sab ${n} users ko +${parts[0]} points mil gaye.`);
            }
            if (parts.length === 2) {
              const u = db.addPoints(Number(parts[0]), Number(parts[1]));
              return done(u ? `🎁 User ${parts[0]} ke points ab: ${u.points}` : '⚠️ User nahi mila.');
            }
            return ctx.reply('⚠️ Format: sirf number, ya <user_id> <points>');
          }
        }
      }
      // admin quick commands: points/block/unblock
      let m = text.match(/^points\s+(\d+)\s+([+-]?\d+)$/i);
      if (m) {
        const u = db.addPoints(Number(m[1]), Number(m[2]));
        return ctx.reply(u ? `🪙 User ${m[1]} points: ${u.points}` : '⚠️ User nahi mila.');
      }
      m = text.match(/^(block|unblock)\s+(\d+)$/i);
      if (m) {
        db.setBlocked(Number(m[2]), m[1].toLowerCase() === 'block');
        return ctx.reply(`✅ User ${m[2]} ${m[1].toLowerCase()} ho gaya.`);
      }
    }
  });

  // ---------- Daily admin report: roz subah 9 baje IST ----------
  const reportTimer = setInterval(async () => {
    try {
      if (db.getSetting('daily_report', '1') !== '1') return;
      const { hour } = features.istTimeParts();
      const today = features.istDateStr();
      if (hour !== 9 || db.getSetting('last_daily_report') === today) return; // sirf subah 9 baje wala ghanta
      const adminId = ADMIN_ID();
      if (!adminId) return;
      db.setSetting('last_daily_report', today);
      await bot.telegram.sendMessage(adminId, features.dailyReportText());
      db.log('info', 'daily admin report bheja');
    } catch (e) { db.log('warn', `daily report fail: ${e.message}`); }
  }, 60 * 1000);
  if (reportTimer.unref) reportTimer.unref();

  bot.catch((err) => db.log('error', `bot error: ${err.message}`));
  // Token change par purana bot band karte waqt timer bhi band ho
  bot.__cleanup = () => clearInterval(reportTimer);
  return bot;
}

module.exports = { createBot, mainMenu, adminKeyboard, userPanelOn, userPanelAllows };
