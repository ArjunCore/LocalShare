'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomInt } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { safeName, disposition, publish } = require('./files.cjs');
const { makeQR } = require('./qr.cjs');

const token = () => randomBytes(24).toString('hex');
const digits = n => String(randomInt(10 ** n)).padStart(n, '0');
const seconds = 1000;
const limit = 256 * 1024 ** 3;
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/devices.svg', ['devices.svg', 'image/svg+xml']],
]);

function addresses() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    list.filter(a => a.family === 'IPv4' && !a.internal &&
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))
      .map(a => ({ name, ip: a.address, rank: /wi-?fi|wlan|wireless/i.test(name) ? 0 :
        /virtual|vpn|vmware|docker|vEthernet/i.test(name) ? 2 : 1 })))
    .sort((a,b) => a.rank - b.rank);
}

function check(ok, status, message) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readJSON(req) {
  check(req.headers['content-type'] === 'application/json', 415, 'Expected JSON.');
  const size = Number(req.headers['content-length']);
  check(size >= 2 && size <= 4096, 413, 'Invalid request size.');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  check(false, 400, 'Invalid request.');
}

function listen(server, address, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, () => {
      server.off('error', reject);
      resolve('http://' + address + ':' + server.address().port);
    });
  });
}

async function start({ ip, hostPort = 8788, phonePort = 8787,
  folder = path.join(__dirname, 'Received') }) {
  const files = new Map([...assets].map(([url, [file, type]]) =>
    [url, { type, data: fs.readFileSync(path.join(__dirname, 'public', file)) }]));
  let hostURL, phoneURL, pairing, peer, transfer;
  let history = [];
  let attempts = [];
  // Park idle requests until something changes. A new offer wakes the receiver immediately.
  let version = 0;
  const waiting = new Set();
  function changed() {
    version++;
    for (const wake of waiting) wake();
  }

  function waitForChange(res) {
    return new Promise(resolve => {
      const timer = setTimeout(wake, transfer?.stage === 'sending' ? 300 : 18000);
      function wake() {
        clearTimeout(timer);
        waiting.delete(wake);
        res.off('close', wake);
        resolve();
      }
      res.once('close', wake);
      waiting.add(wake);
    });
  }

  function rotate() {
    const pin = digits(6);
    pairing = { pin, qr: makeQR(phoneURL + '/#' + pin), until: Date.now() + 300 * seconds };
    changed();
  }

  function finish(t, result) {
    if (transfer !== t) return;
    transfer = null;
    changed();
    history.unshift({ id: t.id, name: t.name, size: t.size, sender: t.sender, result });
    history.length = Math.min(8, history.length);
    if (result !== 'complete') {
      t.abort.abort();
      t.download?.destroy();
    }
  }

  function reset() {
    if (transfer) finish(transfer, 'cancelled');
    peer = null;
    history = [];
    rotate();
  }

  function expire() {
    const now = Date.now();
    if (transfer && now >= transfer.until) finish(transfer, 'timed out');
    if (peer && !transfer && now >= peer.until) reset();
    if (!peer && pairing && now >= pairing.until) rotate();
  }

  function state(role) {
    if (!peer) return { role, phase: 'idle', phoneURL, ...pairing };
    const info = { role, phase: peer.approved ? 'paired' : 'pending',
      match: peer.match, address: peer.address, session: peer.id };
    if (!peer.approved) return info;
    info.history = history;
    if (transfer) {
      const { id, name, size, sender, stage, bytes, started, ticket } = transfer;
      info.transfer = { id, name, size, sender, stage, bytes,
        elapsed: started ? Date.now() - started : 0 };
      if (role === 'phone' && sender === 'windows' && stage === 'offered') {
        info.transfer.download = '/download/' + ticket;
      }
    }
    return info;
  }

  function authorize(req, role) {
    if (role === 'windows') return;
    check(peer && req.headers.authorization === 'Bearer ' + peer.key, 401,
      'Pairing ended. Scan again or enter the new code.');
    if (peer.approved) peer.until = Date.now() + 120 * seconds;
  }

  function action(req, role, body) {
    const { op, id } = body;
    if (op === 'pair' && role === 'phone') {
      check(!peer, 409, 'Windows is busy. Disconnect the current device on Windows first.');
      attempts = attempts.filter(time => Date.now() - time < 60000);
      check(attempts.length < 8, 429, 'Too many attempts. Try again in a minute.');
      attempts.push(Date.now());
      check(body.pin === pairing.pin, 403, 'Code incorrect or expired. Check the Windows screen.');
      peer = { id: token(), key: token(), address: req.socket.remoteAddress,
        match: digits(4), approved: false, until: Date.now() + 60 * seconds };
      pairing = null;
      return { ...state(role), key: peer.key };
    }

    authorize(req, role);
    if (op === 'rotate' && role === 'windows' && !peer) {
      rotate();
      return state(role);
    }
    check(peer && body.session === peer.id, 409, 'Pairing has changed.');
    if (op === 'disconnect') {
      reset();
      return { phase: 'ended' };
    }
    if (op === 'approve' && role === 'windows' && !peer.approved) {
      peer.approved = true;
      peer.until = Date.now() + 120 * seconds;
      return state(role);
    }
    check(peer.approved, 403, 'Waiting for Windows approval.');
    if (op === 'offer') {
      check(!transfer, 409, 'Another transfer is in progress.');
      check(typeof body.name === 'string' && body.name.length > 0 && body.name.length <= 512,
        400, 'Invalid filename.');
      check(Number.isSafeInteger(body.size) && body.size >= 0 && body.size <= limit,
        400, 'Choose a file up to 256 GiB.');
      transfer = { id: token(), name: safeName(body.name), size: body.size, sender: role,
        stage: 'offered', bytes: 0, ticket: token(), abort: new AbortController(),
        until: Date.now() + 120 * seconds };
    } else {
      const t = transfer;
      check(t && id === t.id, 409, 'Transfer no longer active.');
      if (op === 'cancel') finish(t, 'cancelled');
      else if (op === 'decline' && t.sender !== role && t.stage === 'offered') finish(t, 'declined');
      else if (op === 'accept' && role === 'windows' && t.sender === 'phone' && t.stage === 'offered') {
        t.stage = 'ready';
        t.until = Date.now() + 60 * seconds;
      } else check(false, 409, 'Action unavailable.');
    }
    return state(role);
  }

  // A single-use GET lets a browser download manager save directly to disk.
  // The phone only constructs the link inside the receive button's click handler.
  function download(req, res) {
    const t = transfer;
    check(t && t.sender === 'windows' && t.stage === 'offered' &&
      req.url === '/download/' + t.ticket && !req.headers['sec-purpose'] && !req.headers.purpose,
      404, 'Download unavailable.');
    t.download = res;
    changed();
    t.stage = 'ready';
    t.until = Date.now() + 60 * seconds;
    res.on('close', () => {
      if (!res.writableFinished) finish(t, 'interrupted');
    });
    // Wait for the sender before committing headers, including for an empty file.
  }

  async function upload(req, res, role) {
    const t = transfer;
    check(t && t.sender === role && t.stage === 'ready' && req.url === '/upload/' + t.id,
      409, 'Transfer not accepted or no longer available.');
    check(req.headers['content-length'] === String(t.size), 400, 'File size mismatch.');
    t.stage = 'sending';
    t.started = Date.now();
    changed();
    const progress = new Transform({
      transform(chunk, encoding, done) {
        t.bytes += chunk.length;
        t.until = Date.now() + 60 * seconds;
        done(null, chunk);
      }
    });
    let temp;
    try {
      let target = t.download;
      if (role === 'phone') {
        fs.mkdirSync(folder, { recursive: true });
        check(!fs.lstatSync(folder).isSymbolicLink(), 400, 'Invalid receive folder.');
        const candidate = path.join(folder, '.' + token() + '.part');
        const fd = fs.openSync(candidate, 'wx', 0o600);
        temp = candidate;
        target = fs.createWriteStream(temp, { fd });
      } else {
        target.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': disposition(t.name),
          'Content-Length': t.size,
          'Accept-Ranges': 'none'
        });
      }
      await pipeline(req, progress, target, { signal: t.abort.signal });
      if (transfer !== t) return res.destroy();
      check(t.bytes === t.size, 400, 'Incomplete file.');
      if (temp) {
        t.name = publish(temp, folder, t.name);
        temp = null;
      }
      finish(t, 'complete');
      json(res, { ok: true });
    } catch (error) {
      finish(t, ['ENOSPC', 'EACCES', 'EPERM', 'EROFS'].includes(error.code) ?
        'save failed' : 'interrupted');
      throw error;
    } finally {
      if (temp) fs.unlink(temp, err => {
        if (err) console.warn('Could not remove temporary file:', temp, err.code);
      });
    }
  }

  function serverFor(role) {
    const server = http.createServer({ requestTimeout: 0, headersTimeout: 15000 }, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'");
      try {
        const origin = role === 'windows' ? hostURL : phoneURL;
        check(origin && req.headers.host === origin.slice(7) &&
          (!req.headers.origin || req.headers.origin === origin), 403, 'Invalid origin.');
        const asset = files.get(req.url);
        if (req.method === 'GET' && asset) {
          res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
          return res.end(req.url === '/' ? asset.data.toString().replace('ROLE', role) : asset.data);
        }
        expire();
        if (req.method === 'GET' && req.url.startsWith('/download/') && role === 'phone') {
          return download(req, res);
        }
        check(req.headers['x-nearby'] === '1', 403, 'Missing app header.');
        if (req.method === 'POST' && req.url === '/action') {
          const body = await readJSON(req);
          expire();
          const result = action(req, role, body);
          changed();
          return json(res, { ...result, version });
        }
        authorize(req, role);
        if (req.method === 'GET' && req.url === '/state') {
          if (req.headers['x-version'] === String(version)) {
            await waitForChange(res);
            if (res.destroyed) return;
            authorize(req, role);
          }
          return json(res, { ...state(role), version });
        }
        if (req.method === 'POST' && req.url.startsWith('/upload/')) return await upload(req, res, role);
        check(false, 404, 'Unavailable.');
      } catch (err) {
        if (res.destroyed || res.headersSent) return res.destroy();
        res.setHeader('Connection', 'close');
        json(res, { error: err.status ? err.message : 'Transfer interrupted.' }, err.status || 500);
      }
    });
    server.setTimeout(75000);
    return server;
  }

  const host = serverFor('windows');
  const phone = serverFor('phone');
  hostURL = await listen(host, '127.0.0.1', hostPort);
  try {
    phoneURL = await listen(phone, ip, phonePort);
    rotate();
  } catch (error) {
    host.close();
    phone.close();
    throw error;
  }
  const timer = setInterval(expire, 1000);
  function stop() {
    clearInterval(timer);
    if (transfer) finish(transfer, 'cancelled');
    for (const server of [host, phone]) {
      server.close();
      server.closeAllConnections();
    }
  }
  return { hostURL, phoneURL, stop };
}

