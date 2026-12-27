'use strict';

const $ = selector => document.querySelector(selector);
const host = document.documentElement.dataset.role === 'windows';
const role = host ? 'windows' : 'phone';
const panel = $('#panel');
const picker = $('#picker');
const icon = name => '<svg aria-hidden="true"><use href="#' + name + '"/></svg>';
const escapeHTML = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const pin = location.hash.slice(1);
if (location.hash) history.replaceState(null, '', '/');
let key = host ? '' : sessionStorage.getItem('nearby') || '';
let current = {}, selected, poll, next, uploading, busy = false, offline = false;
let view = '', messageTimer;

$('#guide').onclick = () => $('dialog').showModal();
$('#disconnect').onclick = () => act('disconnect');
picker.onchange = () => {
  offer(picker.files[0]);
  picker.value = '';
};

function format(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(3, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)));
  return Number((bytes / 1024 ** i).toFixed(i ? 1 : 0)) + ' ' + units[i];
}

function message(text, persistent = false) {
  clearTimeout(messageTimer);
  $('#message').textContent = text;
  $('#message').hidden = !text;
  if (!persistent) messageTimer = setTimeout(() => $('#message').hidden = true, 5500);
}

function headers() {
  return { 'X-Nearby': '1', ...(key ? { Authorization: 'Bearer ' + key } : {}) };
}

async function api(path, options) {
  const response = await fetch(path, options);
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error), { status: response.status });
  return value;
}

function forget() {
  sessionStorage.removeItem('nearby');
  key = '';
  selected = null;
  render({ phase: 'idle' });
}

function schedule(delay = 0) {
  clearTimeout(next);
  if (host || key) next = setTimeout(refresh, delay);
}

async function refresh() {
  if (busy || poll || (!host && !key)) return;
  const controller = new AbortController();
  poll = controller;
  const timeout = setTimeout(() => controller.abort(), 25000);
  let delay = 0;
  try {
    const h = headers();
    if (current.version != null && !offline) h['X-Version'] = String(current.version);
    const data = await api('/state', { headers: h, signal: controller.signal });
    if (poll !== controller) return;
    if (offline) message('');
    offline = false;
    render(data);
  } catch (err) {
    if (poll !== controller) return;
    if (err.status === 401 && !host) {
      forget();
      message(err.message);
    } else {
      offline = true;
      message('Reconnecting… Keep Windows running and check your Wi-Fi.', true);
      delay = 1800;
    }
  } finally {
    clearTimeout(timeout);
    if (poll === controller) {
      poll = null;
      schedule(delay);
    }
  }
}

function interruptPoll() {
  clearTimeout(next);
  poll?.abort();
  poll = null;
}

async function act(op, extra = {}) {
  if (busy) return;
  busy = true;
  interruptPoll();
  message('');
  try {
    const data = await api('/action', {
      method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({ op, session: current.session, id: current.transfer?.id, ...extra })
    });
    offline = false;
    if (data.key) {
      key = data.key;
      sessionStorage.setItem('nearby', key);
    }
    if (op === 'disconnect') {
      if (!host) forget();
      else current = {};
    } else {
      if (op === 'offer') selected.id = data.transfer.id;
      render(data);
    }
  } catch (err) {
    if (err.status === 401 && !host) forget();
    if (op === 'offer') selected = null;
    if (op === 'pair') render({ phase: 'idle' });
    message(err.status ? err.message : 'Could not reach Windows. Check your connection and try again.');
  } finally {
    busy = false;
    schedule();
  }
}

function offer(file) {
  if (busy || current.phase !== 'paired' || current.transfer || !file) return;
  selected = { file };
  act('offer', { name: file.name, size: file.size });
}

// File is passed straight to the browser's network stack. Never read it into a JS buffer.
async function sendFile(t) {
  if (uploading || selected?.id !== t.id) return;
  uploading = t.id;
  try {
    const response = await fetch('/upload/' + t.id, {
      method: 'POST', headers: { ...headers(), 'Content-Type': 'application/octet-stream' },
      body: selected.file
    });
    if (!response.ok) throw new Error();
  } catch {
    if (current.transfer?.id === t.id) {
      interruptPoll();
      schedule();
    }
  } finally {
    uploading = null;
    if (current.transfer?.stage === 'ready' && current.transfer.id !== t.id) sendFile(current.transfer);
  }
}

