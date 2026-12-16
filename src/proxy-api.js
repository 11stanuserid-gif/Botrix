'use strict';
// Arkose Proxy API (user's own service): POST {base}/v1/proxy, X-API-Key header.
// Payload: {url, method, headers, body, session, timeout} for normal calls, or
// {url, method, form, files:[{field,filename,content_type,data_base64}], session}
// for multipart. Outer response: {body (string), status, proxy_ip,
// country_fallback, elapsed_ms, headers?}. Session id = sticky Telangana/AP
// exit IP within a run; a fresh session per run rotates the exit.
//
// Browser integration: Playwright request interception (context.route).
// Every http(s) request is forwarded through the API and fulfilled with the
// API's response. If the API fails (server down / 403 / timeout), the run
// falls back to a direct browser connection — proxy failure never hard-fails
// a run. Known API limits: response body is a string (binary responses may
// not survive), and if the API does not return response headers, Set-Cookie
// from the site cannot reach the browser (sticky session may still hold
// server-side state).
const { getSetting, log } = require('./db');

function proxyApiConfig() {
  const base = (getSetting('proxy_api_base') || getSetting('captcha_base') || '').replace(/\/$/, '');
  const key = getSetting('proxy_api_key') || '';
  // Default ON when a key is present; admin toggle stores '0'/'1'.
  const enabled = !!key && !!base && getSetting('proxy_api_enabled', '1') !== '0';
  return { base, key, enabled };
}

