import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  const home = join(folder, 'home'), tools = join(folder, 'tools'), cwd = join(folder, 'tree');
  for (const path of [home, tools, cwd]) mkdirSync(path);
  const config = createConfigService(home, vi.fn());
  try {
    const paths = prepareCodex(home, { sources: config, memory: {} });
    script(join(tools, 'pnpm'), 'echo "ran $1"; env');
    vi.stubEnv('PATH', tools + ':/usr/bin:/bin');
    vi.stubEnv('FLOW_COMPANY_SECRET', 'value-' + randomUUID());
    const result = await repositoryCommands({ codex, codexHome: paths.home, timeoutMs: 30_000 }).test('pnpm test', cwd);
    expect(result).toMatchObject({ ok: true, code: 0 });
    expect(result.output).toContain('ran test');
    expect(result.output).not.toContain('FLOW_COMPANY_SECRET');
  } finally { await config.close(); }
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
