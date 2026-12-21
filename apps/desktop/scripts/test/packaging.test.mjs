import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { installerConfig, updateBase } from '../installer.mjs';
import { stageDigest } from '../stage-digest.mjs';
import { checksums, checkMacRuntime, verifyMacImages, verifyMacSignature } from '../verify-release.mjs';

test('a release has the locked Electron settings and no automatic signing or publication in local builds', async () => {
  const stage = await mkdtemp(join(tmpdir(), 'flow-builder-'));
  try {
    const config = await installerConfig(stage, { qa: false, signed: false, updates: '', mac: true });
    assert.equal(config.electronFuses.runAsNode, false);
    assert.equal(config.electronFuses.enableNodeCliInspectArguments, false);
    assert.equal(config.electronFuses.enableEmbeddedAsarIntegrityValidation, true);
    assert.equal(config.electronFuses.onlyLoadAppFromAsar, true);
    assert.equal(config.publish, null);
    assert.equal(config.mac.identity, '-');
    assert.equal(config.mac.notarize, false);
    assert.equal(config.mac.hardenedRuntime, true);
    assert.equal(config.dmg.sign, false);
    for (const path of [config.mac.entitlements, config.mac.entitlementsInherit]) {
      const plist = await readFile(path, 'utf8');
      assert.match(plist, /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/);
      assert.doesNotMatch(plist, /disable-library-validation|allow-unsigned-executable-memory/);
    }
    assert.deepEqual(config.mac.target, ['dmg', 'zip']);
    assert.equal(config.win.target, 'nsis');
    assert.equal(config.linux.target, 'AppImage');
    assert.equal(await config.beforeBuild(), false);
    // The pilot has no update server: a signed build without one simply never asks for updates.
    for (const updates of ['', 'https://update.example.org/flow/']) {
      await assert.rejects(installerConfig(stage, { qa: false, signed: true, mac: true, updates }), /CSC_LINK/);
    }
    assert.equal(config.mac.signIgnore, undefined);
    const { mac: { signIgnore: [ignored] } } = await installerConfig(stage, { qa: false, signed: false, updates: '', mac: true,
      n8n: ['node', 'node_modules/a+b/x.node'] });
    const inside = '/x/Поток.app/Contents/Resources/n8n/';
    for (const [file, skip] of [['node', false], ['node_modules/a+b/x.node', false], ['node_modules/a+b/x.node.png', true],
      ['node_modules/aab/x.node', true], ['node_modules/c/node', true]]) assert.equal(!!(inside + file).match(ignored), skip, file);
    assert.ok(!'/x/Поток.app/Contents/Resources/native/keyring.node'.match(ignored));
    const pilot = await installerConfig(stage, { qa: false, signed: false, updates: '', mac: true, pilot: true });
    assert.deepEqual([pilot.mac.target, pilot.mac.identity, pilot.mac.hardenedRuntime], [['dmg'], '-', true]);
    assert.match(pilot.artifactName, /-pilot-/);
    assert.equal(pilot.dmg.writeUpdateInfo, false);
    assert.match(await readFile(pilot.mac.entitlements, 'utf8'), /disable-library-validation/);
    for (const wrong of [{ signed: true }, { updates: 'https://update.example.org/' }, { qa: true }, { mac: false }]) {
      await assert.rejects(installerConfig(stage, { qa: false, signed: false, updates: '', mac: true, pilot: true, ...wrong }), /pilot/);
    }
    const qa = await installerConfig(stage, { qa: true, signed: false, mac: true });
    assert.notEqual(qa.appId, config.appId);
    assert.equal(qa.electronFuses.enableNodeCliInspectArguments, true);
    assert.equal(qa.electronFuses.runAsNode, false);
    assert.ok(qa.directories.output.startsWith(stage));
  } finally { await rm(stage, { recursive: true, force: true }); }
});

test('rejects credentials, fragments, query strings and insecure update origins', () => {
  assert.equal(updateBase(), '');
  assert.equal(updateBase('https://internal.example.org/flow'), 'https://internal.example.org/flow/');
  for (const input of ['https://user@host', 'https://host?token=secret', 'https://host/#foo', 'file:///tmp', 'http://host/']) {
    assert.throws(() => updateBase(input));
  }
});

