'use strict';
// Per-user Hindi (Roman Hinglish) / English. Default Hindi — purana behaviour.
const STRINGS = {
  welcome: {
    hi: '👋 Welcome bhai!\n🪙 Points: {points}\n\n🚀 Start dabao — bot khud page kholega, dekhega kya chahiye, phir tumse wahi maangega.',
    en: '👋 Welcome!\n🪙 Points: {points}\n\nTap 🚀 Start — the bot will open the page itself, see what it needs, and ask you only for that.',
  },
  blocked: { hi: '🚫 Tum blocked ho.', en: '🚫 You are blocked.' },
  maintenance: {
    hi: '🛠️ Bot abhi maintenance me hai, thodi der me try karo.\nTumhari ID: {id}',
    en: '🛠️ The bot is under maintenance, please try again later.\nYour ID: {id}',
  },
  licenseExpired: {
    hi: '⛔ License expire ho gaya hai. Admin se contact karo.',
    en: '⛔ License has expired. Please contact the admin.',
  },
  noPoints: {
    hi: '🪙 Points khatam. 🎁 Daily Bonus lo, 🤝 Refer karo, ya 🛒 Buy Points se lo.',
    en: '🪙 No points left. Claim 🎁 Daily Bonus, 🤝 Refer friends, or use 🛒 Buy Points.',
  },
  alreadyRunning: { hi: '⏳ Ek run pehle se chal raha hai.', en: '⏳ A run is already in progress.' },
  starting: { hi: '⏳ Shuru kar raha hoon...', en: '⏳ Starting...' },
  pointsLeft: { hi: '🪙 Points bache: {points}', en: '🪙 Points left: {points}' },
  cancelled: { hi: '❌ Cancel ho gaya.', en: '❌ Cancelled.' },
  cancelHint: { hi: '(Cancel: /cancel)', en: '(Cancel: /cancel)' },
  reminder: {
    hi: '⏰ Jawab ka wait kar raha hoon — upar wale sawal ka jawab bhej do, warna run band ho jayega.',
    en: '⏰ Waiting for your answer — please reply to the question above, or the run will stop.',
  },
  queuePosition: {
    hi: '⏳ Queue me ho, position {pos}. Aage badhte hi bata dunga...',
    en: '⏳ You are in the queue, position {pos}. I will update you as it moves...',
  },
  queueTurn: { hi: '▶️ Tumhari baari aa gayi, run shuru ho raha hai...', en: '▶️ Your turn has come, starting the run...' },
  retryFreshIp: {
    hi: '🔁 Page/IP par dikkat aayi, fresh IP se khud dobara try kar raha hoon (point sirf ek baar katega)...',
    en: '🔁 Hit a page/IP issue, retrying automatically with a fresh IP (you will be charged only once)...',
  },
  walletTitle: { hi: '💰 Wallet', en: '💰 Wallet' },
  balance: { hi: '🪙 Balance: {points}', en: '🪙 Balance: {points}' },
  totalUsed: { hi: '📤 Total used: {n}', en: '📤 Total used: {n}' },
  totalEarned: { hi: '📥 Total earned: {n}', en: '📥 Total earned: {n}' },
  referrals: { hi: '🤝 Referrals: {n}', en: '🤝 Referrals: {n}' },
  pastRuns: { hi: '📋 Past runs:', en: '📋 Past runs:' },
  noRuns: { hi: 'Abhi koi run nahi hua.', en: 'No runs yet.' },
  dailyClaimed: {
    hi: '🎁 Daily Bonus mil gaya: +{points} points (streak {streak} din). Kal phir aana!',
    en: '🎁 Daily Bonus claimed: +{points} points (streak {streak} days). Come back tomorrow!',
  },
  dailyAlready: {
    hi: '🎁 Aaj ka Daily Bonus pehle hi le liya hai. Kal subah phir milega (streak {streak} din).',
    en: '🎁 You already claimed today\'s Daily Bonus. Come back tomorrow (streak {streak} days).',
  },
  referTitle: { hi: '🤝 Refer & Earn', en: '🤝 Refer & Earn' },
  referText: {
    hi: 'Apna link doston ko bhejo. Naya user tumhare link se join kare to tumhe +{bonus} points milenge!\n\n🔗 Tumhara link:\n{link}\n\n👥 Tumhare referrals: {count}\n🪙 Refer se kamaye: {earnings}',
    en: 'Share your link with friends. When a new user joins with your link, you get +{bonus} points!\n\n🔗 Your link:\n{link}\n\n👥 Your referrals: {count}\n🪙 Earned from referrals: {earnings}',
  },
  leaderboard: { hi: '🏆 Leaderboard:', en: '🏆 Leaderboard:' },
  buyOff: {
    hi: '🛒 Buy Points abhi band hai. Admin ne abhi UPI set nahi kiya hai.',
    en: '🛒 Buy Points is currently off. The admin has not set up UPI yet.',
  },
  buyChoose: { hi: '🛒 Buy Points — pack chuno:', en: '🛒 Buy Points — choose a pack:' },
  buyPay: {
    hi: '💳 {points} points = ₹{amount}\n\nUPI par pay karo:\n`{upi}`\n\nPay karne ke baad UTR / Transaction ID yahan bhejo. Admin check karke approve karega, tab points milenge (auto nahi hota).',
    en: '💳 {points} points = ₹{amount}\n\nPay on UPI:\n`{upi}`\n\nAfter paying, send the UTR / Transaction ID here. The admin will verify and approve, then points will be added (not automatic).',
  },
  buyUtrReceived: {
    hi: '✅ UTR mil gaya. Admin ko bhej diya hai — approve hote hi points mil jayenge aur main bata dunga.',
    en: '✅ UTR received. Sent to the admin — points will be added once approved and I will let you know.',
  },
  buyApproved: {
    hi: '🎉 Payment approve ho gaya! +{points} points mil gaye. Balance: {balance}',
    en: '🎉 Payment approved! +{points} points added. Balance: {balance}',
  },
  buyRejected: {
    hi: '❌ Payment approve nahi hua. UTR galat ho sakta hai — admin se baat karo.',
    en: '❌ Payment was not approved. The UTR may be wrong — please talk to the admin.',
  },
  languageChoose: { hi: '🌐 Bhasha chuno / Choose language:', en: '🌐 Choose language / Bhasha chuno:' },
  languageSet: { hi: '✅ Bhasha Hindi set ho gayi.', en: '✅ Language set to English.' },
  savedUse: {
    hi: '💾 Tumhara saved {kind} hai: {value}\nWahi use karun ya naya bhejo ge?',
    en: '💾 Your saved {kind} is: {value}\nUse it, or send a new one?',
  },
  useSavedBtn: { hi: '✅ Saved wala use karo', en: '✅ Use saved' },
  newBtn: { hi: '✍️ Naya bhejna hai', en: '✍️ Send new' },
  gateJoin: {
    hi: '🔒 Pehle ye channel(s) join karo, phir bot chalega:',
    en: '🔒 Please join these channel(s) first, then the bot will work:',
  },
  gateJoinedBtn: { hi: '✅ I Joined', en: '✅ I Joined' },
  gateNotYet: {
    hi: '⚠️ Abhi join nahi dikha. Channel join karke phir "I Joined" dabao.',
    en: '⚠️ Join not detected yet. Join the channel, then tap "I Joined".',
  },
  gatePassed: { hi: '✅ Ho gaya! Ab bot use kar sakte ho.', en: '✅ Done! You can use the bot now.' },
  redeemAsk: { hi: '🔑 License key bhejo:', en: '🔑 Send your license key:' },
  redeemOk: {
    hi: '🎉 License lag gaya! +{points} points, validity {until} tak. Balance: {balance}',
    en: '🎉 License applied! +{points} points, valid until {until}. Balance: {balance}',
  },
  redeemBad: {
    hi: '❌ Ye key kaam nahi kar rahi (galat, use ho chuki, ya band ki gayi hai).',
    en: '❌ This key does not work (wrong, already used, or revoked).',
  },
  licenseUntil: { hi: '🔑 License valid: {until} tak', en: '🔑 License valid until: {until}' },
};

function t(lang, key, vars = {}) {
  const entry = STRINGS[key];
  if (!entry) return key;
  let text = entry[lang === 'en' ? 'en' : 'hi'] || entry.hi;
  for (const [k, v] of Object.entries(vars)) text = text.split(`{${k}}`).join(String(v));
  return text;
}

module.exports = { t, STRINGS };
