import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { launchAgentPlist, launchctl, type Exec } from '../src/index.js';

const exec: Exec = (command, args) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  const out: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
  child.on('error', reject);
  child.on('close', code => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8') }));
});

it('unloads quietly when nothing is loaded and fails loudly when bootstrap fails', async () => {
  const calls: string[][] = [];
  const fake: Exec = async (_command, args) => { calls.push(args); return { code: args[0] === 'bootstrap' ? 5 : 113, stdout: '' }; };
  const control = launchctl(fake, 501);
  await control.bootout('app.flow.local');
  await expect(control.bootstrap('app.flow.local', '/x.plist')).rejects.toThrow('bootstrap failed');
  expect(calls).toEqual([['bootout', 'gui/501/app.flow.local'], ['bootout', 'gui/501/app.flow.local'], ['bootstrap', 'gui/501', '/x.plist']]);
});

// A real user agent in the GUI domain: FLOW_LAUNCHD_IT=1 after `pnpm --filter @flow/local-host run bundle`.
// Lima and the keychain helper are stand-ins, so no VM starts and no keychain item is touched.
describe.skipIf(process.platform !== 'darwin' || process.env.FLOW_LAUNCHD_IT !== '1')('launchd (S6-03)', () => {
  it('starts flow-local as a user agent that answers on its socket, and removes it', async () => {
    const bundle = join(import.meta.dirname, '..', 'dist', 'bundle', 'flow-local.cjs');
    expect(existsSync(bundle)).toBe(true);
    const home = mkdtempSync(join(tmpdir(), 'flow-launchd-'));
    const local = join(home, 'state', 'local');
    mkdirSync(local, { recursive: true, mode: 0o700 });
    const stub = join(home, 'stub.sh');
    writeFileSync(stub, '#!/bin/sh\nexit 0\n');
    chmodSync(stub, 0o755);
    const digest = 'sha512:' + 'a'.repeat(128);
    writeFileSync(join(local, 'spec.json'), JSON.stringify({
      version: '0.6.0', pins: 'b'.repeat(64), server: 'https://127.0.0.1:18788/', guestPort: 8788, provision: [],
      images: { aarch64: { location: 'https://cloud.example/a.qcow2', digest }, x86_64: { location: 'https://cloud.example/b.qcow2', digest } },
    }));
    const label = 'app.flow.local.test-' + process.pid;
    const plist = join(local, label + '.plist');
    writeFileSync(plist, launchAgentPlist({ label, program: process.execPath, args: [bundle], log: join(home, 'flow-local.log'),
      env: { FLOW_HOME: home, FLOW_LOCAL_LIMACTL: stub, FLOW_LOCAL_KEYCHAIN: stub } }));
    const control = launchctl(exec);
    await control.bootstrap(label, plist);
    try {
      expect(await control.loaded(label)).toBe(true);
      const socket = join(local, 'host.sock');
      for (let i = 0; i < 100 && !existsSync(socket); i += 1) await new Promise(resolve => setTimeout(resolve, 100));
      const reply = await new Promise<string>((resolve, reject) => {
        const conn = connect(socket);
        conn.setEncoding('utf8');
        let data = '';
        conn.on('data', (chunk: string) => { data += chunk; if (data.includes('\n')) { conn.destroy(); resolve(data); } });
        conn.on('error', reject);
        conn.write(JSON.stringify({ type: 'hello', id: crypto.randomUUID(), protocol: 1, app: '0.6.0' }) + '\n');
      });
      expect(JSON.parse(reply)).toMatchObject({ type: 'hello', version: '0.6.0' });
    } finally {
      await control.bootout(label);
    }
    // launchd tears the job down asynchronously after bootout.
    for (let i = 0; i < 50 && (await control.loaded(label)); i += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(await control.loaded(label)).toBe(false);
    for (let i = 0; i < 50 && existsSync(join(local, 'host.sock')); i += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(join(local, 'host.sock'))).toBe(false);
  }, 30_000);
});
