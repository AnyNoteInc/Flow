import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { desktopBundles, type ComputerPluginName } from '@flow/shared';
import { catalogEntry, desktopRequirement, installedCache, verifiedComputerPlugin } from '@flow/config';
import { CodexError, marketplaceRoot } from '@flow/codex-client';

const entry = z.object({
  name: z.string(), source: z.object({ source: z.string(), path: z.string() }).optional(),
  policy: z.object({ installation: z.string(), authentication: z.string() }).optional(),
});
const market = z.object({ name: z.literal('openai-bundled'), plugins: z.array(z.unknown()) });
const manifest = z.object({ name: z.string(), version: z.string().min(1) });
const codesign = promisify(execFile);

export async function signedCatalog() {
  if (process.platform !== 'darwin') throw new CodexError('unauthorized');
  for (const bundle of desktopBundles) {
    try {
      if (await realpath(bundle) !== bundle) continue;
      await codesign('/usr/bin/codesign', ['--verify', '--strict', '--requirement=' + desktopRequirement, bundle], {
        timeout: 35_000, env: { PATH: '/usr/bin:/bin' },
      });
      const root = join(bundle, 'Contents/Resources/plugins/openai-bundled');
      const path = join(root, '.agents/plugins/marketplace.json');
      if (await realpath(path) !== path) continue;
      const catalog = market.parse(JSON.parse(await readFile(path, 'utf8')));
      for (const name of ['unified-computer-use', 'computer-use'] as const) {
        const item = catalog.plugins.map(plugin => entry.safeParse(plugin)).find(result =>
          result.success && result.data.name === name)?.data;
        if (item?.source?.source !== 'local' || item.source.path !== './plugins/' + name ||
            item.policy?.installation !== 'AVAILABLE' || item.policy.authentication !== 'ON_INSTALL') continue;
        const folder = join(root, 'plugins', name);
        const file = join(folder, '.codex-plugin/plugin.json');
        if (await realpath(file) !== file) continue;
        const descriptor = manifest.parse(JSON.parse(await readFile(file, 'utf8')));
        if (descriptor.name === name) return { folder, name };
      }
    } catch {
      // The other supported bundle may still provide a signed catalog.
    }
  }
  throw new CodexError('unauthorized');
}

const marker = '.flow-catalog';

export async function assertOwnedCatalog(root: string) {
  try {
    const entry = await lstat(root);
    if (!entry.isDirectory()) throw new CodexError('unauthorized');
    const path = join(root, marker);
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > 64 ||
        !['unified-computer-use', 'computer-use'].includes(await readFile(path, 'utf8'))) {
      throw new CodexError('unauthorized');
    }
  } catch { throw new CodexError('unauthorized'); }
}

// Called only by the user-initiated installer. Never write into the desktop app,
// its plugin cache, or the user's own Codex configuration.
export async function prepareComputerCatalog(home: string): Promise<ComputerPluginName> {
  const { folder, name } = await signedCatalog();
  const root = marketplaceRoot(home);
  const parent = dirname(root);
  for (const path of [dirname(dirname(home)), dirname(home), home, dirname(parent), parent]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) throw new CodexError('unauthorized');
  }
  const existing = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) await assertOwnedCatalog(root);

  const stage = await mkdtemp(join(parent, '.flow-staging-'));
  try {
    await mkdir(join(stage, '.agents/plugins'), { mode: 0o700, recursive: true });
    await writeFile(join(stage, marker), name, { flag: 'wx', mode: 0o600 });
    await writeFile(join(stage, '.agents/plugins/marketplace.json'), JSON.stringify({
      name: 'openai-bundled', plugins: [catalogEntry(name)],
    }), { flag: 'wx', mode: 0o600 });
    await cp(folder, join(stage, 'plugins', name), {
      recursive: true, force: false, errorOnExist: true,
      filter: async path => {
        const stats = await lstat(path);
        if (!stats.isDirectory() && !stats.isFile()) throw new CodexError('unauthorized');
        return true;
      },
    });
    const cache = installedCache(home);
    const cached = await lstat(cache).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (cached && !verifiedComputerPlugin(home)) {
      if (!cached.isDirectory() || await realpath(cache) !== installedCache(await realpath(home))) {
        throw new CodexError('unauthorized');
      }
      // Set aside untrusted bytes. Never load them or overwrite the original.
      await rename(cache, stage + '-quarantined-cache');
    }
    const backup = stage + '-previous';
    if (existing) await rename(root, backup);
    try { await rename(stage, root); } catch (error) {
      if (existing) await rename(backup, root);
      throw error;
    }
    // Retain an earlier catalog for diagnosis if a user requested a repair.
    return name;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