module.exports = { start };

async function main() {
  const options = addresses();
  const ip = process.argv.slice(2).find(arg => arg !== '--open') || options[0]?.ip;
  if (ip !== '127.0.0.1' && !options.some(a => a.ip === ip)) {
    throw new Error('Connect to a private Wi-Fi network, or use node server.cjs 127.0.0.1 for a local demo.');
  }
  const app = await start({ ip });
  console.log('\nNearby Transfer\n\n  Windows   ' + app.hostURL + '\n  Phone     ' + app.phoneURL);
  if (ip === '127.0.0.1') console.log('\nLocal demo only. Click the phone address on the Windows page to open a second tab.');
  else {
    console.log('\nUse only on trusted Wi-Fi. HTTP transfers are not encrypted.');
    for (const a of options) console.log(a.ip === ip ? '  *' : '   ', a.name, a.ip);
  }
  console.log('\nIf the browser does not open, visit the Windows address above.');
  console.log('Keep this window open. Press Ctrl+C to stop.\n');
  process.once('SIGINT', app.stop);
  if (process.argv.includes('--open') && process.platform === 'win32') {
    const browser = require('node:child_process').spawn(
      path.join(process.env.SystemRoot, 'explorer.exe'), [app.hostURL],
      { stdio: 'ignore', windowsHide: true });
    browser.on('error', () => console.log('Open the Windows URL above.'));
    browser.unref();
  }
}
if (require.main === module) main().catch(err => {
  console.error(err.code === 'EADDRINUSE' ? 'Port already in use. Is Nearby Transfer already running?' : err.message);
  process.exitCode = 1;
});