function intro(status, heading, detail) {
  $('#badge').textContent = status;
  $('#title').textContent = heading;
  $('#subtitle').textContent = detail;
  $('#announce').textContent = heading;
}

function showQR(rows) {
  const canvas = $('canvas');
  const size = rows.length + 8;
  canvas.width = canvas.height = size * 8;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#101e37';
  rows.forEach((row, y) => [...row].forEach((bit, x) => {
    if (bit === '1') ctx.fillRect((x + 4) * 8, (y + 4) * 8, 8, 8);
  }));
}

function windowsPair(s) {
  const demo = s.phoneURL.startsWith('http://127.');
  intro(demo ? 'Local demo' : 'Ready to pair', demo ? 'Pair a second tab' : 'Connect your phone',
    demo ? 'Open the phone address in another tab on this computer.' :
    'Connect your Android phone and this PC to the same Wi-Fi network.');
  const qr = s.qr && !demo;
  panel.innerHTML = (qr ?
    '<h2>Scan to pair</h2><p>Use your phone’s camera to scan this code.</p>' +
    '<div class="qr"><canvas aria-label="Pairing QR code"></canvas></div><div class="divider">or connect manually</div>' :
    '<h2>Pair with a code</h2><p>Open this address and enter the code below.</p>') +
    '<div class="row"><div><span>Phone address</span>' +
    (demo ? '<a target="_blank" rel="noopener" href="' + s.phoneURL + '">' + s.phoneURL + '</a>' : '<b>' + s.phoneURL + '</b>') +
    '</div><button class="square" id="copyURL" title="Copy address" aria-label="Copy address">' + icon('copy') + '</button></div>' +
    '<div class="row"><div><span>Pairing code</span><b class="digits">' + s.pin.slice(0,3) + ' ' + s.pin.slice(3) +
    '</b></div><button class="square" data-act="rotate" title="New code" aria-label="New code">' + icon('refresh') + '</button></div>';
  if (qr) showQR(s.qr);
  $('#copyURL').onclick = async () => {
    try {
      await navigator.clipboard.writeText(s.phoneURL);
      message('Address copied');
    } catch { message('Select the address to copy it.'); }
  };
}

function phonePair() {
  intro('Ready to pair', 'Connect to Windows', 'Enter the six-digit pairing code shown on your PC.');
  panel.innerHTML = '<form id="pair"><label for="code">Pairing code</label>' +
    '<input type="text" id="code" maxlength="6" inputmode="numeric" pattern="[0-9]{6}" required placeholder="000000" autocomplete="one-time-code">' +
    '<button class="primary">Pair with Windows</button></form>';
  $('#pair').onsubmit = e => {
    e.preventDefault();
    act('pair', { pin: $('#code').value });
  };
}

function pending(s) {
  intro('Pairing', host ? 'Check your phone' : 'Check your PC',
    host ? 'Only approve if these digits match the ones on your phone.' :
    'If the digits match, approve the connection on Windows.');
  panel.innerHTML = '<h2>' + (host ? 'Pair with this phone?' : 'Waiting for approval') + '</h2>' +
    '<p>' + (host ? 'Request from ' + escapeHTML(s.address) : 'Keep this page open.') + '</p>' +
    '<div class="match">' + s.match + '</div>' + (host ? '<button class="primary" data-act="approve">Approve pairing</button>' : '') +
    '<button class="secondary" data-act="disconnect">' + (host ? 'Decline' : 'Cancel') + '</button>';
}

function recent(items) {
  if (!items.length) return;
  const section = document.createElement('div');
  section.className = 'recent';
  section.innerHTML = '<h3>Recent transfers</h3>' + items.slice(0, 3).map(item => {
    const sent = item.sender === role;
    const done = item.result === 'complete';
    const result = done ? (sent ? 'Sent' : (host ? 'Saved in Received' : 'Check downloads')) : item.result;
    return '<div class="entry">' + icon(sent ? 'send' : 'receive') + '<div><b dir="auto">' +
      escapeHTML(item.name) + '</b><span>' + format(item.size) + ' · ' + result + '</span></div>' +
      (done ? icon('check') : '') + '</div>';
  }).join('');
  panel.append(section);
}

