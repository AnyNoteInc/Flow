import { createRequire } from 'node:module';
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const manifest = require.resolve('better-sqlite3/package.json');
const source = dirname(manifest);

// Development uses the portable Node-API binding shipped by better-sqlite3.
// Build releases against Electron headers in a private copy, leaving Node tests untouched.
export async function installSqlite(fromSource = false, destination = 'dist/better_sqlite3.node', arch = process.arch) {
  if (!fromSource) {
    const platform = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime
      ? 'linuxmusl' : process.platform;
    await copyFile(join(source, 'prebuilds', platform + '-' + arch + '.node'), destination);
    return;
  }
  const { rebuild } = await import('@electron/rebuild');
  const folder = await mkdtemp(join(tmpdir(), 'flow-sqlite-'));
  try {
    const modules = join(folder, 'node_modules');
    const sqlite = join(modules, 'better-sqlite3');
    await mkdir(sqlite, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({
      private: true, dependencies: { 'better-sqlite3': require(manifest).version },
    }));
    for (const file of ['binding.gyp', 'package.json', 'deps', 'lib', 'src']) {
      await cp(join(source, file), join(sqlite, file), { recursive: true });
    }
    const addon = createRequire(manifest).resolve('node-addon-api/package.json');
    await cp(dirname(addon), join(modules, 'node-addon-api'), { recursive: true });
    await rebuild({
      buildPath: folder, arch,
      electronVersion: require('electron/package.json').version,
      onlyModules: ['better-sqlite3'],
      buildFromSource: true,
      force: true,
    });
    await copyFile(join(sqlite, 'build/Release/better_sqlite3.node'), destination);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
