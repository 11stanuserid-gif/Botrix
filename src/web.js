'use strict';
// Website admin panel + one-time setup wizard (2026-12-16, deployable product).
// FormFill ki website sirf dekhne ke liye thi — yahan SAB changes hote hain:
// settings, users, license, broadcast, bot token, admin ID, web password.
// Plain Node http, koi extra dependency nahi. Password login zaroor hai.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const os = require('os');
const db = require('./db');
const features = require('./features');
const { statusLine, browserMode, testChromiumConnection, closeBrowser } = require('./browser');
const { proxyApiConfig } = require('./proxy-api');

const mask = (v) => (v ? `${String(v).slice(0, 4)}••••${String(v).slice(-2)}` : '');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Web password (scrypt hash, plain kabhi save nahi) ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function checkPassword(pw) {
  const stored = db.getSetting('web_password_hash');
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const calc = crypto.scryptSync(String(pw ?? ''), salt, 64);
  const orig = Buffer.from(hash, 'hex');
  return calc.length === orig.length && crypto.timingSafeEqual(calc, orig);
}
const hasWebPassword = () => !!db.getSetting('web_password_hash');
const hasBotToken = () => !!(db.getSetting('bot_token') || process.env.BOT_TOKEN);

// ---------- Sessions (memory me; restart par dobara login) ----------
const sessions = new Map(); // sid -> expiry ms
function newSession(res) {
  const sid = crypto.randomBytes(32).toString('hex');
  sessions.set(sid, Date.now() + 7 * 24 * 3600 * 1000);
  res.setHeader('Set-Cookie', `sfb_session=${sid}; HttpOnly; Path=/; Max-Age=${7 * 24 * 3600}; SameSite=Lax`);
}
function isLoggedIn(req) {
  const m = String(req.headers.cookie || '').match(/sfb_session=([a-f0-9]{64})/);
  if (!m) return false;
  const exp = sessions.get(m[1]);
  if (!exp || exp < Date.now()) { sessions.delete(m[1]); return false; }
  return true;
}

// ---------- Token verify (getMe; proxy env ho to usi se) ----------
function verifyTokenReal(token) {
  return new Promise((resolve) => {
    const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy;
    let agent;
    if (proxyUrl) {
      try { agent = new (require('https-proxy-agent').HttpsProxyAgent)(proxyUrl); } catch {}
    }
    const req = https.request(
      { hostname: 'api.telegram.org', path: `/bot${token}/getMe`, method: 'GET', agent, timeout: 20000 },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            resolve(j.ok && j.result ? j.result : null);
          } catch { resolve(null); }
        });
      });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

// ---------- Setup secret (one-time link) ----------
let setupSecret = null;
let passwordSecret = null;
function makeSecret() {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(32)).map((b) => chars[b % chars.length]).join('');
}
function machineIps() {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) ips.push(n.address);
    }
  }
  return ips;
}
function printLinks(port, pathSuffix, title) {
  console.log('');
  console.log(`🔗 ${title}`);
  console.log(`   Apne device par ho to:  http://localhost:${port}${pathSuffix}`);
  for (const ip of machineIps()) {
    console.log(`   VPS / dusri machine se: http://${ip}:${port}${pathSuffix}`);
  }
  console.log('');
}

// ---------- Pages ----------
const CSS = `body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:16px}
.card{background:#1e293b;border-radius:14px;padding:18px;margin:14px auto;max-width:760px}
h1{font-size:22px;text-align:center}h2{font-size:17px;margin:0 0 12px}
label{display:block;font-size:13px;color:#94a3b8;margin:10px 0 4px}
input,textarea,select{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#e2e8f0}
button{background:#2563eb;color:#fff;border:0;padding:10px 16px;border-radius:8px;cursor:pointer;margin:8px 6px 0 0;font-weight:600}
button.off{background:#475569}button.danger{background:#dc2626}button.green{background:#16a34a}
.err{background:#7f1d1d;padding:10px;border-radius:8px}.ok{background:#14532d;padding:10px;border-radius:8px}
.small{font-size:13px;color:#94a3b8}.row{display:flex;gap:8px;flex-wrap:wrap}.row>*{flex:1}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{padding:6px;border-bottom:1px solid #334155;text-align:left}
pre{white-space:pre-wrap;font-size:12px;background:#0f172a;padding:10px;border-radius:8px;max-height:260px;overflow:auto}`;
const page = (title, body) => `<!doctype html><html lang="hi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head>
<body>${body}</body></html>`;

