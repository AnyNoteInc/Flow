// Boot a hardened macOS build without attaching a debugger or accessing a real Flow home.
import assert from 'node:assert/strict';
import { verifyMacRuntime, verifyMacSignature } from './verify-release.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

if (process.platform !== 'darwin') throw new Error('Use a Mac to smoke test the macOS build');
const folder = process.arch === 'arm64' ? 'mac-arm64' : 'mac';
// --pilot checks the unsigned pilot build. It creates items in the login keychain, so run it on a CI computer.
const pilot = process.argv.includes('--pilot');
const app = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) || join('release', folder, 'Поток.app'));
const executable = join(app, 'Contents/MacOS/Поток');
await access(executable);
await verifyMacRuntime(app, pilot);
if (!pilot) try { verifyMacSignature(app); } catch (cause) {
  throw new Error('A Developer ID signature is required to launch the hardened release. Use e2e for local checks.', { cause });
}
// The bundled Node loads the native modules of n8n only when all of them carry the signature of this app.
const n8n = join(app, 'Contents/Resources/n8n');
const engine = await access(n8n).then(() => true, () => false);
if (engine) {
  execFileSync(join(n8n, 'node'), ['-e', "require('sqlite3'); require('isolated-vm')"], { cwd: n8n, stdio: 'inherit', timeout: 60_000 });
}
const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-app-test-'));
const logs = join(home, 'logs/sessions');
const env = { ...process.env, FLOW_HOME: home };
for (const name of ['FLOW_CODEX_MODE', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'OPENAI_API_KEY', 'CODEX_API_KEY']) delete env[name];
const child = spawn(executable, [], { cwd: home, stdio: 'ignore', env });
const exited = once(child, 'exit');
let file;
async function events() {
  const files = await readdir(logs).catch(() => []);
  file ??= files.find(name => name.endsWith('.jsonl'));
  if (!file) return [];
  const contents = await readFile(join(logs, file), 'utf8');
  return contents.split('\n').slice(0, -1).map(line => JSON.parse(line).event);
}
try {
  const end = Date.now() + (engine ? 120_000 : 45_000);
  const expected = ['core.start', 'storage.ready', 'gateway.ready', 'window.ready', 'codex.ready', ...engine ? ['engine.ready'] : []];
  let found = [];
  while (Date.now() < end) {
    found = await events();
    if (found.includes('core.failed') || child.exitCode !== null || child.signalCode !== null) break;
    if (expected.every(event => found.includes(event))) break;
    await wait(150);
  }
  console.log('Release lifecycle:', found.join(', '));
  for (const event of expected) {
    assert.ok(found.includes(event), 'Missing event ' + event);
  }
  for (const name of ['AGENTS.md', 'flow.db', 'state/runtime.db', 'state/codex/config.toml']) await access(join(home, name));
  await assert.rejects(access(join(home, 'state/codex/auth.json')));
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    const script = 'import AppKit; if let target = NSRunningApplication(processIdentifier: ' + child.pid + ') { target.terminate() }';
    execFileSync('swift', ['-e', script], { stdio: 'ignore', timeout: 20_000 });
    const timer = setTimeout(() => child.kill('SIGKILL'), 12_000);
    await exited;
    clearTimeout(timer);
  }
  const stopped = await events();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
  if (stopped.includes('window.ready') && !stopped.includes('core.failed')) assert.ok(stopped.includes('core.stop'), 'Missing clean shutdown');
}
