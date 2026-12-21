import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConfigService, prepareCodex } from '@flow/config';
import { repositoryCommands } from './repo-commands';
import { loginPath } from './tool-path';

let folder: string;
beforeEach(() => { folder = realpathSync(mkdtempSync(join(tmpdir(), 'flow-commands-'))); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); vi.unstubAllEnvs(); });
const script = (path: string, text: string) => { writeFileSync(path, '#!/bin/sh\n' + text + '\n'); chmodSync(path, 0o755); return path; };

const codex = join(import.meta.dirname, '..', 'vendor', 'codex', 'bin', 'codex');
it.skipIf(process.platform !== 'darwin' || !existsSync(codex))('finds the build tools of the person in the sandbox, under the profile Codex runs with', async () => {
  const home = join(folder, 'home'), tools = join(folder, 'tools'), cwd = join(folder, 'tree'), temp = join(folder, 'temp');
  for (const path of [home, tools, cwd, temp]) mkdirSync(path);
  const config = createConfigService(home, vi.fn());
  try {
    const paths = prepareCodex(home, { sources: config, memory: {} });
    vi.stubEnv('PATH', tools + ':/usr/bin:/bin');
    vi.stubEnv('FLOW_COMPANY_SECRET', 'value-' + randomUUID());
    // S6-15: what the app and other repositories hold is closed to the tests; their own clone is readable.
    const [own, other] = ['checkout', 'billing'].map(id => join(home, 'workspace', 'repos', id)) as [string, string];
    for (const path of [own, other]) { mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'note'), 'note-of-' + path.split('/').at(-1)); }
    script(join(tools, 'pnpm'), 'echo "ran $1"; env; cat ' + join(own, 'note') + ' ' + join(other, 'note') + ' ' + join(paths.home, 'config.toml') +
      '; echo x > ' + join(own, 'note') + '; echo done');
    const result = await repositoryCommands({ codex, codexHome: paths.home, timeoutMs: 30_000 }).test('pnpm test', cwd, { repository: own, temp });
    expect(result).toMatchObject({ ok: true, code: 0 });
    expect(result.output).toContain('ran test');
    expect(result.output).not.toContain('FLOW_COMPANY_SECRET');
    expect(result.output).toContain('note-of-checkout');
    expect(result.output).not.toMatch(/note-of-billing|shell_environment_policy/);
    expect(readFileSync(join(own, 'note'), 'utf8')).toBe('note-of-checkout');
  } finally { await config.close(); }
}, 40_000); // It starts the real Codex binary: a busy computer takes longer than the usual 5 s.

it.skipIf(process.platform === 'win32')('gives setup a temporary folder of its own and leaves nothing running behind', async () => {
  const cwd = join(folder, 'tree'), pid = join(folder, 'pid');
  mkdirSync(cwd);
  script(join(folder, 'pnpm'), 'echo "temp $TMPDIR"; ls -d "$TMPDIR"; (while :; do sleep 0.1; done) >/dev/null 2>&1 & echo $! > ' + pid);
  vi.stubEnv('PATH', folder + ':/usr/bin:/bin');
  const result = await repositoryCommands({ codex: '', codexHome: join(folder, 'state', 'codex'), timeoutMs: 10_000 }).setup('pnpm install', cwd);
  expect(result.ok).toBe(true);
  const temp = /^temp (.+)$/m.exec(result.output)![1]!;
  expect(temp.startsWith(join(folder, 'state', 'temp'))).toBe(true);
  expect(existsSync(temp)).toBe(false);
  const left = Number(readFileSync(pid, 'utf8'));
  await vi.waitFor(() => expect(() => process.kill(left, 0)).toThrow(), 2000);
});

it.skipIf(process.platform === 'win32')('takes only PATH from the login shell, whatever its profile prints', async () => {
  const path = '/usr/bin:/bin:/usr/sbin:/sbin';
  const shell = script(join(folder, 'shell'), 'echo "Welcome"; PATH="/opt/tools/bin:relative:$PATH:/opt/tools/bin"; [ "$1" = "-ilc" ] && eval "$2"; echo; echo bye');
  await expect(loginPath({ path, shell })).resolves.toBe('/opt/tools/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  await expect(loginPath({ path: '/Users/me/.nvm/bin:' + path, shell })).resolves.toBeUndefined();
  await expect(loginPath({ path, shell: 'zsh' })).resolves.toBeUndefined();
  await expect(loginPath({ path, shell: script(join(folder, 'broken'), 'exit 1') })).resolves.toBeUndefined();
  await expect(loginPath({ path, shell: script(join(folder, 'slow'), 'exec sleep 20'), timeoutMs: 200 })).resolves.toBeUndefined();
});
