import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { extractFile, listPackage } from '@electron/asar';
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import { parse } from 'yaml';
import { nativeFiles } from './n8n.mjs';

export function checkMacRuntime(entitlements, info, name, pilot = false) {
  assert.deepEqual(entitlements, { 'com.apple.security.cs.allow-jit': true,
    ...pilot && { 'com.apple.security.cs.disable-library-validation': true } },
    'Unexpected entitlements in ' + name);
  assert.match(info, /CodeDirectory [^\r\n]*flags=0x[0-9a-f]+\([^)\r\n]*\bruntime\b/i,
    'Missing Hardened Runtime in ' + name);
}

async function macApps(bundle) {
  const frameworks = join(bundle, 'Contents/Frameworks');
  const helpers = (await readdir(frameworks, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.endsWith('.app')).map(entry => join(frameworks, entry.name));
  assert.ok(helpers.length > 0, 'Missing Electron helper apps');
  return [bundle, ...helpers];
}

export async function verifyMacRuntime(bundle, pilot = false) {
  for (const path of await macApps(bundle)) {
    const display = spawnSync('/usr/bin/codesign', ['-d', '--entitlements', ':-', '--verbose=4', path],
      { timeout: 30_000, encoding: 'utf8' });
    if (display.error) throw display.error;
    assert.equal(display.status, 0, 'Cannot inspect signature of ' + basename(path));
    const json = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'],
      { input: display.stdout, encoding: 'utf8', timeout: 30_000 });
    checkMacRuntime(JSON.parse(json), display.stderr, basename(path), pilot);
  }
}

export async function verifyBundle(path, arch, qa, bundledN8n = false, pilot = false) {
  const mac = process.platform === 'darwin';
  const bundle = mac ? join(path, (await readdir(path)).find(name => name.endsWith('.app'))) : path;
  const binary = mac ? join(bundle, 'Contents/MacOS', (await readdir(join(bundle, 'Contents/MacOS')))[0]) :
    join(path, process.platform === 'win32' ? 'flow.exe' : 'flow');
  const resources = join(bundle, mac ? 'Contents/Resources' : 'resources');
  const files = listPackage(join(resources, 'app.asar'), {}).map(file => file.replaceAll('\\', '/').replace(/^\//, ''));
  for (const file of ['index.cjs', 'preload.cjs', 'codex-host.cjs', 'mcp-gateway.cjs', 'company-connectors.cjs', 'company-channel.cjs', 'ui/index.html',
    'migrations/flow/meta/_journal.json', 'migrations/runtime/meta/_journal.json']) {
    assert.ok(files.includes('dist/' + file), 'Missing bundled file ' + file);
  }
  assert.equal(files.includes('dist/replay.json'), qa);
  assert.equal(files.includes('dist/workflow-replay.json'), qa);
  assert.equal(files.includes('dist/question-replay.json'), qa);
  assert.equal(files.includes('dist/watch-replay.json'), qa);
  assert.equal(files.includes('dist/connectors.cjs'), qa);
  // The company rehearsal of the tests answers in place of Codex. It is never part of a package.
  assert.ok(!extractFile(join(resources, 'app.asar'), 'dist/index.cjs').includes('company-codex'), 'Test Codex in a package');
  assert.ok(!files.some(file => /(^|\/)(node_modules|\.env|auth\.json|\.flow-dev|\.git)(\/|$)|\.(db|log|jsonl)$/.test(file)));
  const native = ['keyring.node', 'better_sqlite3.node', ...(mac ? ['tdl.node', 'libtdjson.dylib'] : [])].map(name => join(resources, 'native', name));
  if (!qa) native.push(join(resources, 'codex/bin', process.platform === 'win32' ? 'codex.exe' : 'codex'));
  if (bundledN8n) {
    const tree = join(resources, 'n8n'), component = JSON.parse(await readFile(join(tree, 'component.json'), 'utf8'));
    assert.equal(component.platform, 'darwin-' + arch, 'The n8n of another processor');
    const code = await nativeFiles(tree);
    for (const file of ['node', 'node_modules/sqlite3/build/Release/node_sqlite3.node']) assert.ok(code.includes(file), 'Missing ' + file);
    native.push(...code.map(file => join(tree, file)));
  } else await assert.rejects(stat(join(resources, 'n8n')), 'Unexpected n8n in the package');
  for (const file of [binary, ...native]) {
    assert.ok((await stat(file)).isFile(), 'Missing ' + basename(file));
    // The file goes first: lipo of Xcode 16 takes everything after the command for architectures.
    if (mac) execFileSync('/usr/bin/lipo', [file, '-verify_arch', arch === 'x64' ? 'x86_64' : arch]);
  }
  const fuses = await getCurrentFuseWire(mac ? bundle : binary);
  for (const [key, expected] of Object.entries({
    RunAsNode: false, EnableCookieEncryption: true, EnableNodeOptionsEnvironmentVariable: false,
    EnableNodeCliInspectArguments: qa, EnableEmbeddedAsarIntegrityValidation: true,
    OnlyLoadAppFromAsar: true, GrantFileProtocolExtraPrivileges: false,
  })) {
    assert.equal(fuses[FuseV1Options[key]], expected ? FuseState.ENABLE : FuseState.DISABLE, 'Incorrect Electron fuse ' + key);
  }
  if (mac) {
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { timeout: 120_000 });
    await verifyMacRuntime(bundle, pilot);
  }
  console.log('Verified application, native modules, ASAR and fuses · ' + arch);
  return { binary, resources };
}

async function hash(file, algorithm, format) {
  const digest = createHash(algorithm);
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest(format);
}

export async function checksums(folder, outputs, architectures, updates, pilot = false) {
  const target = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform];
  const extensions = { mac: pilot ? ['dmg'] : ['dmg', 'zip'], win: ['exe'], linux: ['AppImage'] }[target];
  const meta = { mac: 'latest-mac.yml', win: 'latest.yml', linux: 'latest-linux.yml' }[target];
  const files = [...new Set(outputs.filter(item => /\.(zip|dmg|exe|AppImage|blockmap|yml)$/.test(item))
    .map(item => basename(item)))].sort();
  for (const arch of architectures) for (const ext of extensions) {
    const suffix = target === 'linux' && arch === 'x64' ? 'x86_64' : arch;
    assert.ok(files.some(name => name.endsWith('-' + suffix + '.' + ext)), 'Missing ' + arch + '.' + ext);
  }
  if (updates) {
    const feed = parse(await readFile(join(folder, meta), 'utf8'));
    if (!files.includes(meta)) files.push(meta);
    for (const file of feed.files) {
      assert.ok(files.includes(file.url), 'Missing update asset');
      assert.equal(await hash(join(folder, file.url), 'sha512', 'base64'), file.sha512);
    }
    if (target === 'mac') for (const arch of architectures) {
      assert.ok(feed.files.some(file => file.url.endsWith('-' + arch + '.zip')), 'Missing Mac update architecture');
    }
  }
  const lines = [];
  for (const name of files) lines.push(await hash(join(folder, name), 'sha256', 'hex') + '  ' + name);
  await writeFile(join(folder, 'SHA256SUMS-' + target + '.txt'), lines.join('\n') + '\n');
  console.log('Verified installers and wrote ' + lines.length + ' checksums');
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { packages, qa, signed, pilot = false, dir, images = [], bundledN8n = false } = JSON.parse(await readFile('.turbo/distributable/verified.json', 'utf8'));
  for (const item of packages) {
    const record = await verifyBundle(item.path, item.arch, qa, bundledN8n, pilot);
    if (signed) await verifyPublisher(record);
  }
  if (signed && !dir && process.platform === 'darwin') verifyMacImages(images, packages.map(item => item.arch));
}

