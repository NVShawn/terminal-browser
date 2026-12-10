const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');

if (process.type === 'browser') {
  const { app } = require('electron');
  setTimeout(() => app.exit(1), 15_000);
} else {
  const executable = process.argv[2];
  if (!executable) throw new Error('Provide an Electron executable');
  const browser = spawn(executable, [__filename, '--remote-debugging-pipe'], {
    stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let received = '';
  let passed = false;
  const timeout = setTimeout(() => browser.kill(), 10_000);
  browser.once('exit', () => {
    clearTimeout(timeout);
    if (!passed) process.exitCode = 1;
  });
  browser.stdio[3].on('error', (error) => {
    process.stderr.write(`CDP pipe write failed: ${error.message}\n`);
    browser.kill();
  });
  browser.stdio[4].setEncoding('utf8');
  browser.stdio[4].on('data', (chunk) => {
    received += chunk;
    while (received.includes('\0')) {
      const end = received.indexOf('\0');
      const response = JSON.parse(received.slice(0, end));
      received = received.slice(end + 1);
      if (response.id !== 1) continue;
      assert.equal(typeof response.result?.protocolVersion, 'string');
      passed = true;
      console.log(`Private DevTools pipe ${response.result.protocolVersion}`);
      browser.kill();
      break;
    }
  });
  browser.stdio[3].write('{"id":1,"method":"Browser.getVersion"}\0');
}
