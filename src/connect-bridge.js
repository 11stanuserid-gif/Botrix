'use strict';
// Local CONNECT bridge: Chromium -> 127.0.0.1 bridge -> upstream egress
// proxy (env https_proxy/http_proxy, auth handled here) -> site.
// Kyun: kuch sites (Instagram) request-interception forwarding ko pakad
// leti hain (ajax calls generic error de deti hain) kyunki TLS/header
// fingerprint browser ka nahi rehta. CONNECT tunnel me TLS end-to-end
// Chromium ka hi rehta hai, page asli browser jaisa render hota hai.
// Upstream proxy na ho (aam VPS) to bridge null — browser direct chalega.
const net = require('net');
const { log } = require('./db');

let bridgePromise = null;

function upstreamProxy() {
  const raw = process.env.https_proxy || process.env.HTTPS_PROXY ||
    process.env.http_proxy || process.env.HTTP_PROXY || '';
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (!u.hostname) return null;
    return {
      host: u.hostname,
      port: Number(u.port) || 3128,
      auth: u.username
        ? 'Basic ' + Buffer.from(
            `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`).toString('base64')
        : null,
    };
  } catch { return null; }
}

function startBridge() {
  if (bridgePromise) return bridgePromise;
  const up = upstreamProxy();
  if (!up) { bridgePromise = Promise.resolve(null); return bridgePromise; }
  bridgePromise = new Promise((resolve) => {
    const srv = net.createServer((client) => {
      let buf = Buffer.alloc(0);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) { if (buf.length > 65536) client.destroy(); return; }
        client.removeListener('data', onData);
        const head = buf.slice(0, idx).toString('latin1');
        const rest = buf.slice(idx + 4);
        const m = head.match(/^CONNECT ([^ ]+) HTTP/i);
        if (!m) {
          // Plain HTTP proxy request: upstream ko waise hi forward karo
          const sock = net.connect(up.port, up.host, () => {
            let out = head;
            if (up.auth && !/proxy-authorization:/i.test(out)) {
              out += `\r\nProxy-Authorization: ${up.auth}`;
            }
            sock.write(out + '\r\n\r\n');
            if (rest.length) sock.write(rest);
            sock.pipe(client); client.pipe(sock);
          });
          sock.on('error', () => client.destroy());
          client.on('error', () => sock.destroy());
          return;
        }
        const target = m[1];
        const sock = net.connect(up.port, up.host, () => {
          sock.write(
            `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
            (up.auth ? `Proxy-Authorization: ${up.auth}\r\n` : '') +
            'Proxy-Connection: keep-alive\r\n\r\n');
        });
        let ub = Buffer.alloc(0);
        const onUp = (d2) => {
          ub = Buffer.concat([ub, d2]);
          const i = ub.indexOf('\r\n\r\n');
          if (i < 0) return;
          sock.removeListener('data', onUp);
          const status = ub.slice(0, i).toString('latin1').split('\r\n')[0];
          if (!/ 200 /.test(status)) {
            log('warn', `connect bridge upstream fail ${target}: ${status}`);
            client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            sock.destroy();
            return;
          }
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (rest.length) sock.write(rest);
          const leftover = ub.slice(i + 4);
          if (leftover.length) client.write(leftover);
          sock.pipe(client); client.pipe(sock);
        };
        sock.on('data', onUp);
        sock.on('error', (e) => { log('warn', `connect bridge upstream error: ${e.message}`); client.destroy(); });
        client.on('error', () => sock.destroy());
      };
      client.on('data', onData);
      client.on('error', () => {});
    });
    srv.on('error', (e) => { log('warn', `connect bridge fail: ${e.message}`); resolve(null); });
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      log('info', `connect bridge ready 127.0.0.1:${port} -> upstream egress proxy`);
      resolve({ server: `http://127.0.0.1:${port}`, bypass: '127.0.0.1,localhost' });
    });
  });
  return bridgePromise;
}

module.exports = { startBridge, upstreamProxy };
