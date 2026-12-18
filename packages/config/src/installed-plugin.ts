import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { computerPluginName, desktopBundles, type ComputerPluginName } from '@flow/shared';

export const desktopRequirement = '=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "com.openai.codex"';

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

export function verifiedComputerPlugin(codex: string): ComputerPluginName | undefined {
  if (process.platform !== 'darwin') return;
  try {
    const root = exactChild(codex, '.tmp/bundled-marketplaces/openai-bundled');
    const marker = ordinaryFile(join(root, '.flow-catalog')).toString('utf8');
    const name = computerPluginName.parse(marker);
    const file = exactChild(root, '.agents/plugins/marketplace.json');
    const expected = { name: 'openai-bundled', plugins: [catalogEntry(name)] };
    if (!isDeepStrictEqual(JSON.parse(ordinaryFile(file).toString('utf8')), expected)) return;
    const copy = exactChild(root, 'plugins/' + name);
    const cache = exactChild(codex, 'plugins/cache/openai-bundled/' + name);
    const versions = readdirSync(directory(cache));
    const version = versions[0];
    if (versions.length !== 1 || !version) return;
    for (const bundle of desktopBundles) {
      try {
        if (realpathSync(bundle) !== bundle) continue;
        const source = exactChild(bundle, 'Contents/Resources/plugins/openai-bundled/plugins/' + name);
        const descriptor = JSON.parse(ordinaryFile(exactChild(source, '.codex-plugin/plugin.json')).toString('utf8'));
        if (descriptor.name !== name || descriptor.version !== version) continue;
        execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--requirement=' + desktopRequirement, bundle],
          { timeout: 15_000, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });
        if (samePluginTree(source, copy) && samePluginTree(source, join(cache, version))) return name;
      } catch { /* Try the other approved desktop application. */ }
    }
  } catch { /* Missing or unverifiable registration. Never activate it. */ }
}
