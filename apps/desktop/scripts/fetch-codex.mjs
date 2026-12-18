import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { x } from 'tar';

const root = resolve(import.meta.dirname, '../../..');
const version = JSON.parse(await readFile(join(root, 'versions.json'), 'utf8')).codex;
const client = join(root, 'packages/codex-client');
const arch = process.argv.find(value => value.startsWith('--arch='))?.slice(7) ?? process.arch;
if (!['x64', 'arm64'].includes(arch) || (arch !== process.arch && process.platform !== 'darwin')) {
  throw new Error('Cannot cross-build Codex for the requested architecture');
}
const target = process.platform + '-' + arch;
const digest = JSON.parse(await readFile(join(client, 'integrity.json'), 'utf8'))[target];
if (!digest || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Unsupported Codex version or platform');

const temp = await mkdtemp(join(tmpdir(), 'flow-codex-'));
const vendor = join(root, 'apps/desktop/vendor');
const destination = join(vendor, arch === process.arch ? 'codex' : 'codex-' + arch);
const exe = join('bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const run = (bin, args) => execFileSync(bin, args, {
  cwd: temp, encoding: 'utf8', timeout: 90_000,
  env: { HOME: temp, USERPROFILE: temp, CODEX_HOME: temp, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
});

async function compare(folder, actual) {
  const paths = (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter(item => item.isFile()).map(item => join(item.parentPath, item.name).slice(folder.length + 1)).sort();
  const generated = (await readdir(actual, { recursive: true, withFileTypes: true }))
    .filter(item => item.isFile()).map(item => join(item.parentPath, item.name).slice(actual.length + 1)).sort();
  if (JSON.stringify(paths) !== JSON.stringify(generated)) throw new Error('Codex schema file list changed');
  await Promise.all(paths.map(async name => {
    const [before, after] = await Promise.all([readFile(join(folder, name), 'utf8'), readFile(join(actual, name), 'utf8')]);
    if (before.replaceAll('\r\n', '\n') !== after) throw new Error('Codex schema changed in ' + name);
  }));
}

try {
  if (process.argv.includes('--contract')) {
    const binary = join(destination, exe);
    if (run(binary, ['--version']).trim() !== 'codex-cli ' + version) throw new Error('Unexpected Codex binary');
    const schema = join(temp, 'schema');
    run(binary, ['app-server', 'generate-json-schema', '--out', schema]);
    await compare(join(client, 'schema'), schema);
    console.log('Codex ' + version + ' · protocol matches the checked-in schema');
  } else {
    const archive = join(temp, 'codex.tgz');
    const cache = join(vendor, 'archives', version + '-' + target + '.tgz');
    await mkdir(join(vendor, 'archives'), { recursive: true });
    const url = 'https://registry.npmjs.org/@openai/codex/-/codex-' + version + '-' + target + '.tgz';
    async function verifiedCopy(stream) {
      const integrity = createHash('sha512');
      await pipeline(stream, async function* (data) {
        for await (const chunk of data) { integrity.update(chunk); yield chunk; }
      }, createWriteStream(archive, { flags: 'wx' }));
      return 'sha512-' + integrity.digest('base64') === digest;
    }
    if (!existsSync(cache) || !await verifiedCopy(createReadStream(cache))) {
      await rm(archive, { force: true });
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(300_000) });
      if (!response.ok || !response.body) throw new Error('Codex download failed (' + response.status + ')');
      if (!await verifiedCopy(response.body)) throw new Error('Codex package integrity mismatch');
      await rm(cache, { force: true });
      await cp(archive, cache, { force: false, errorOnExist: true });
    }
    const extracted = join(temp, 'codex');
    await mkdir(extracted);
    await x({ cwd: extracted, file: archive, strip: 3, strict: true,
      filter: path => /^package\/vendor\/[^/]+\/(bin|codex-path)\//.test(path) });
    if (arch === process.arch) {
      if (run(join(extracted, exe), ['--version']).trim() !== 'codex-cli ' + version) throw new Error('Unexpected Codex version');
    } else {
      const expected = arch === 'x64' ? 'x86_64' : 'arm64';
      if (!run('/usr/bin/lipo', ['-archs', join(extracted, exe)]).trim().split(' ').includes(expected)) {
        throw new Error('Unexpected Codex architecture');
      }
    }
    const staging = destination + '.next';
    await rm(staging, { recursive: true, force: true });
    await cp(extracted, staging, { recursive: true });
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
    console.log('Codex ' + version + ' · verified and installed for ' + target);
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