export function verifyWindowsSignature(path) {
  const publisher = process.env.AZURE_SIGNING_PUBLISHER;
  if (!publisher) throw new Error('Expected Windows publisher is required');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$signature = Get-AuthenticodeSignature -LiteralPath $env:FLOW_SIGNED_FILE',
    "if ($signature.Status -ne 'Valid') { throw 'Invalid Authenticode signature' }",
    '$name = $signature.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)',
    "if ($name -cne $env:FLOW_SIGNED_PUBLISHER) { throw 'Unexpected Authenticode publisher' }",
  ].join('\n');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
      FLOW_SIGNED_FILE: resolve(path), FLOW_SIGNED_PUBLISHER: publisher },
  });
}

export async function verifyPublisher({ binary, resources }) {
  if (process.platform === 'win32') return verifyWindowsSignature(binary);
  if (process.platform !== 'darwin') return;
  const app = resolve(resources, '../..');
  for (const path of await macApps(app)) verifyMacSignature(path);
  const tree = join(resources, 'n8n');
  if (await stat(tree).catch(() => undefined)) for (const file of await nativeFiles(tree)) verifyMacSignature(join(tree, file));
  execFileSync('/usr/bin/xcrun', ['stapler', 'validate', app], { timeout: 120_000 });
}

export function verifyMacImages(outputs, architectures, verify = verifyMacSignature) {
  const images = [...new Set(outputs.filter(file => file.endsWith('.dmg')))];
  assert.equal(images.length, architectures.length, 'Missing signed DMG');
  for (const arch of architectures) {
    const path = images.find(file => basename(file).endsWith('-' + arch + '.dmg'));
    assert.ok(path, 'Missing signed DMG for ' + arch);
    verify(path);
  }
  return images;
}

export function verifyMacSignature(path, execute = execFileSync) {
  const team = process.env.MAC_TEAM_ID;
  if (team && !/^[A-Z0-9]{10}$/.test(team)) throw new Error('Invalid Apple team ID');
  const requirement = '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
    (team ? ' and certificate leaf[subject.OU] = "' + team + '"' : '');
  // --requirements (-r) sets internal signing requirements. Only the
  // external test (-R) enforces the requested publisher during verification.
  execute('/usr/bin/codesign', ['--verify', '--strict', '--test-requirement', requirement, path], { timeout: 120_000 });
}
