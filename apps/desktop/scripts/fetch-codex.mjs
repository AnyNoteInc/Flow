import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { x } from 'tar';

const root = resolve(import.meta.dirname, '../../..');
const version = JSON.parse(await readFile(join(root, 'versions.json'), 'utf8')).codex;
const client = join(root, 'packages/codex-client');
const target = process.platform + '-' + process.arch;
const digest = JSON.parse(await readFile(join(client, 'integrity.json'), 'utf8'))[target];
if (!digest || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Unsupported Codex version or platform');

const temp = await mkdtemp(join(tmpdir(), 'flow-codex-'));
const destination = join(root, 'apps/desktop/vendor/codex');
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
    const integrity = createHash('sha512');
    const url = 'https://registry.npmjs.org/@openai/codex/-/codex-' + version + '-' + target + '.tgz';
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(300_000) });
    if (!response.ok || !response.body) throw new Error('Codex download failed (' + response.status + ')');
    await pipeline(response.body, async function* (stream) {
      for await (const chunk of stream) { integrity.update(chunk); yield chunk; }
    }, createWriteStream(archive, { flags: 'wx' }));
    if ('sha512-' + integrity.digest('base64') !== digest) throw new Error('Codex package integrity mismatch');
    const extracted = join(temp, 'codex');
    await mkdir(extracted);
    await x({ cwd: extracted, file: archive, strip: 3, strict: true,
      filter: path => /^package\/vendor\/[^/]+\/(bin|codex-path)\//.test(path) });
    if (run(join(extracted, exe), ['--version']).trim() !== 'codex-cli ' + version) throw new Error('Unexpected Codex version');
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
