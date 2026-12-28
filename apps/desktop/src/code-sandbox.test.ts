import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { codeEnvironment, codeFiles, codeProfileArguments } from '@flow/config';

const codex = join(import.meta.dirname, '..', 'vendor', 'codex', 'bin', 'codex');
// S6-15, S8-15: the file rules of a chat about code, in the sandbox of the pinned Codex.
it.skipIf(process.platform !== 'darwin' || !existsSync(codex))('keeps a program in its working copy: no other file, no network', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-sandbox-')));
  const outside = join(import.meta.dirname, '..', '.turbo', 'sandbox-' + randomUUID());
  mkdirSync(outside, { recursive: true });
  const server = createServer(socket => socket.end());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  // The shared temporary folders are read by programs outside the sandbox: a cache planted there would run.
  const planted = join('/tmp', 'flow-' + randomUUID());
  try {
    const state = join(home, 'state', 'codex'), cwd = mkdtempSync(join(home, 'tree-')), temp = mkdtempSync(join(home, 'temp-'));
    mkdirSync(state, { recursive: true });
    // More neighbours than the sandbox takes rules: each stays closed, and the program still starts.
    for (let i = 0; i < 2000; i++) writeFileSync(join(home, 'near-' + i), 'near');
    const script = 'echo in > inside.txt && echo inside-ok; cat "' + home + '/near-1999" 2>/dev/null || echo near-denied; ' +
      '(echo out > ' + outside + '/x.txt && echo outside-written) 2>/dev/null || echo outside-denied; ' +
      '(nc -z -w 2 127.0.0.1 ' + port + ' && echo network-open) 2>/dev/null || echo network-closed; ' +
      '(echo x > ' + planted + ' && echo shared-written) 2>/dev/null || echo shared-denied; echo "$TMPDIR"; echo x > "$TMPDIR/own" && echo own-ok';
    const path = '/usr/bin:/bin';
    const profile = codeProfileArguments(codeFiles({ home, allow: [cwd], temp, path }));
    const { stdout, stderr } = spawnSync(codex, ['sandbox', '-c', 'shell_environment_policy.inherit="all"', ...profile, '-C', cwd, '--', '/bin/sh', '-c', script],
      { cwd, encoding: 'utf8', timeout: 30_000, env: { PATH: path, HOME: homedir(), ...codeEnvironment(temp), CODEX_HOME: state } });
    for (const part of ['inside-ok', 'near-denied', 'outside-denied', 'network-closed', 'shared-denied', temp, 'own-ok']) expect(stdout, stderr).toContain(part);
    expect(existsSync(planted)).toBe(false);
    expect(existsSync(join(outside, 'x.txt'))).toBe(false);
  } finally {
    server.close();
    for (const folder of [outside, home]) rmSync(folder, { recursive: true, force: true });
  }
}, 40_000);
