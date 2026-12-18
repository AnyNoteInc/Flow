import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { create } from 'tar';
import { extensionFiles, validateExtensions } from '../src/extensions.ts';

const require = createRequire(import.meta.url);
const { values } = parseArgs({
  options: { pack: { type: 'boolean' }, platform: { type: 'string' }, out: { type: 'string' }, refresh: { type: 'boolean' } },
});
const platform = process.platform + '-' + process.arch;
const { node, n8n } = JSON.parse(await readFile('../../versions.json', 'utf8'));
if (values.platform && values.platform !== platform) throw new Error('Build the component on the target platform');
if (process.versions.node.split('.')[0] !== node) throw new Error('Use Node ' + node + ' to build n8n');
const lock = await readFile('runtime/npm-lock.json', 'utf8');
const { packages } = JSON.parse(lock);
if (packages[''].dependencies.n8n !== n8n) throw new Error('Regenerate the n8n lock after reviewing versions.json');
for (const [name, entry] of Object.entries(packages)) {
  if (name && (!entry.integrity?.startsWith('sha512-') || !entry.resolved.startsWith('https://registry.npmjs.org/'))) {
    throw new Error('Unpinned dependency in runtime lock: ' + name);
  }
}
const fingerprint = createHash('sha256').update(lock + platform + process.version).digest('hex');
const folder = resolve('.turbo/runtime');
const binary = process.platform === 'win32' ? 'node.exe' : 'node';
const cached = await readFile(join(folder, 'fingerprint'), 'utf8').catch(() => '');
if (cached !== fingerprint || values.refresh) {
  await mkdir('.turbo', { recursive: true });
  const stage = await mkdtemp(resolve('.turbo/n8n-'));
  try {
    await Promise.all([
      writeFile(join(stage, 'package.json'), JSON.stringify({ name: 'flow-n8n', private: true, ...packages[''] })),
      writeFile(join(stage, 'package-lock.json'), lock),
      copyFile(process.execPath, join(stage, binary)),
    ]);
    const run = (file, args, cwd = stage) => execFileSync(file, args, {
      cwd, stdio: 'inherit', windowsHide: true, shell: process.platform === 'win32' && file === 'npm',
      env: { ...process.env, SCARF_ANALYTICS: 'false', DO_NOT_TRACK: '1' },
    });
    // Only the local node-gyp tool is allowed to build native bindings. Integration
    // dependencies never run postinstall or download additional executables.
    run('npm', ['ci', '--ignore-scripts', '--legacy-peer-deps', '--no-fund', '--no-audit', '--loglevel=error']);
    const rebuild = name => run(process.execPath, [
      require.resolve('node-gyp/bin/node-gyp.js'), 'rebuild', '--jobs=4', '--loglevel=error',
    ], join(stage, 'node_modules', name));
    rebuild('sqlite3');
    try { execFileSync(process.execPath, ['-e', "require('isolated-vm')"], { cwd: stage, stdio: 'ignore' }); }
    catch { rebuild('isolated-vm'); }
    run(join(stage, binary), ['-e', "require('sqlite3'); require('isolated-vm')"]);
    await writeFile(join(stage, 'fingerprint'), fingerprint);
    await rm(folder, { recursive: true, force: true });
    await rename(stage, folder);
  } finally { await rm(stage, { recursive: true, force: true }); }
}
console.log('n8n ' + n8n + ' · ' + platform + ' · Node ' + process.versions.node);

if (values.pack) {
  const output = resolve(values.out ?? '.turbo/components');
  const file = join(output, 'n8n-' + n8n + '-' + platform + '.tar.gz');
  await mkdir(output, { recursive: true });
  const extensions = join(folder, 'extensions');
  await rm(extensions, { recursive: true, force: true });
  const built = resolve('../n8n-nodes-flow/dist/extensions');
  await validateExtensions(built);
  await mkdir(extensions);
  for (const file of extensionFiles) await copyFile(join(built, file), join(extensions, file));
  await validateExtensions(extensions);
  await writeFile(join(folder, 'component.json'), JSON.stringify({
    n8n, node: process.versions.node, platform, fingerprint,
  }));
  await create({
    file, cwd: folder, gzip: { level: 3 }, portable: true, noMtime: true, strict: true,
    filter: (path, stat) => {
      if (stat.isSymbolicLink() || path.split('/').some(segment => segment === '.bin' || segment === '.git')) return false;
      if (path.startsWith('node_modules/sqlite3/build/') && !['node_modules/sqlite3/build/Release',
        'node_modules/sqlite3/build/Release/node_sqlite3.node'].includes(path)) return false;
      if (/\.(?:map|tsbuildinfo|d\.ts|log|o|obj|pdb)$/.test(path)) return false;
      if (/\/(?:\.env(?:\..+)?|\.npmrc|\.package-lock\.json)$/.test(path)) return false;
      return stat.isDirectory() || stat.isFile();
    },
  }, ['component.json', binary, 'node_modules', 'extensions']);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  console.log('Component SHA256 ' + hash.digest('hex'));
}
