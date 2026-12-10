const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');

const stock = process.argv.includes('--stock');
const addon = process.argv.find((arg) => arg.startsWith('--addon='))?.slice('--addon='.length);
app.disableHardwareAcceleration();
const timeout = setTimeout(() => fail(new Error('No matching offscreen frame within 20 seconds')), 20_000);

function fail(error) {
  process.stderr.write(`${error.stack || error}\n`);
  app.exit(1);
}

app.whenReady().then(async () => {
  if (addon) assert.equal(typeof require(require('node:path').resolve(addon)).PixelEngine, 'function');
  const size = 64;
  const win = new BrowserWindow({ show: false, width: size, height: size, useContentSize: true, webPreferences: { offscreen: true } });
  if (!stock) assert.equal(typeof win.webContents.setHidden, 'function', 'Expected the patched Electron runtime');
  win.webContents.on('paint', (_event, _dirty, image) => {
    const { width, height } = image.getSize();
    if (width === 0 || height === 0) return;
    const bitmap = image.toBitmap();
    const i = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
    if (bitmap[i] !== 0x33 || bitmap[i + 1] !== 0x22 || bitmap[i + 2] !== 0x11) return;
    clearTimeout(timeout);
    process.stdout.write(`offscreen bitmap ${width}x${height} (${process.platform}-${process.arch})\n`, () => app.exit(0));
  });
  await win.loadURL('data:text/html,<body style="background:%23112233"></body>');
}).catch(fail);