test('verifies the manifest against installer bytes and fails closed on mismatches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'flow-manifest-'));
  const suffix = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform];
  const extensions = { mac: ['dmg', 'zip'], win: ['exe'], linux: ['AppImage'] }[suffix];
  const name = { mac: 'latest-mac.yml', win: 'latest.yml', linux: 'latest-linux.yml' }[suffix];
  const archives = extensions.map(extension => 'Flow-0.1.0-' + suffix + (suffix === 'linux' ? '-x86_64.' : '-x64.') + extension);
  const manifest = join(dir, name);
  const hash = createHash('sha512').update('test').digest('base64');
  const outputs = archives.map(file => join(dir, file));
  try {
    await Promise.all(outputs.map(file => writeFile(file, 'test')));
    await writeFile(manifest, JSON.stringify({ files: archives.map(url => ({ url, sha512: hash })) }));
    await checksums(dir, outputs, ['x64'], true);
    const summary = await readFile(join(dir, 'SHA256SUMS-' + suffix + '.txt'), 'utf8');
    assert.ok(summary.includes(name));
    await writeFile(outputs[0], 'modified');
    await assert.rejects(checksums(dir, outputs, ['x64'], true));
    await assert.rejects(checksums(dir, outputs, ['arm64'], false));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('rejects changes to pre-built resources between preparation and signing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'flow-inputs-'));
  try {
    const binary = join(dir, 'resources/codex');
    await Promise.all([mkdir(join(dir, 'app')), mkdir(join(dir, 'resources')), writeFile(join(dir, 'icon.png'), 'test')]);
    await writeFile(binary, 'known');
    const digest = await stageDigest(dir);
    await writeFile(binary, 'other');
    assert.notEqual(await stageDigest(dir), digest);
    await writeFile(binary, 'known');
    assert.equal(await stageDigest(dir), digest);
    await writeFile(join(dir, 'app/extra'), 'added');
    assert.notEqual(await stageDigest(dir), digest);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('signed macOS builds require signed disk images, Hardened Runtime and only a JIT entitlement', async t => {
  const env = ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER', 'MAC_TEAM_ID'];
  const values = env.map(key => process.env[key]);
  t.after(() => env.forEach((key, i) => {
    if (values[i] === undefined) delete process.env[key];
    else process.env[key] = values[i];
  }));
  for (const key of env) process.env[key] = 'SIMULATED0';
  const config = await installerConfig('/tmp/fixture', {
    signed: true, mac: true, qa: false, updates: 'https://example.invalid/',
  });
  assert.equal(config.mac.hardenedRuntime, true);
  assert.equal(config.dmg.sign, true);
  assert.equal(config.forceCodeSigning, true);
  assert.equal(config.mac.notarize, true);
  const jit = { 'com.apple.security.cs.allow-jit': true };
  const flags = 'CodeDirectory v=20500 flags=0x10002(adhoc,runtime)';
  checkMacRuntime(jit, flags, 'app');
  assert.throws(() => checkMacRuntime(jit, 'CodeDirectory v=20500 flags=0x2(adhoc)', 'app'));
  assert.throws(() => checkMacRuntime({}, flags, 'app'));
  for (const permission of ['disable-library-validation', 'allow-unsigned-executable-memory']) {
    assert.throws(() => checkMacRuntime({ ...jit, ['com.apple.security.cs.' + permission]: true }, flags, 'helper'));
  }
  // Only the pilot build may load libraries of others, and it has to: it carries no team.
  const open = { ...jit, 'com.apple.security.cs.disable-library-validation': true };
  checkMacRuntime(open, flags, 'pilot', true);
  assert.throws(() => checkMacRuntime(jit, flags, 'pilot', true));
  assert.throws(() => checkMacRuntime({ ...open, 'com.apple.security.cs.allow-unsigned-executable-memory': true }, flags, 'pilot', true));
  const calls = [];
  const images = ['Flow-arm64.dmg', 'Flow-x64.dmg'];
  verifyMacImages([...images, 'Flow-arm64.zip'], ['arm64', 'x64'], file =>
    verifyMacSignature(file, (program, args) => {
      assert.equal(program, '/usr/bin/codesign');
      assert.deepEqual(args.slice(0, 3), ['--verify', '--strict', '--test-requirement']);
      assert.match(args[3], /^=anchor apple generic.*1\.2\.840\.113635\.100\.6\.1\.13.*SIMULATED0/);
      calls.push(args.at(-1));
    }));
  assert.deepEqual(calls, images);
  assert.throws(() => verifyMacImages([], ['arm64'], () => {}));
  assert.throws(() => verifyMacImages(images, ['arm64', 'x64'], () => { throw new Error('Unsigned'); }), /Unsigned/);
});


test('component manifests use LF and two spaces, including the Windows build', async () => {
  const { componentChecksums } = await import('../../../../packages/engine/scripts/checksums.mjs');
  for (const platform of ['win32-x64', 'linux-x64', 'darwin-arm64', 'darwin-x64']) {
    const dir = await mkdtemp(join(tmpdir(), 'flow-component-'));
    try {
      const data = Buffer.from([0, 10, 13, 26, 255]);
      const filename = 'n8n-2.0.1-' + platform + '.tar.gz';
      await writeFile(join(dir, filename), data);
      await componentChecksums(dir, platform);
      const text = await readFile(join(dir, 'SHA256SUMS-' + platform + '.txt'), 'utf8');
      assert.equal(text, createHash('sha256').update(data).digest('hex') + '  ' + filename + '\n');
      await writeFile(join(dir, 'unexpected.tar.gz'), data);
      await assert.rejects(componentChecksums(dir, platform), /Unexpected/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test('Turbo hashes bundle inputs and limits signing variables to the non-cacheable packaging step', async () => {
  const { tasks } = JSON.parse(await readFile('../../turbo.json', 'utf8'));
  const bundle = await readFile('scripts/bundle.mjs', 'utf8');
  for (const [, name] of bundle.matchAll(/process\.env\.(FLOW_[A-Z0-9_]+)/g)) {
    assert.ok(tasks.build.env.includes(name), name);
    assert.ok(tasks.package.passThroughEnv.includes(name), name);
  }
  const installer = await readFile('scripts/installer.mjs', 'utf8');
  const keys = Array.from(installer.matchAll(/'(CSC_[A-Z_]+|APPLE_API_[A-Z_]+|AZURE_[A-Z_]+)'/g), match => match[1]);
  assert.equal(tasks.package.cache, false);
  for (const name of [...keys, 'MAC_TEAM_ID']) {
    assert.ok(tasks.package.passThroughEnv.includes(name), name);
    assert.ok(!tasks.build.env.includes(name));
  }
});

test('a frozen install explicitly declines the transitive n8n build scripts in the workspace', async () => {
  const { allowBuilds } = parse(await readFile('../../pnpm-workspace.yaml', 'utf8'));
  for (const name of ['cpu-features', 'isolated-vm', 'ssh2']) assert.equal(allowBuilds[name], false, name);
});

if (process.platform === 'darwin') test('real codesign rejects an intact ad-hoc DMG as a Developer ID release', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'flow-signature-'));
  try {
    const raw = join(folder, 'test.img');
    const image = join(folder, 'Flow-arm64.dmg');
    const opts = { timeout: 30_000, stdio: 'pipe' };
    // Convert a blank file without mounting a volume or using a signing key.
    await writeFile(raw, Buffer.alloc(256 * 1024));
    execFileSync('/usr/bin/hdiutil', ['convert', raw, '-format', 'UDZO', '-o', image, '-quiet'], opts);
    execFileSync('/usr/bin/codesign', ['--sign', '-', '--identifier', 'org.flow.test', image], opts);
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', image], opts);
    assert.throws(() => verifyMacImages([image], ['arm64'], file =>
      verifyMacSignature(file, (program, args) => execFileSync(program, args, opts))),
    error => error.status === 3, 'The explicit signing requirement must reject an ad-hoc identity');
  } finally { await rm(folder, { recursive: true, force: true }); }
});
