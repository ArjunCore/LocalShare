'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: pause } = require('node:timers/promises');
const { createHash, randomBytes } = require('node:crypto');
const { Readable, PassThrough } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const { safeName } = require('../files.cjs');
const { start } = require('../server.cjs');

const h = { 'X-Nearby': '1' };
const MiB = 1024 ** 2;
const chunk = randomBytes(256 * 1024);
const sha = () => createHash('sha256');
function *generate(size, hash) {
  while (size) {
    const block = chunk.subarray(0, size);
    hash.update(block);
    yield block;
    size -= block.length;
  }
}
async function digest(source) {
  const hash = sha();
  for await (const data of source) hash.update(data);
  return hash.digest('hex');
}
async function until(fn) {
  for (let n = 0; n < 150; n++) {
    const value = await fn();
    if (value) return value;
    await pause(20);
  }
  assert.fail('Condition timed out');
}

async function fixture(t) {
  const folder = fs.mkdtempSync(path.join(__dirname, 'run-'));
  const app = await start({ ip: '127.0.0.1', hostPort: 0, phonePort: 0, folder });
  t.after(async () => {
    app.stop();
    await pause(40);
    // Only the fresh per-test directory created above is removed.
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });
  function client(url) {
    const headers = { ...h };
    let session;
    return {
      url, headers,
      async state(status = 200, version) {
        const response = await fetch(url + '/state', {
          headers: version == null ? headers : { ...headers, 'X-Version': String(version) },
          signal: AbortSignal.timeout(5000)
        });
        assert.equal(response.status, status);
        return response.json();
      },
      async act(op, body = {}, status = 200) {
        const res = await fetch(url + '/action', {
          method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ session, op, ...body })
        });
        const data = await res.json();
        assert.equal(res.status, status, op + ' ' + (data.error || ''));
        if (data.session) session = data.session;
        if (data.key) headers.Authorization = 'Bearer ' + data.key;
        return data;
      },
      upload(id, body, size) {
        return fetch(url + '/upload/' + id, {
          method: 'POST', headers: { ...headers, 'Content-Length': String(size) },
          body, duplex: 'half', signal: AbortSignal.timeout(60000)
        });
      }
    };
  }
  const win = client(app.hostURL), phone = client(app.phoneURL);
  async function pair() {
    const { pin } = await win.state();
    const pending = await phone.act('pair', { pin });
    const approved = await win.act('approve', { session: pending.session });
    assert.equal(approved.phase, 'paired');
  }
  return { win, phone, folder, pair };
}

test('safe file names and Unicode', () => {
  assert.equal(safeName('../a\\..\\test.txt'), 'test.txt');
  assert.equal(safeName('.... '), 'file');
  assert.equal(safeName('ＣＯＭ¹.txt. '), '_COM1.txt');
  assert.equal(safeName('AUX .txt'), '_AUX.txt');
  assert.equal(safeName('photo.jpg:stream'), 'photo.jpg_stream');
  assert.equal(safeName('🌼\r\n"\u202e.svg'), '🌼____.svg');
  const long = safeName('💾'.repeat(200) + '.dat');
  assert.ok(Buffer.byteLength(long) <= 120 && long.endsWith('.dat') && long.isWellFormed());
});

test('two listeners, PIN check, approval, long poll notification, revocation and origin checks', async t => {
  const { win, phone } = await fixture(t);
  assert.match(await (await fetch(win.url)).text(), /data-role="windows"/);
  assert.match(await (await fetch(phone.url)).text(), /data-role="phone"/);
  assert.equal((await fetch(win.url + '/state')).status, 403);
  assert.equal((await fetch(win.url + '/state', {headers:{ ...h, Origin: phone.url }})).status, 403);
  await phone.state(401);
  const { pin, version } = await win.state();
  assert.match(pin, /^\d{6}$/);
  await phone.act('pair', { pin: 'invalid' }, 403);
  const watch = win.state(200, version);
  const mobile = await phone.act('pair', { pin });
  const pc = await watch;
  assert.equal(pc.match, mobile.match);
  assert.equal(pc.phase, 'pending');
  assert.equal(mobile.pin, undefined);
  assert.equal(pc.key, undefined);
  await phone.act('approve', {}, 403);
  await phone.act('offer', { name:'test', size:1 }, 403);
  await win.act('disconnect', { session: pc.session });
  await phone.state(401);
  await phone.act('pair', { pin:(await win.state()).pin });
  await win.act('approve', { session: pc.session }, 409);
});

test('PIN rate limit and manual rotation', async t => {
  const { win, phone } = await fixture(t);
  const state = await win.act('rotate');
  for (let i = 0; i < 8; i++) await phone.act('pair', { pin:'x' }, 403);
  await phone.act('pair', { pin: state.pin }, 429);
});

