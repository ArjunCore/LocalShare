'use strict';

const fs = require('node:fs');
const path = require('node:path');

function truncate(text, limit) {
  let result = '';
  for (const ch of text) {
    if (Buffer.byteLength(result + ch) > limit) break;
    result += ch;
  }
  return result;
}

function safeName(input) {
  // Normalize before stripping separators, controls, bidi overrides and NTFS stream syntax.
  const leaf = input.toWellFormed().normalize('NFKC').split(/[\\/]/).pop();
  let name = leaf.replace(/[<>:"|?*\p{Cc}\p{Cf}]/gu, '_')
    .replace(/^[.\s]+|[.\s]+$/gu, '') || 'file';
  if (/^(con(in\$|out\$)?|prn|aux|nul|com\d|lpt\d|clock\$)\s*(\.|$)/i.test(name)) {
    name = '_' + name;
  }
  const ext = path.extname(name);
  const tail = Buffer.byteLength(ext) <= 32 ? ext : '';
  return truncate(name.slice(0, name.length - tail.length), 120 - Buffer.byteLength(tail))
    .replace(/[.\s]+$/gu, '') + tail;
}

function disposition(name) {
  const fallback = name.replace(/[^\x20-\x7e]|%/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
  return 'attachment; filename="' + fallback + '"; filename*=UTF-8\'\'' + encoded;
}

// Reserve an unused name exclusively, then replace our empty reservation with
// the completed file on the same volume. The receive directory is PC-controlled.
function publish(temp, folder, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 10000; i++) {
    const candidate = i ? base + ' (' + i + ')' + ext : name;
    const destination = path.join(folder, candidate);
    let fd;
    try {
      fd = fs.openSync(destination, 'wx', 0o600);
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    fs.closeSync(fd);
    try {
      fs.renameSync(temp, destination);
      return candidate;
    } catch (err) {
      fs.unlinkSync(destination);
      throw err;
    }
  }
  throw new Error('Too many filename collisions');
}

module.exports = { safeName, disposition, publish };
