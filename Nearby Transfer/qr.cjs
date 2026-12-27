'use strict';

const path = require('node:path');

// Optional encoder already bundled with some Node/npm installations.
function makeQR(url) {
  const vendor = path.join(path.dirname(process.execPath), 'node_modules', 'npm',
    'node_modules', 'qrcode-terminal', 'vendor', 'QRCode');
  try {
    const QRCode = require(vendor);
    const levels = require(path.join(vendor, 'QRErrorCorrectLevel'));
    const code = new QRCode(-1, levels.M);
    code.addData(url);
    code.make();
    return code.modules.map(row => row.map(Number).join(''));
  } catch {
    return null; // The address and PIN work without npm.
  }
}

module.exports = { makeQR };