test('consent, decline, invalid sizes, stale and overlapping actions', async t => {
  const { win, phone, pair, folder } = await fixture(t);
  await pair();
  for (const size of [-1, 1.5, 257 * 1024 ** 3]) await phone.act('offer', { name: 'a', size }, 400);
  const { transfer: { id } } = await phone.act('offer', { name:'a', size: 3 });
  await phone.act('accept', { id }, 409);
  await win.act('offer', { name:'a', size:3 }, 409);
  assert.equal((await phone.upload(id, 'abc', 3)).status, 409);
  await win.act('decline', { id });
  assert.equal((await phone.state()).history[0].result, 'declined');
  assert.equal((await phone.upload(id, 'abc', 3)).status, 409);
  const next = (await phone.act('offer', { name:'b', size:5 })).transfer;
  await win.act('accept', { id }, 409);
  await win.act('accept', { id:next.id });
  assert.equal((await phone.upload(next.id, 'abc', 3)).status, 400);
  await phone.act('cancel', { id:next.id });
  assert.deepEqual(fs.readdirSync(folder), []);
});

test('phone to Windows streams 64 MiB + 13 bytes, preserves digest and existing file', async t => {
  const { win, phone, pair, folder } = await fixture(t);
  await pair();
  fs.writeFileSync(path.join(folder, '_NUL.bin'), 'keep');
  const size = 64 * MiB + 13;
  const { transfer } = await phone.act('offer', { name:'../../NUL.bin', size });
  assert.equal(transfer.name, '_NUL.bin');
  await win.act('accept', { id:transfer.id });
  const hash = sha();
  const response = await phone.upload(transfer.id, Readable.from(generate(size, hash)), size);
  assert.equal(response.status, 200);
  const file = path.join(folder, '_NUL (1).bin');
  assert.equal(fs.readFileSync(path.join(folder, '_NUL.bin'), 'utf8'), 'keep');
  assert.equal(await digest(fs.createReadStream(file)), hash.digest('hex'));
  assert.equal((await phone.state()).history[0].name, '_NUL (1).bin');
  assert.equal((await fetch(phone.url + '/Received/_NUL.bin', { headers: phone.headers })).status, 404);
});

test('Windows to phone streams 128 MiB + 7 bytes with matching digest, single-use download and no staging', async t => {
  const { win, phone, pair, folder } = await fixture(t);
  await pair();
  const size = 128 * MiB + 7;
  const { transfer } = await win.act('offer', { name: '旅行 雨.bin', size });
  assert.equal(transfer.download, undefined);
  const url = phone.url + (await phone.state()).transfer.download;
  assert.equal((await fetch(url + 'x')).status, 404);
  assert.equal((await fetch(url, { headers:{purpose:'prefetch'} })).status, 404);
  assert.equal((await win.state()).transfer.stage, 'offered');
  const download = fetch(url, {signal:AbortSignal.timeout(60000)});
  await until(async () => (await win.state()).transfer.stage === 'ready');
  const hash = sha();
  const upload = win.upload(transfer.id, Readable.from(generate(size, hash)), size);
  const response = await download;
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /filename\*=UTF-8''%E6/);
  assert.equal(Number(response.headers.get('content-length')), size);
  assert.equal(await digest(response.body), hash.digest('hex'));
  assert.equal((await upload).status, 200);
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await phone.state()).history[0].result, 'complete');
  assert.deepEqual(fs.readdirSync(folder), []);
});

test('empty files in both directions', async t => {
  const { win, phone, pair, folder } = await fixture(t);
  await pair();
  const { id } = (await phone.act('offer', { name:'empty', size:0 })).transfer;
  await win.act('accept', { id });
  assert.equal((await phone.upload(id, Buffer.alloc(0), 0)).status, 200);
  assert.equal(fs.statSync(path.join(folder,'empty')).size, 0);
  const sent = (await win.act('offer', { name:'empty', size:0 })).transfer;
  const download = fetch(phone.url + (await phone.state()).transfer.download);
  await until(async () => (await win.state()).transfer.stage === 'ready');
  assert.equal((await win.upload(sent.id, Buffer.alloc(0), 0)).status, 200);
  assert.equal((await (await download).arrayBuffer()).byteLength, 0);
});

test('Windows cancels a live phone upload, progress observed and partial file removed', async t => {
  const { win, phone, pair, folder } = await fixture(t);
  await pair();
  const { id } = (await phone.act('offer', { name:'cancel', size:MiB })).transfer;
  await win.act('accept', { id });
  const body = new PassThrough();
  const upload = phone.upload(id, body, MiB).catch(() => null);
  body.write(chunk);
  await until(async () => (await win.state()).transfer.bytes === chunk.length);
  assert.ok(fs.readdirSync(folder).some(name => name.endsWith('.part')));
  await win.act('cancel', { id });
  body.end();
  assert.ok(!(await upload)?.ok);
  await until(() => fs.readdirSync(folder).length === 0);
  assert.equal((await phone.state()).history[0].result, 'cancelled');
});

test('phone cancels a live Windows download, both streams stop', async t => {
  const { win, phone, pair } = await fixture(t);
  await pair();
  const { id } = (await win.act('offer', { name:'cancel', size:MiB })).transfer;
  const download = fetch(phone.url + (await phone.state()).transfer.download);
  await until(async () => (await win.state()).transfer.stage === 'ready');
  const body = new PassThrough();
  const upload = win.upload(id, body, MiB).catch(() => null);
  body.write(chunk);
  const received = (await download).arrayBuffer().catch(() => null);
  await phone.act('cancel', { id });
  body.end();
  assert.equal(await received, null);
  assert.ok(!(await upload)?.ok);
  assert.equal((await win.state()).history[0].result, 'cancelled');
});