function ready(s) {
  panel.innerHTML = '<button class="drop" id="choose"><span class="tile">' + icon('send') +
    '</span><strong>' + (host ? 'Drop a file here' : 'Send to Windows') + '</strong><span>' +
    (host ? 'or choose a file from your PC' : 'Select one file from your phone') +
    '</span><span class="primary">Choose file</span></button>' +
    '<p class="hint">The other device will be asked to accept.</p>';
  $('#choose').onclick = () => picker.click();
  recent(s.history);
}

function showTransfer(t) {
  const sent = t.sender === role;
  const offered = t.stage === 'offered';
  const title = offered ? (sent ? 'Waiting for acceptance' : 'Incoming file') :
    (sent ? 'Sending file' : 'Receiving file');
  $('#announce').textContent = title;
  panel.innerHTML = '<h2>' + title + '</h2><div class="file"><span class="tile">' + icon('file') +
    '</span><strong dir="auto">' + escapeHTML(t.name) + '</strong><p>' + format(t.size) + '</p></div>';
  if (offered && !sent) {
    panel.insertAdjacentHTML('beforeend', '<p class="where">' + (host ?
      'Save to the Received folder on this PC?' : 'Save with your browser’s download manager?') + '</p>' +
      '<button class="primary" id="accept">' + icon('receive') + (host ? 'Accept &amp; save' : 'Accept &amp; download') + '</button>' +
      '<button class="secondary" data-act="decline">Decline</button>');
    $('#accept').onclick = () => {
      if (host) return act('accept');
      const link = document.createElement('a');
      link.href = t.download;
      link.download = t.name;
      document.body.append(link);
      link.click();
      link.remove();
    };
  } else {
    const lost = sent && selected?.id !== t.id;
    const hint = lost ? 'Keep the original sending tab open. If you refreshed it, cancel and choose the file again.' :
      (offered ? 'Accept the file on the other device to start.' : '');
    panel.insertAdjacentHTML('beforeend', (hint ? '<p>' + hint + '</p>' : '') +
      (!offered ? '<progress max="100" aria-label="Transfer progress"></progress><div class="stats"><span></span><b></b></div>' : '') +
      '<button class="secondary" data-act="cancel">Cancel transfer</button>');
  }
}

function render(s) {
  current = s;
  const t = s.transfer;
  if (!t || selected?.id !== t.id) selected = null;
  const signature = [s.phase, s.pin, s.session, t?.id, t?.stage, s.history?.[0]?.id].join('/');
  if (view !== signature) {
    view = signature;
    $('#card').dataset.phase = s.phase;
    $('#disconnect').hidden = s.phase !== 'paired' || !!t;
    if (s.phase === 'idle') host ? windowsPair(s) : phonePair();
    if (s.phase === 'pending') pending(s);
    if (s.phase === 'paired') {
      intro('Connected', host ? 'Phone connected' : 'Windows connected',
        host ? 'Send a file or accept one from your phone.' : 'Send a file or accept one from your PC.');
      if (t) showTransfer(t);
      else {
        ready(s);
        if (s.history.length) $('#announce').textContent = s.history[0].name + ' ' + s.history[0].result;
      }
    }
  }
  if (t && t.stage !== 'offered') {
    const pct = t.size ? Math.min(99, Math.floor(t.bytes * 100 / t.size)) : 0;
    $('progress').value = pct;
    $('.stats b').textContent = pct + '%';
    $('.stats span').textContent = t.stage === 'ready' ? 'Starting…' :
      t.bytes === t.size ? 'Finishing…' : format(t.bytes) + ' · ' + format(t.bytes * 1000 / Math.max(t.elapsed, 1)) + '/s';
    if (t.stage === 'ready' && t.sender === role) sendFile(t);
  }
}

panel.onclick = e => {
  const button = e.target.closest('[data-act]');
  if (button) act(button.dataset.act);
};
window.addEventListener('dragover', e => {
  e.preventDefault();
  $('#choose')?.classList.add('over');
});
window.addEventListener('dragleave', () => $('#choose')?.classList.remove('over'));
window.addEventListener('drop', e => {
  e.preventDefault();
  $('#choose')?.classList.remove('over');
  if (e.dataTransfer.files.length > 1) return message('Send one file at a time.');
  offer(e.dataTransfer.files[0]);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    interruptPoll();
    schedule();
  }
});
if (host || key) refresh();
else if (/^\d{6}$/.test(pin)) act('pair', { pin });
else forget();
