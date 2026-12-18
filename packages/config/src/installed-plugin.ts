import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { computerPluginName, desktopBundles, type ComputerPluginName } from '@flow/shared';

const desktopRequirement = '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
  ' and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "com.openai.codex"';

// Both staging and cache validation must test the external requirement (-R).
export function desktopSignatureArgs(bundle: string) {
  return ['--verify', '--strict', '--test-requirement', desktopRequirement, bundle];
}

function ordinaryFile(path: string) {
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.nlink !== 1) throw new Error('Недопустимый файл плагина.');
  return readFileSync(path);
}

function directory(path: string) {
  if (!lstatSync(path).isDirectory()) throw new Error('Недопустимая папка плагина.');
  return path;
}

// The active cache must be an exact copy of a trusted source, including the
// launch descriptor. Do not follow links or tolerate extra executable files.
export function samePluginTree(source: string, copy: string): boolean {
  try {
    const names = readdirSync(directory(source)).sort();
    if (!isDeepStrictEqual(names, readdirSync(directory(copy)).sort())) return false;
    return names.every(name => {
      const a = join(source, name);
      const b = join(copy, name);
      return lstatSync(a).isDirectory() ? samePluginTree(a, b) : ordinaryFile(a).equals(ordinaryFile(b));
    });
  } catch { return false; }
}

export function catalogRoot(codex: string) {
  return join(codex, '.tmp/bundled-marketplaces/openai-bundled');
}
export function installedCache(codex: string) {
  return join(codex, 'plugins/cache/openai-bundled');
}

function exactChild(root: string, relative: string) {
  const file = join(root, relative);
  if (realpathSync(file) !== join(realpathSync(root), relative)) throw new Error('Неожиданная ссылка.');
  return file;
}

export function catalogEntry(name: ComputerPluginName) {
  return { name, source: { source: 'local', path: './plugins/' + name },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } };
}

function verifyComputerFiles(codex: string, prepared: boolean): ComputerPluginName | undefined {
  if (process.platform !== 'darwin') return;
  try {
    const root = exactChild(codex, '.tmp/bundled-marketplaces/openai-bundled');
    const marker = ordinaryFile(join(root, '.flow-catalog')).toString('utf8');
    const name = computerPluginName.parse(marker);
    const file = exactChild(root, '.agents/plugins/marketplace.json');
    const expected = { name: 'openai-bundled', plugins: [catalogEntry(name)] };
    if (!isDeepStrictEqual(JSON.parse(ordinaryFile(file).toString('utf8')), expected)) return;
    const copy = exactChild(root, 'plugins/' + name);
    for (const parent of ['plugins', 'plugins/cache']) {
      const entry = lstatSync(join(codex, parent), { throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) return;
    }
    const uninstalled = prepared && !lstatSync(installedCache(codex), { throwIfNoEntry: false });
    let cache: string | undefined;
    let version: string | undefined;
    if (!uninstalled) {
      cache = exactChild(codex, 'plugins/cache/openai-bundled/' + name);
      const versions = readdirSync(directory(cache));
      version = versions[0];
      if (versions.length !== 1 || !version) return;
    }
    for (const bundle of desktopBundles) {
      try {
        if (realpathSync(bundle) !== bundle) continue;
        const source = exactChild(bundle, 'Contents/Resources/plugins/openai-bundled/plugins/' + name);
        const descriptor = JSON.parse(ordinaryFile(exactChild(source, '.codex-plugin/plugin.json')).toString('utf8'));
        if (descriptor.name !== name || !descriptor.version || (version && descriptor.version !== version)) continue;
        execFileSync('/usr/bin/codesign', desktopSignatureArgs(bundle),
          { timeout: 15_000, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
        if (samePluginTree(source, copy) && (uninstalled || (cache && version && samePluginTree(source, join(cache, version))))) return name;
      } catch { /* Try the other approved desktop application. */ }
    }
  } catch { /* Missing or unverifiable registration. Never activate it. */ }
}

export function verifiedComputerPlugin(codex: string) {
  return verifyComputerFiles(codex, false);
}

// The only cache-free exception is for a user-requested install, immediately
// after verifying and staging the marketplace from the signed application.
export function verifiedComputerCatalog(codex: string) {
  return verifyComputerFiles(codex, true);
}