function setupPage(secret, error) {
  return page('Smart Form Bot Setup', `<div class="card"><h1>🤖 Smart Form Bot Setup</h1>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<p>BotFather se mila <b>bot token</b>, apni <b>Telegram admin ID</b> aur website panel ka <b>password</b> dalo.
Bot turant live ho jayega. Ye setup link sirf ek baar chalega.</p>
<form method="POST" action="/setup/${esc(secret)}">
<label>Telegram Bot Token</label><input name="token" required autocomplete="off" placeholder="123456:ABC...">
<label>Admin Telegram ID (sirf number)</label><input name="admin_id" required inputmode="numeric" placeholder="123456789">
<label>Website Panel Password (kam se kam 6 character)</label><input name="password" type="password" required minlength="6">
<button type="submit">🚀 Bot Live Karo</button></form>
<p class="small">Shuru me bot sirf admin ke liye chalega. Admin panel se User Panel ON karne par sab users use kar payenge.</p></div>`);
}
function setupDonePage(username) {
  return page('Setup Ho Gaya', `<div class="card"><h1>✅ Bot Live Ho Gaya!</h1>
<p>Bot: <b>@${esc(username || 'yourbot')}</b></p>
<p>Telegram me bot ko <b>/admin</b> bhejo, ya isi website par password se login karke sab settings badlo.</p>
<p class="small">Setup link ab expire ho gaya hai. Bot abhi sirf admin ke liye ON hai — sabke liye kholne ke liye admin panel me <b>User Panel ON</b> karo.</p>
<p><a href="/" style="color:#60a5fa">Website Admin Panel kholo →</a></p></div>`);
}
function passwordSetupPage(secret, error) {
  return page('Web Password Set Karo', `<div class="card"><h1>🔐 Website Panel Password</h1>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<p>Bot pehle se chal raha hai. Website admin panel ke liye password set karo. Ye link sirf ek baar chalega.</p>
<form method="POST" action="/setup-password/${esc(secret)}">
<label>Naya Password (kam se kam 6 character)</label><input name="password" type="password" required minlength="6">
<button type="submit">Password Set Karo</button></form></div>`);
}
function loginPage(error) {
  return page('Admin Login', `<div class="card"><h1>🛠️ Smart Form Bot Admin</h1>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="POST" action="/login">
<label>Website Password</label><input name="password" type="password" required autofocus>
<button type="submit">Login</button></form></div>`);
}

