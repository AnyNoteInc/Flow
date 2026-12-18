import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installerConfig, updateBase } from '../installer.mjs';
import { stageDigest } from '../stage-digest.mjs';
import { checksums } from '../verify-release.mjs';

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
    assert.deepEqual(config.mac.target, ['dmg', 'zip']);
    assert.equal(config.win.target, 'nsis');
    assert.equal(config.linux.target, 'AppImage');
    assert.equal(await config.beforeBuild(), false);
    await assert.rejects(installerConfig(stage, { qa: false, signed: true, mac: true }), /FLOW_UPDATES_BASE_URL/);
    await assert.rejects(installerConfig(stage, { qa: false, signed: true, mac: true,
      updates: 'https://update.example.org/flow/' }), /CSC_LINK/);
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
