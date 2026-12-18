import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { app } from 'electron';
import { autoUpdater } from 'electron-updater';
import { updates } from '../../src/updates.ts';

app.setPath('userData', __dirname);
app.enableSandbox();

async function run() {
  await app.whenReady();
  const cert = readFileSync(join(__dirname, 'cert.pem'));
  const key = readFileSync(join(__dirname, 'key.pem'));
  const expected = new X509Certificate(cert).fingerprint256;
  autoUpdater.netSession.setCertificateVerifyProc((request, verify) => {
    const trusted = request.hostname === '127.0.0.1' && new X509Certificate(request.certificate.data).fingerprint256 === expected;
    verify(trusted ? 0 : -2);
  });
  autoUpdater.forceDevUpdateConfig = true;
  const requests = [];
  const server = createServer({ cert, key }, (request, response) => {
    const path = request.url.split('?')[0];
    requests.push(path);
    if (path.startsWith('/flow/stable/')) {
      response.writeHead(302, { Location: '/flow/pilot/unexpected' }).end();
    } else if (/^\/flow\/pilot\/latest(?:-mac|-linux)?\.yml$/.test(path)) {
      response.writeHead(200, { 'Content-Type': 'application/yaml' }).end(JSON.stringify({
        version: '99.0.0', files: [{ url: 'Flow-test.zip', sha512: 'test' }], path: 'Flow-test.zip', sha512: 'test',
      }));
    } else response.writeHead(403).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    let channel = 'pilot';
    const handlers = updates('0.1.0', 'https://127.0.0.1:' + server.address().port + '/flow/', () => channel);
    const update = await handlers['updates.check']();
    assert.equal(update.availableVersion, '99.0.0');
    assert.equal(autoUpdater.autoDownload, false);
    assert.equal(autoUpdater.autoInstallOnAppQuit, false);
    channel = 'stable';
    await assert.rejects(handlers['updates.check']());
    assert.ok(requests.some(path => path.startsWith('/flow/stable/')));
    assert.ok(requests.every(path => path.endsWith('.yml')));
    console.log('HTTPS update check passed, no binaries downloaded, redirect outside the selected channel blocked');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
run().then(() => app.quit(), error => { console.error(error.message); app.exit(1); });