// ---------- Panel (login ke baad; sab editable) ----------
function panelPage() {
  return page('Smart Form Bot Admin Panel', `
<div class="card"><h1>🛠️ Smart Form Bot — Website Admin Panel</h1>
<p class="small" id="status">Load ho raha hai...</p>
<div class="row"><button id="userPanelBtn" onclick="toggle('user_panel')">👥 User Panel</button>
<button onclick="load()">🔄 Refresh</button><button class="off" onclick="logout()">Logout</button></div></div>

<div class="card"><h2>🎯 Target & Mode</h2>
<label>Target URL (jo form bot kholega)</label><input id="target_url"><button onclick="save('target_url')">Save</button>
<div class="row"><button id="btn_auto_name" onclick="toggle('auto_name')">👤 Auto Name</button>
<button id="btn_auto_dob" onclick="toggle('auto_dob')">🎂 Auto DOB 18+</button>
<button id="btn_desktop_mode" onclick="toggle('desktop_mode')">🖥 Desktop Mode</button></div></div>

<div class="card"><h2>🧩 Captcha Solver</h2>
<label>Solver Base URL</label><input id="captcha_base"><button onclick="save('captcha_base')">Save</button>
<label>Main Key <span class="small" id="captcha_key_main_mask"></span></label><input id="captcha_key_main" placeholder="Nayi key dalo (khaali = purani rahegi)"><button onclick="saveSecret('captcha_key_main')">Key Save</button>
<label>Backup Key <span class="small" id="captcha_key_backup_mask"></span></label><input id="captcha_key_backup" placeholder="Nayi key dalo"><button onclick="saveSecret('captcha_key_backup')">Key Save</button>
<p><button onclick="health()">❤️ Solver/Proxy Health Check</button></p><pre id="healthOut"></pre></div>

<div class="card"><h2>🔀 Proxy</h2>
<button id="btn_proxy_api_enabled" onclick="toggle('proxy_api_enabled')">Proxy API</button>
<label>Proxy API Base</label><input id="proxy_api_base"><button onclick="save('proxy_api_base')">Save</button>
<label>Proxy API Key <span class="small" id="proxy_api_key_mask"></span></label><input id="proxy_api_key" placeholder="Nayi key dalo"><button onclick="saveSecret('proxy_api_key')">Key Save</button>
<label>Proxy Line (host:port ya host:port:user:pass, khaali karke Save = hatao)</label><input id="proxy_line"><button onclick="save('proxy_line')">Save</button>
<p><button onclick="proxyTest()">🔀 Proxy IP Test</button></p><pre id="proxyOut"></pre></div>

<div class="card"><h2>🌐 Chromium (API mode = alag server se, is machine par install nahi)</h2>
<div class="row"><button id="chrModeApi" onclick="chrMode('api')">Mode: API</button>
<button id="chrModeLocal" onclick="chrMode('local')">Mode: Local</button></div>
<label>Chromium Base URL (API server ka)</label><input id="chromium_url" placeholder="https://tumhara-chromium-server.com"><button onclick="save('chromium_url')">Save</button>
<label>Chromium API Key <span class="small" id="chromium_key_mask"></span></label><input id="chromium_key" placeholder="Nayi key dalo"><button onclick="saveSecret('chromium_key')">Key Save</button>
<label>Key bhejne ka tareeka</label><select id="chromium_auth" onchange="save('chromium_auth')">
<option value="x-api-key">X-API-Key header</option><option value="bearer">Authorization Bearer</option>
<option value="query">URL query (?api_key=)</option><option value="none">Key nahi bhejni</option></select>
<p><button onclick="chrTest()">❤️ Test Connection</button></p><pre id="chrOut"></pre></div>

<div class="card"><h2>👥 Users</h2><div id="users"></div>
<div class="row"><input id="bonusPoints" placeholder="Sabko bonus points"><button onclick="bonusAll()">🎁 Sabko Do</button></div></div>

<div class="card"><h2>💳 UPI / Buy Points</h2>
<label>UPI ID (khaali = Buy Points OFF)</label><input id="upi_id"><button onclick="save('upi_id')">Save</button>
<label>Packs (points:rupees, comma se)</label><input id="upi_packs"><button onclick="save('upi_packs')">Save</button>
<h2 style="margin-top:16px">⏳ Pending Payments</h2><div id="payments"></div></div>

<div class="card"><h2>🚪 Channel Gate & Refer</h2>
<button id="btn_gate_enabled" onclick="toggle('gate_enabled')">Channel Gate</button>
<label>Channels (@username, comma se — bot ko channel me admin rakho)</label><input id="gate_channels"><button onclick="save('gate_channels')">Save</button>
<label>Refer Bonus Points</label><input id="referral_bonus" inputmode="numeric"><button onclick="save('referral_bonus')">Save</button>
<button id="btn_daily_report" onclick="toggle('daily_report')">📊 Daily Report 9AM</button></div>

<div class="card"><h2>🔑 License</h2>
<label>Global Expiry (YYYY-MM-DD, khaali = hamesha chalega)</label><input id="license_expiry"><button onclick="save('license_expiry')">Save</button>
<div class="row"><input id="licDays" placeholder="Din (jaise 30)"><input id="licPoints" placeholder="Points (jaise 100)">
<button onclick="licCreate()">➕ Nayi Key Banao</button></div><div id="licenses"></div></div>

<div class="card"><h2>📢 Broadcast</h2>
<textarea id="bcastText" rows="3" placeholder="Sab users ko message..."></textarea>
<button onclick="broadcast()">📢 Sabko Bhejo</button><pre id="bcastOut"></pre></div>

<div class="card"><h2>🤖 Bot Token / Admin ID / Password</h2>
<label>Naya Bot Token (change karne par bot naye token se restart hoga)</label><input id="newToken" placeholder="123456:ABC...">
<button class="danger" onclick="changeToken()">Token Change Karo</button>
<label>Admin Telegram ID</label><input id="admin_id" inputmode="numeric"><button onclick="changeAdmin()">Admin ID Save</button>
<label>Website Password Change — purana password</label><input id="oldPw" type="password">
<label>Naya password</label><input id="newPw" type="password"><button onclick="changePassword()">Password Change</button>
<p><button class="off" onclick="restartBot()">🔄 Bot Restart</button></p></div>

<div class="card"><h2>📜 Logs</h2><pre id="logs"></pre></div>
<p class="small" style="text-align:center" id="msg"></p>
<script>
const $=id=>document.getElementById(id);
async function api(path,body){const r=await fetch(path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j;}
function msg(t){$('msg').textContent=t;}
const TOGGLES=['user_panel','auto_name','auto_dob','desktop_mode','proxy_api_enabled','gate_enabled','daily_report'];
let S={};
async function load(){try{const d=await api('/api/state');S=d.settings;
$('status').textContent=d.status+' | Users: '+d.users.length+' | Target: '+(S.target_url||'(set nahi)');
for(const k of ['target_url','captcha_base','proxy_api_base','proxy_line','chromium_url','chromium_auth','upi_id','upi_packs','gate_channels','referral_bonus','license_expiry','admin_id'])if($(k))$(k).value=S[k]||'';
$('chrModeApi').className=S.browser_mode==='api'?'green':'off';$('chrModeApi').textContent='Mode: API'+(S.browser_mode==='api'?' ✅':'');
$('chrModeLocal').className=S.browser_mode==='local'?'green':'off';$('chrModeLocal').textContent='Mode: Local'+(S.browser_mode==='local'?' ✅':'');
for(const k of ['captcha_key_main','captcha_key_backup','proxy_api_key','chromium_key'])$(k+'_mask').textContent=S[k+'_mask']?('(abhi: '+S[k+'_mask']+')'):'(set nahi)';
for(const k of TOGGLES){const b=k==='user_panel'?$('userPanelBtn'):$('btn_'+k);if(!b)continue;
const on=S[k]==='1';b.textContent=b.textContent.replace(/: (ON ✅|OFF)$/,'')+': '+(on?'ON ✅':'OFF');b.className=on?'green':'off';}
$('users').innerHTML=d.users.length?'<table><tr><th>User</th><th>Points</th><th>Runs</th><th>Action</th></tr>'+d.users.map(u=>
'<tr><td>'+(u.blocked?'🚫':'👤')+' '+esc(u.first_name)+' @'+esc(u.username||'-')+'<br><span class="small">'+u.telegram_id+'</span></td><td>'+u.points+'</td><td>'+u.runs+'</td>'+
'<td><button onclick="points('+u.telegram_id+')">Points</button><button class="'+(u.blocked?'green':'danger')+'" onclick="block('+u.telegram_id+','+(!u.blocked)+')">'+(u.blocked?'Unblock':'Block')+'</button></td></tr>').join('')+'</table>':'Koi user nahi.';
$('payments').innerHTML=d.payments.length?d.payments.map(p=>'<p>#'+p.id+' User '+p.telegram_id+' | '+p.pack_points+' points = ₹'+p.amount+' | UTR '+esc(p.utr)+
' <button class="green" onclick="payDecide('+p.id+',true)">Approve</button><button class="danger" onclick="payDecide('+p.id+',false)">Reject</button></p>').join(''):'Koi pending payment nahi.';
$('licenses').innerHTML=d.licenses.length?'<table><tr><th>Key</th><th>Din</th><th>Points</th><th>Halat</th><th></th></tr>'+d.licenses.map(k=>
'<tr><td>'+esc(k.key)+'</td><td>'+k.days+'</td><td>'+k.points+'</td><td>'+(k.revoked?'🚫 Revoked':k.redeemed_by?'✅ User '+k.redeemed_by:'🟢 Unused')+'</td>'+
'<td>'+(!k.revoked&&!k.redeemed_by?'<button class="danger" onclick="licRevoke(\\''+k.key+'\\')">Revoke</button>':'')+'</td></tr>').join('')+'</table>':'Koi key nahi.';
$('logs').textContent=d.logs.map(l=>'['+l.created_at+'] '+l.level+': '+l.message).join('\\n')||'khaali';
}catch(e){msg('❌ '+e.message);}}
function esc(s){return String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
async function save(k){try{await api('/api/settings',{key:k,value:$(k).value});msg('✅ '+k+' save ho gaya, live apply hai.');load();}catch(e){msg('❌ '+e.message);}}
async function saveSecret(k){if(!$(k).value.trim())return msg('⚠️ Pehle nayi key dalo.');await save(k);$(k).value='';}
async function toggle(k){try{const r=await api('/api/toggle',{key:k});msg('✅ '+k+' ab '+(r.value==='1'?'ON':'OFF'));load();}catch(e){msg('❌ '+e.message);}}
async function points(id){const n=prompt('User '+id+' ko kitne points dein? (minus ke liye -5)');if(n===null)return;
try{const r=await api('/api/users/points',{id,points:Number(n)});msg('✅ Points ab: '+r.points);load();}catch(e){msg('❌ '+e.message);}}
async function block(id,blocked){try{await api('/api/users/block',{id,blocked});msg('✅ Ho gaya');load();}catch(e){msg('❌ '+e.message);}}
async function bonusAll(){try{const r=await api('/api/bonus',{points:Number($('bonusPoints').value)});msg('🎁 '+r.users+' users ko points mil gaye');load();}catch(e){msg('❌ '+e.message);}}
async function payDecide(id,approve){try{await api('/api/payments/decide',{id,approve});msg('✅ Payment '+(approve?'approve':'reject')+' ho gaya');load();}catch(e){msg('❌ '+e.message);}}
async function licCreate(){try{const r=await api('/api/license/create',{days:Number($('licDays').value),points:Number($('licPoints').value)});
msg('🔑 Nayi key: '+r.key);load();}catch(e){msg('❌ '+e.message);}}
async function licRevoke(key){try{await api('/api/license/revoke',{key});msg('🚫 Key revoke ho gayi');load();}catch(e){msg('❌ '+e.message);}}
async function broadcast(){if(!confirm('Sab users ko ye message bhejun?'))return;
try{const r=await api('/api/broadcast',{text:$('bcastText').value});$('bcastOut').textContent='✅ Bheja: '+r.sent+' | ❌ Fail: '+r.failed+' | Total: '+r.total;}catch(e){msg('❌ '+e.message);}}
async function chrMode(m){try{await api('/api/settings',{key:'browser_mode',value:m});msg('✅ Browser Mode: '+m);load();}catch(e){msg('❌ '+e.message);}}
async function chrTest(){$('chrOut').textContent='Test ho raha hai...';
try{const r=await api('/api/chromium-test',{});$('chrOut').textContent=r.ok?('✅ Chromium jud gaya! Mode: '+r.mode+' ('+r.kind+'), Chrome '+r.version+', page '+(r.pageOk?'OK':'fail')+', '+r.ms+'ms'):('❌ Fail: '+r.error);}catch(e){$('chrOut').textContent='❌ '+e.message;}}
async function health(){$('healthOut').textContent='Check ho raha hai...';
try{const r=await api('/api/health');$('healthOut').textContent=JSON.stringify(r,null,2);}catch(e){$('healthOut').textContent='❌ '+e.message;}}
async function proxyTest(){$('proxyOut').textContent='Test ho raha hai (30s tak)...';
try{const r=await api('/api/proxy-test',{});$('proxyOut').textContent=r.ok?('✅ Proxy chal raha hai! Exit IP: '+r.ip+' ('+r.ms+'ms)'):('❌ Fail: '+(r.note||r.error||r.status));}catch(e){$('proxyOut').textContent='❌ '+e.message;}}
async function changeToken(){if(!confirm('Token change karne par bot naye token se restart hoga. Pakka?'))return;
try{const r=await api('/api/token',{token:$('newToken').value});msg('✅ Bot ab @'+r.username+' par live hai');$('newToken').value='';load();}catch(e){msg('❌ '+e.message);}}
async function changeAdmin(){try{await api('/api/admin-id',{admin_id:$('admin_id').value});msg('✅ Admin ID save ho gaya, live apply hai');}catch(e){msg('❌ '+e.message);}}
async function changePassword(){try{await api('/api/password',{current:$('oldPw').value,new:$('newPw').value});
msg('✅ Password change ho gaya');$('oldPw').value='';$('newPw').value='';}catch(e){msg('❌ '+e.message);}}
async function restartBot(){try{await api('/api/restart',{});msg('🔄 Bot restart ho gaya');}catch(e){msg('❌ '+e.message);}}
async function logout(){await api('/api/logout',{});location.reload();}
load();
</script>`);
}

