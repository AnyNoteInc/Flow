// Integration test for the production updater module. Everything is confined
// to an ephemeral profile and a loopback HTTPS server, with a pinned test cert.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';

const directory = await mkdtemp(join(tmpdir(), 'flow-update-test-'));
try {
  const entry = join(directory, 'test.cjs');
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')],
    { stdio: 'ignore' });
  await build({
    entryPoints: ['scripts/fixtures/update-client.mjs'], outfile: entry,
    bundle: true, platform: 'node', target: 'es2023', format: 'cjs', external: ['electron'],
  });
  const electron = createRequire(import.meta.url)('electron');
  execFileSync(electron, [entry], { stdio: 'inherit', cwd: directory, timeout: 45_000,
    env: { ...process.env, HOME: directory, USERPROFILE: directory } });
} finally {
  await rm(directory, { force: true, recursive: true, maxRetries: 3 });
}