function newSessionId() {
  return `run-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Parse a multipart/form-data buffer into the API's {form, files} shape.
// Returns null if parsing fails (caller then sends the raw body string).
function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || '');
  if (!m) return null;
  const boundary = Buffer.from('--' + (m[1] || m[2]).trim());
  const form = {};
  const files = [];
  let pos = buf.indexOf(boundary);
  if (pos < 0) return null;
  pos += boundary.length;
  while (pos < buf.length) {
    if (buf[pos] === 45 && buf[pos + 1] === 45) break; // closing --
    if (buf[pos] === 13 && buf[pos + 1] === 10) pos += 2;
    const headEnd = buf.indexOf('\r\n\r\n', pos);
    if (headEnd < 0) return null;
    const head = buf.slice(pos, headEnd).toString('utf8');
    const dataStart = headEnd + 4;
    const next = buf.indexOf(boundary, dataStart);
    if (next < 0) return null;
    let dataEnd = next;
    if (buf[dataEnd - 2] === 13 && buf[dataEnd - 1] === 10) dataEnd -= 2;
    const data = buf.slice(dataStart, dataEnd);
    const nameM = /name="([^"]+)"/.exec(head);
    const fileM = /filename="([^"]*)"/.exec(head);
    const typeM = /content-type:\s*([^\r\n]+)/i.exec(head);
    if (nameM && fileM && fileM[1]) {
      files.push({
        field: nameM[1], filename: fileM[1],
        content_type: typeM ? typeM[1].trim() : 'application/octet-stream',
        data_base64: data.toString('base64'),
      });
    } else if (nameM) {
      form[nameM[1]] = data.toString('utf8');
    }
    pos = next + boundary.length;
  }
  return { form, files };
}

const STRIP_HEADERS = new Set(['host', 'content-length', 'connection', 'accept-encoding', 'proxy-connection']);

function guessContentType(req, outer, bodyText) {
  const h = outer.headers || {};
  const ct = h['content-type'] || h['Content-Type'] || outer.content_type;
  if (ct) return ct;
  const type = req.resourceType();
  if (type === 'document') return 'text/html; charset=utf-8';
  if (type === 'stylesheet') return 'text/css; charset=utf-8';
  if (type === 'script') return 'application/javascript; charset=utf-8';
  const t = (bodyText || '').trimStart();
  if (t.startsWith('{') || t.startsWith('[')) return 'application/json; charset=utf-8';
  if (t.startsWith('<')) return 'text/html; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

/**
 * Create a per-run proxy session. Returns { sessionId, handle(route) } where
 * handle returns true if it fulfilled/aborted the route, false to let the
 * caller continue() directly (fallback mode / non-http).
 * progress(text) optional — used once for ON/IP note and once for fallback.
 */
function createProxySession(progress) {
  const cfg = proxyApiConfig();
  const sessionId = newSessionId();
  let failed = false;
  let notedOn = false;
  let notedFallback = false;

  async function note(text) {
    try { await progress?.(text); } catch {}
  }

  async function handle(route, context) {
    const req = route.request();
    const url = req.url();
    if (!/^https?:\/\//i.test(url)) return false; // data:/blob:/about: etc.
    if (/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(url)) return false; // local form direct
    if (failed) return false; // fallback: direct

    const headers = {};
    for (const [k, v] of Object.entries(req.headers())) {
      if (!STRIP_HEADERS.has(k.toLowerCase())) headers[k] = v;
    }
    // Playwright route headers me sec-fetch-* nahi aate; asli Chrome har
    // request me bhejta hai, kami strict sites ko bot signal lagti hai.
    if (!headers['sec-fetch-dest']) {
      const t = req.resourceType();
      headers['sec-fetch-dest'] = t === 'document' ? 'document'
        : ['xhr', 'fetch'].includes(t) ? 'empty' : t;
      headers['sec-fetch-mode'] = t === 'document' ? 'navigate'
        : ['xhr', 'fetch'].includes(t) ? 'cors' : 'no-cors';
      let sameSite = 'cross-site';
      try {
        const ref = headers.referer || headers.referrer;
        if (!ref) sameSite = t === 'document' ? 'none' : 'same-origin';
        else if (new URL(ref).origin === new URL(url).origin) sameSite = 'same-origin';
      } catch {}
      headers['sec-fetch-site'] = sameSite;
      if (t === 'document') headers['sec-fetch-user'] = '?1';
    }
    const rtype = req.resourceType();
    const reqTimeoutMs = rtype === 'document' ? 25000 : 15000;
    const payload = {
      url, method: req.method(), headers,
      session: sessionId, timeout: Math.ceil(reqTimeoutMs / 1000),
    };
    const postBuf = req.postDataBuffer();
    if (postBuf && postBuf.length) {
      const ct = headers['content-type'] || headers['Content-Type'] || '';
      const mp = /multipart\/form-data/i.test(ct) ? parseMultipart(postBuf, ct) : null;
      if (mp) {
        payload.form = mp.form;
        if (mp.files.length) payload.files = mp.files;
        delete payload.headers['content-type'];
        delete payload.headers['Content-Type'];
      } else {
        payload.body = postBuf.toString('utf8');
      }
    }

    let outer = null;
    let errMsg = '';
    try {
      const res = await fetch(`${cfg.base}/v1/proxy`, {
        method: 'POST',
        headers: { 'X-API-Key': cfg.key, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(reqTimeoutMs + 5000),
      });
      const text = await res.text();
      if (!res.ok) errMsg = `HTTP ${res.status}`;
      else {
        try { outer = JSON.parse(text); } catch { errMsg = 'bad JSON response'; }
        if (outer && typeof outer.body !== 'string') { errMsg = outer.error || 'no body in response'; outer = null; }
      }
    } catch (e) {
      errMsg = e.name === 'TimeoutError' ? 'timeout' : e.message;
    }

    if (!outer) {
      // Slow/fail subresource (script/css/etc): sirf wahi abort karo,
      // poora session direct par mat girao.
      if (!['document', 'xhr', 'fetch'].includes(rtype)) {
        log('warn', `proxy subresource fail (${rtype}, ${errMsg}) — abort`);
        await route.abort().catch(() => {});
        return true;
      }
      failed = true;
      log('warn', `proxy API fail (${errMsg}) — direct browser connection par fallback`);
      if (!notedFallback) {
        notedFallback = true;
        await note('⚠️ Proxy API down hai, direct connection se chala raha hoon...');
      }
      return false; // caller continues direct
    }

    if (!notedOn) {
      notedOn = true;
      const ip = outer.proxy_ip ? ` IP: ${outer.proxy_ip} (Telangana/AP)` : ' (Telangana/AP)';
      log('info', `proxy API ON session=${sessionId} ip=${outer.proxy_ip || '?'} fallback=${outer.country_fallback}`);
      await note(`🔀 Proxy API ON —${ip}`);
    }

    const status = Number(outer.status) || 200;
    const respHeaders = {};
    if (outer.headers && typeof outer.headers === 'object') {
      for (const [k, v] of Object.entries(outer.headers)) {
        const lk = k.toLowerCase();
        if (['content-length', 'content-encoding', 'transfer-encoding', 'connection'].includes(lk)) continue;
        if (lk === 'set-cookie') {
          // Cookies context me seedha set karo (fulfill header me kho jaati hain)
          try {
            const list = Array.isArray(v) ? v : [String(v)];
            const cookies = list.map((sc) => {
              const [pair] = String(sc).split(';');
              const i = pair.indexOf('=');
              if (i < 1) return null;
              return { name: pair.slice(0, i).trim(), value: pair.slice(i + 1).trim(), url: new URL(url).origin };
            }).filter(Boolean);
            if (cookies.length && context) await context.addCookies(cookies).catch(() => {});
          } catch {}
          continue;
        }
        respHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
      }
    }
    try {
      await route.fulfill({
        status,
        contentType: guessContentType(req, outer, outer.body),
        headers: respHeaders,
        body: Buffer.from(outer.body, 'utf8'),
      });
    } catch (e) {
      log('warn', `proxy fulfill fail: ${e.message.split('\n')[0]}`);
      return false;
    }
    return true;
  }

  return { sessionId, handle, get failed() { return failed; } };
}

module.exports = { proxyApiConfig, createProxySession, parseMultipart };