// ---------- API helpers ----------
const SETTING_KEYS = new Set([
  'target_url', 'captcha_base', 'captcha_key_main', 'captcha_key_backup',
  'proxy_api_base', 'proxy_api_key', 'proxy_line', 'chromium_url', 'chromium_key', 'browser_mode', 'chromium_auth',
  'upi_id', 'upi_packs', 'gate_channels', 'referral_bonus', 'license_expiry',
]);
const TOGGLE_KEYS = new Set([
  'user_panel', 'auto_name', 'auto_dob', 'desktop_mode',
  'proxy_api_enabled', 'gate_enabled', 'daily_report',
]);
function toggleValue(key) {
  // Desktop/proxy-api/daily-report ka purana default ON hai, baaki OFF.
  const def = ['desktop_mode', 'daily_report'].includes(key) ? '1' : '0';
  if (key === 'proxy_api_enabled') return proxyApiConfig().enabled ? '1' : '0';
  return db.getSetting(key, def) === '1' ? '1' : '0';
}
function statePayload() {
  const s = {};
  for (const k of SETTING_KEYS) {
    if (k.includes('key') || k === 'proxy_line') s[`${k}_mask`] = mask(db.getSetting(k));
    else s[k] = db.getSetting(k);
  }
  s.proxy_line = db.getSetting('proxy_line'); // admin ko edit karna hai, login ke peeche hai
  s.admin_id = db.getSetting('admin_id') || process.env.ADMIN_TELEGRAM_ID || '';
  s.captcha_base = db.getSetting('captcha_base', 'https://api.solvegate.io');
  s.browser_mode = browserMode();
  s.chromium_auth = db.getSetting('chromium_auth', 'x-api-key');
  for (const k of TOGGLE_KEYS) s[k] = toggleValue(k);
  return {
    settings: s,
    status: statusLine(),
    users: db.listUsers(50),
    payments: features.pendingPayments(),
    licenses: features.listLicenses(30),
    logs: db.recentLogs(30),
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 200000) req.destroy(); });
    req.on('end', () => resolve(body));
    req.on('error', () => resolve(''));
  });
}
async function readJson(req) {
  try { return JSON.parse(await readBody(req) || '{}'); } catch { return {}; }
}
async function readForm(req) {
  const body = await readBody(req);
  return Object.fromEntries(new URLSearchParams(body));
}
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function sendHtml(res, code, html) {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

// ---------- Server ----------
function startWeb(opts = {}) {
  const port = opts.port !== undefined ? opts.port : Number(process.env.WEB_PORT || 3102);
  const verifyToken = opts.verifyToken || verifyTokenReal;
  const onSetupComplete = opts.onSetupComplete || (() => {});
  const onTokenChange = opts.onTokenChange || (() => {});
  const onRestart = opts.onRestart || (() => {});
  const getTelegram = opts.getTelegram || (() => null);

  if (!hasBotToken() && !setupSecret) setupSecret = makeSecret();
  if (hasBotToken() && !hasWebPassword() && !passwordSecret) passwordSecret = makeSecret();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathName = url.pathname;

      // ----- One-time setup (fresh deploy, token nahi hai) -----
      const setupMatch = pathName.match(/^\/setup\/([A-Za-z0-9]+)$/);
      if (setupMatch) {
        if (!setupSecret || setupMatch[1] !== setupSecret || hasBotToken()) {
          return sendHtml(res, 404, page('Not Found', '<div class="card"><h1>404</h1><p>Ye setup link expire ho gaya hai ya galat hai.</p></div>'));
        }
        if (req.method === 'GET') return sendHtml(res, 200, setupPage(setupSecret, ''));
        if (req.method === 'POST') {
          const form = await readForm(req);
          const token = String(form.token || '').trim();
          const adminId = String(form.admin_id || '').trim();
          const password = String(form.password || '');
          if (!/^\d+$/.test(adminId)) return sendHtml(res, 200, setupPage(setupSecret, 'Admin ID sirf number hona chahiye (tumhari Telegram user ID).'));
          if (password.length < 6) return sendHtml(res, 200, setupPage(setupSecret, 'Website password kam se kam 6 character ka rakho.'));
          const me = token ? await verifyToken(token) : null;
          if (!me) return sendHtml(res, 200, setupPage(setupSecret, 'Bot token verify nahi hua — @BotFather se sahi token copy karke dobara dalo.'));
          db.setSetting('bot_token', token);
          db.setSetting('admin_id', adminId);
          db.setSetting('web_password_hash', hashPassword(password));
          if (!db.getSetting('user_panel')) db.setSetting('user_panel', '0'); // fresh: sirf admin
          setupSecret = null; // link expire
          db.log('info', `setup complete: @${me.username || ''}, admin set, user panel OFF`);
          try { await onSetupComplete(token); } catch (e) { db.log('error', `setup bot start fail: ${e.message}`); }
          return sendHtml(res, 200, setupDonePage(me.username));
        }
      }

      // ----- One-time web password set (bot chal raha hai, password nahi) -----
      const pwMatch = pathName.match(/^\/setup-password\/([A-Za-z0-9]+)$/);
      if (pwMatch) {
        if (!passwordSecret || pwMatch[1] !== passwordSecret || hasWebPassword()) {
          return sendHtml(res, 404, page('Not Found', '<div class="card"><h1>404</h1><p>Ye link expire ho gaya hai ya galat hai.</p></div>'));
        }
        if (req.method === 'GET') return sendHtml(res, 200, passwordSetupPage(passwordSecret, ''));
        if (req.method === 'POST') {
          const form = await readForm(req);
          const password = String(form.password || '');
          if (password.length < 6) return sendHtml(res, 200, passwordSetupPage(passwordSecret, 'Password kam se kam 6 character ka rakho.'));
          db.setSetting('web_password_hash', hashPassword(password));
          passwordSecret = null;
          db.log('info', 'web panel password set ho gaya');
          return sendHtml(res, 200, page('Ho Gaya', '<div class="card"><h1>✅ Password Set Ho Gaya</h1><p><a href="/" style="color:#60a5fa">Admin Panel kholo →</a></p></div>'));
        }
      }

      // ----- Login / panel -----
      if (pathName === '/' && req.method === 'GET') {
        if (!hasBotToken()) return sendHtml(res, 200, page('Setup Baaki Hai', '<div class="card"><h1>🤖 Smart Form Bot</h1><p>Setup baaki hai — server ke logs me jo one-time setup link aaya hai, use browser me kholo.</p></div>'));
        if (!hasWebPassword()) return sendHtml(res, 200, page('Password Set Karo', '<div class="card"><h1>🔐 Website Password Baaki Hai</h1><p>Server logs me one-time password link aaya hai, ya Telegram me bot ko <b>/admin</b> bhej kar <b>Web Panel</b> button dabao — wahan link milega.</p></div>'));
        return sendHtml(res, 200, isLoggedIn(req) ? panelPage() : loginPage(''));
      }
      if (pathName === '/login' && req.method === 'POST') {
        const form = await readForm(req);
        if (!hasWebPassword() || !checkPassword(form.password)) {
          return sendHtml(res, 401, loginPage('Galat password. Dobara try karo.'));
        }
        newSession(res);
        res.writeHead(302, { Location: '/' });
        return res.end();
      }

      // ----- API (login zaroor) -----
      if (pathName.startsWith('/api/')) {
        if (!isLoggedIn(req)) return sendJson(res, 401, { error: 'Login zaroor hai' });
        if (pathName === '/api/state' && req.method === 'GET') return sendJson(res, 200, statePayload());
        if (pathName === '/api/health' && req.method === 'GET') {
          const solver = await features.solverHealth();
          const api = proxyApiConfig();
          return sendJson(res, 200, {
            solver, proxyApi: { enabled: api.enabled, base: api.base, keySet: !!api.key },
            proxyLineSet: !!db.getSetting('proxy_line'), browser: statusLine(),
          });
        }
        const body = req.method === 'POST' ? await readJson(req) : {};
        if (pathName === '/api/logout') {
          const m = String(req.headers.cookie || '').match(/sfb_session=([a-f0-9]{64})/);
          if (m) sessions.delete(m[1]);
          return sendJson(res, 200, { ok: true });
        }
        if (pathName === '/api/settings') {
          const key = String(body.key || '');
          if (!SETTING_KEYS.has(key)) return sendJson(res, 400, { error: 'Ye setting website se nahi badal sakte' });
          let value = String(body.value ?? '').trim();
          if (key === 'referral_bonus') value = String(Math.max(0, Number(value) || 0));
          if (key === 'license_expiry' && value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
            return sendJson(res, 400, { error: 'Date YYYY-MM-DD format me dalo, ya khaali chhodo' });
          }
          if (key === 'target_url' && value && !/^https?:\/\//i.test(value)) {
            return sendJson(res, 400, { error: 'Target URL http:// ya https:// se shuru hona chahiye' });
          }
          if (key === 'browser_mode' && !['api', 'local'].includes(value)) {
            return sendJson(res, 400, { error: 'Browser Mode api ya local hona chahiye' });
          }
          if (key === 'chromium_auth' && !['x-api-key', 'bearer', 'query', 'none'].includes(value)) {
            return sendJson(res, 400, { error: 'Galat key tareeka' });
          }
          if (key === 'chromium_url' && value && !/^(https?|wss?):\/\//i.test(value)) {
            return sendJson(res, 400, { error: 'Chromium URL http/https/ws/wss se shuru hona chahiye' });
          }
          db.setSetting(key, value);
          if (key.startsWith('chromium_') || key === 'browser_mode') await closeBrowser().catch(() => {});
          db.log('info', `web panel: ${key} update`);
          return sendJson(res, 200, { ok: true });
        }
        if (pathName === '/api/toggle') {
          const key = String(body.key || '');
          if (!TOGGLE_KEYS.has(key)) return sendJson(res, 400, { error: 'Galat toggle' });
          const next = toggleValue(key) === '1' ? '0' : '1';
          db.setSetting(key, next);
          db.log('info', `web panel: ${key} = ${next === '1' ? 'ON' : 'OFF'}`);
          return sendJson(res, 200, { ok: true, value: next });
        }
        if (pathName === '/api/users/points') {
          const u = db.addPoints(Number(body.id), Number(body.points) || 0);
          if (!u) return sendJson(res, 404, { error: 'User nahi mila' });
          return sendJson(res, 200, { ok: true, points: u.points });
        }
        if (pathName === '/api/users/block') {
          if (!db.getUser(Number(body.id))) return sendJson(res, 404, { error: 'User nahi mila' });
          db.setBlocked(Number(body.id), !!body.blocked);
          return sendJson(res, 200, { ok: true });
        }
        if (pathName === '/api/bonus') {
          const n = Number(body.points) || 0;
          if (!n) return sendJson(res, 400, { error: 'Points number dalo' });
          return sendJson(res, 200, { ok: true, users: db.bonusAll(n) });
        }
        if (pathName === '/api/license/create') {
          const days = Number(body.days) || 0; const points = Number(body.points) || 0;
          if (days <= 0 && points <= 0) return sendJson(res, 400, { error: 'Din ya points dalo' });
          const key = features.createLicense(days, points);
          return sendJson(res, 200, { ok: true, key });
        }
        if (pathName === '/api/license/revoke') {
          const ok = features.revokeLicense(String(body.key || '').trim());
          return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Key nahi mili ya pehle se used/revoked hai' });
        }
        if (pathName === '/api/payments/decide') {
          const r = features.decidePayment(Number(body.id), !!body.approve);
          if (!r.ok) return sendJson(res, 400, { error: 'Ye payment pehle hi decide ho chuka hai' });
          const tg = getTelegram();
          if (tg) {
            const buyer = db.getUser(r.payment.telegram_id);
            const { t } = require('./i18n');
            const lang = buyer && buyer.language === 'en' ? 'en' : 'hi';
            await tg.sendMessage(r.payment.telegram_id, body.approve
              ? t(lang, 'buyApproved', { points: r.payment.pack_points, balance: r.balance })
              : t(lang, 'buyRejected')).catch(() => {});
          }
          return sendJson(res, 200, { ok: true });
        }
        if (pathName === '/api/broadcast') {
          const text = String(body.text || '').trim();
          if (!text) return sendJson(res, 400, { error: 'Message khaali hai' });
          const tg = getTelegram();
          if (!tg) return sendJson(res, 400, { error: 'Bot abhi live nahi hai' });
          const users = db.listAllUsers();
          const r = await features.broadcastTo(users, (u) => tg.sendMessage(u.telegram_id, text));
          db.log('info', `web broadcast: sent=${r.sent} failed=${r.failed}`);
          return sendJson(res, 200, { ok: true, ...r });
        }
        if (pathName === '/api/chromium-test') {
          return sendJson(res, 200, await testChromiumConnection());
        }
        if (pathName === '/api/proxy-test') {
          return sendJson(res, 200, await features.proxyIpTest());
        }
        if (pathName === '/api/token') {
          const token = String(body.token || '').trim();
          const me = token ? await verifyToken(token) : null;
          if (!me) return sendJson(res, 400, { error: 'Token verify nahi hua — sahi token dalo' });
          db.setSetting('bot_token', token);
          db.log('info', `web panel: bot token change, naya bot @${me.username || ''}`);
          try { await onTokenChange(token); } catch (e) {
            return sendJson(res, 500, { error: `Token save ho gaya lekin bot restart fail: ${e.message}` });
          }
          return sendJson(res, 200, { ok: true, username: me.username || '' });
        }
        if (pathName === '/api/admin-id') {
          const adminId = String(body.admin_id || '').trim();
          if (!/^\d+$/.test(adminId)) return sendJson(res, 400, { error: 'Admin ID sirf number hona chahiye' });
          db.setSetting('admin_id', adminId);
          db.log('info', 'web panel: admin ID change');
          return sendJson(res, 200, { ok: true });
        }
        if (pathName === '/api/password') {
          if (!checkPassword(body.current)) return sendJson(res, 401, { error: 'Purana password galat hai' });
          if (String(body.new || '').length < 6) return sendJson(res, 400, { error: 'Naya password kam se kam 6 character ka rakho' });
          db.setSetting('web_password_hash', hashPassword(body.new));
          db.log('info', 'web panel: password change');
          return sendJson(res, 200, { ok: true });
        }
        if (pathName === '/api/restart') {
          try { await onRestart(); } catch (e) { return sendJson(res, 500, { error: e.message }); }
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 404, { error: 'Not found' });
      }

      return sendHtml(res, 404, page('Not Found', '<div class="card"><h1>404</h1></div>'));
    } catch (e) {
      db.log('error', `web error: ${e.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'Server error' });
    }
  });

  return new Promise((resolve) => {
    server.listen(port, () => {
      const actualPort = server.address().port;
      console.log(`🌐 Website admin panel: http://localhost:${actualPort}/`);
      if (setupSecret && !hasBotToken()) {
        printLinks(actualPort, `/setup/${setupSecret}`,
          'SETUP LINK (browser me kholo, token + admin ID + password dalo — link ek baar chalega):');
      } else if (passwordSecret && !hasWebPassword()) {
        printLinks(actualPort, `/setup-password/${passwordSecret}`,
          'WEBSITE PASSWORD LINK (ek baar chalega):');
      }
      resolve({ server, port: actualPort, setupSecret, passwordSecret });
    });
  });
}

// Telegram admin panel ke liye: web panel ki jaankari + zaroorat par
// one-time password link (sirf admin chat me jata hai).
function webPanelInfo() {
  const port = Number(process.env.WEB_PORT || 3102);
  const lines = [`🌐 Website Admin Panel\nhttp://localhost:${port}/`];
  for (const ip of machineIps()) lines.push(`http://${ip}:${port}/`);
  if (!hasWebPassword()) {
    if (!passwordSecret) passwordSecret = makeSecret();
    lines.push('\n🔐 Password abhi set nahi hai. Is one-time link se set karo:');
    lines.push(`http://localhost:${port}/setup-password/${passwordSecret}`);
    for (const ip of machineIps()) lines.push(`http://${ip}:${port}/setup-password/${passwordSecret}`);
  } else {
    lines.push('\nPassword se login karke sab settings website se badal sakte ho — token/admin ID bhi.');
  }
  return lines.join('\n');
}

module.exports = { startWeb, webPanelInfo, hashPassword, checkPassword, hasWebPassword, hasBotToken };
