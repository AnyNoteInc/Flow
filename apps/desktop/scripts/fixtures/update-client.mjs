import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { app, session } from 'electron';
import { releasesRepository, updateNetwork, updateService } from '../../src/updates.ts';

app.setPath('userData', __dirname);
app.enableSandbox();

// One server plays api.github.com, github.com and the storage of its files, each under a port of its own.
async function run() {
  await app.whenReady();
  const cert = readFileSync(join(__dirname, 'cert.pem'));
  const key = readFileSync(join(__dirname, 'key.pem'));
  const expected = new X509Certificate(cert).fingerprint256;
  const installer = Buffer.alloc(3_000_000, 'installer');
  const requests = [];
  const servers = [];
  const start = async (name, answer) => {
    const server = createServer({ cert, key }, (request, response) => {
      requests.push({ name, path: request.url, agent: request.headers['user-agent'], cookie: request.headers.cookie });
      answer(request, response);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
    return 'https://127.0.0.1:' + server.address().port;
  };
  let place = '';
  const files = await start('files', (_request, response) => response.writeHead(200, { 'Set-Cookie': 'track=1' }).end(installer));
  const outside = await start('outside', (_request, response) => response.writeHead(200).end(installer));
  const site = await start('site', (_request, response) => response.writeHead(302, { Location: place + '/file' }).end());
  const tag = 'pilot-v0.1.0-4';
  const name = 'Flow-0.1.0-pilot-arm64.dmg';
  const api = await start('api', (_request, response) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([{
    tag_name: tag, draft: false, prerelease: true, published_at: '2026-12-26T09:00:00Z', body: '', assets: [{
      name, size: installer.length, state: 'uploaded', digest: 'sha256:' + createHash('sha256').update(installer).digest('hex'),
      browser_download_url: [site, releasesRepository, 'releases/download', tag, name].join('/') }],
  }])));
  const origin = { api, site, files: [files] };
  const partition = session.fromPartition('flow-updates', { cache: false });
  partition.setCertificateVerifyProc((request, verify) => {
    verify(request.hostname === '127.0.0.1' && new X509Certificate(request.certificate.data).fingerprint256 === expected ? 0 : -2);
  });
  const folder = join(__dirname, 'updates');
  const service = updateService({
    version: '0.1.0', build: '3', platform: 'darwin', arch: 'arm64', folder, origin, network: updateNetwork(partition, origin),
    settings: () => ({ channel: 'pilot', check: true, download: false }),
    changed() {}, found() {}, log() {}, async install() {}, async openPage() {},
  });
  const status = () => service.handlers['updates.status']();
  const fetched = async () => {
    service.handlers['updates.download']();
    while (status().state === 'downloading') await new Promise(resolve => setTimeout(resolve, 20));
    return status();
  };
  try {
    assert.equal((await service.handlers['updates.check']()).latest.build, 4);
    place = outside;
    assert.equal((await fetched()).failure, 'offline');
    assert.ok(!requests.some(({ name }) => name === 'outside'), 'A redirect left GitHub');
    place = files;
    assert.equal((await fetched()).state, 'ready');
    assert.deepEqual(readFileSync(join(folder, tag + '.dmg')), installer);
    assert.ok(!existsSync(join(folder, tag + '.dmg.part')));
    assert.ok(requests.every(({ agent, cookie }) => agent === 'flow-updates' && !cookie), 'A request says more than it has to');
    assert.equal((await partition.cookies.get({})).length, 0);
    console.log('Release found, installer downloaded through the redirect and checked, a redirect outside GitHub blocked');
  } finally {
    await service.close();
    for (const server of servers) { server.close(); server.closeAllConnections(); }
  }
}
run().then(() => app.quit(), error => { console.error(error); app.exit(1); });
