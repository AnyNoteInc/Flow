import { stageDigest } from './stage-digest.mjs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { installN8n, nativeFiles } from './n8n.mjs';
import { buildNumber, componentsBase, installerConfig, pinnedElectron, prepareIcon } from './installer.mjs';
import { verifyBundle, checksums, verifyMacImages, verifyPublisher, verifyWindowsSignature } from './verify-release.mjs';

delete process.env.ELECTRON_OVERRIDE_DIST_PATH;
const { Arch, Platform, build } = createRequire(import.meta.url)('electron-builder');
const prepareOnly = process.argv.includes('--prepare');
const prepared = process.argv.includes('--prepared');
const qa = process.argv.includes('--qa');
if (qa) process.env.FLOW_QA_ENGINE = '1';
const dir = process.argv.includes('--dir');
const signed = process.argv.includes('--signed');
const pilot = process.argv.includes('--pilot');
const mac = process.platform === 'darwin';
const windows = process.platform === 'win32';
const allMac = process.argv.includes('--mac-all');
if (signed && !prepared) throw new Error('Run --prepare without signing credentials before --prepared --signed');
if ((prepared && prepareOnly) || (qa && (prepared || prepareOnly))) throw new Error('Invalid staging options');
if ((qa && (signed || !dir)) || (allMac && (!mac || qa))) throw new Error('Invalid packaging options');
const architectures = allMac ? ['arm64', 'x64'] : [process.arch];
const platform = mac ? Platform.MAC : windows ? Platform.WINDOWS : Platform.LINUX;
const stage = resolve('.turbo', qa ? 'test-package' : 'distributable');
const app = join(stage, 'app');
const release = qa ? '' : buildNumber(process.env.FLOW_BUILD_NUMBER);
if (release && !pilot) throw new Error('Only a pilot build has a number: a signed release is known by its version');
const { version, description, author } = JSON.parse(await readFile('package.json', 'utf8'));
if (signed && process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== 'v' + version) {
  throw new Error('Release tag does not match the application version');
}

async function run(args, env = process.env) {
  const child = spawn(process.execPath, args, { env, stdio: 'inherit' });
  await new Promise((accept, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? accept() : reject(new Error('Command failed: ' + args[0])));
  });
}

const marker = join(stage, 'prepared.json');
const bundled = [];
const components = qa ? '' : componentsBase(process.env.FLOW_COMPONENTS_BASE_URL);
const digests = components ? JSON.parse(process.env.FLOW_N8N_DIGESTS || '{}') : {};
// The folder with the packed n8n of every architecture. Then n8n ships inside the app: see n8n.mjs.
const archives = mac && !qa ? process.env.FLOW_N8N_ARCHIVES || '' : '';
if (archives && components) throw new Error('Choose one source of n8n: FLOW_N8N_ARCHIVES or FLOW_COMPONENTS_BASE_URL');
if (signed && !archives && (!components || architectures.some(arch => !/^[a-f0-9]{64}$/.test(digests[process.platform + '-' + arch])))) {
  throw new Error('Signed releases require n8n for each architecture: inside the app or as a pinned archive');
}
if (pilot && !archives) throw new Error('A pilot build ships n8n inside: set FLOW_N8N_ARCHIVES');
const settings = { version, pilot, platform: process.platform, architectures, release, components, digests, bundledN8n: !!archives };
if (!prepared) {
  const [{ bundle }, { installKeyring }, { installSqlite }, { installTdlib }] = await Promise.all([
    import('./bundle.mjs'), import('./keyring.mjs'), import('./sqlite.mjs'), import('./tdlib.mjs'),
  ]);
  if (architectures.length === 1) pinnedElectron();
  await rm(stage, { force: true, recursive: true });
  await mkdir(app, { recursive: true });
  await writeFile(join(app, 'package.json'), JSON.stringify({
    name: qa ? 'flow-tests' : 'flow', main: 'dist/index.cjs', version, description, author, private: true,
  }));
  await bundle(join(app, 'dist'), { replayOnly: qa, includeReplay: qa, release });
  for (const arch of architectures) {
    const resources = join(stage, 'resources', arch);
    const native = join(resources, 'native');
    await mkdir(native, { recursive: true });
    await Promise.all([
      installKeyring(join(native, 'keyring.node'), arch),
      installTdlib(native, arch),
      installSqlite(!qa, join(native, 'better_sqlite3.node'), arch),
      (async () => {
        if (qa) return;
        await run(['scripts/fetch-codex.mjs', '--arch=' + arch]);
        await cp(join('vendor', arch === process.arch ? 'codex' : 'codex-' + arch), join(resources, 'codex'), { recursive: true });
      })(),
      archives && installN8n(archives, join(resources, 'n8n'), arch, JSON.parse(await readFile('../../versions.json', 'utf8'))),
    ]);
  }
  await prepareIcon(stage);
  if (prepareOnly) {
    await writeFile(marker, JSON.stringify({ settings, digest: await stageDigest(stage) }), { flag: 'wx', mode: 0o600 });
    console.log('Prepared release resources without signing credentials');
    process.exit(0);
  }
} else {
  const saved = JSON.parse(await readFile(marker, 'utf8'));
  if (JSON.stringify(saved.settings) !== JSON.stringify(settings) || saved.digest !== await stageDigest(stage)) {
    throw new Error('Prepared inputs changed before signing');
  }
}
if (archives) {
  // The two trees differ in the names of their binaries, so the list for signing holds both.
  const lists = await Promise.all(architectures.map(arch => nativeFiles(join(stage, 'resources', arch, 'n8n'))));
  bundled.push(...new Set(lists.flat()));
}
const config = await installerConfig(stage, { n8n: bundled, pilot, qa, mac, windows, signed, localElectron: architectures.length === 1 });
const packages = [];
config.afterPack = async context => {
  packages.push({ path: context.appOutDir, arch: Arch[context.arch] });
};
const targets = platform.createTarget(dir ? ['dir'] : config[platform.buildConfigurationKey].target, ...architectures.map(arch => Arch[arch]));
const outputs = await build({ targets, config, publish: 'never' });
if (packages.length !== architectures.length) throw new Error('Not all packages were created');
const records = [];
for (const item of packages) {
  const record = await verifyBundle(item.path, item.arch, qa, bundled.length > 0, pilot);
  records.push(record);
  if (signed) await verifyPublisher(record);
}
const images = signed && mac && !dir ? verifyMacImages(outputs, architectures) : [];
await writeFile(join(stage, 'verified.json'), JSON.stringify({ packages, qa, signed, pilot, dir, images, bundledN8n: bundled.length > 0 }, null, 2));
if (qa) {
  const testEnvironment = { ...process.env, FLOW_E2E_BINARY: records[0].binary };
  delete testEnvironment.FLOW_E2E_ASAR;
  if (mac) {
    // Ad-hoc code has no team ID. Keep library validation on for every .app.
    // Run this verified replay-only archive with the pinned development Electron.
    testEnvironment.FLOW_E2E_BINARY = pinnedElectron();
    testEnvironment.FLOW_E2E_ASAR = join(records[0].resources, 'app.asar');
    console.log('macOS QA · testing the verified replay ASAR in development Electron');
  }
  // CI splits the suite between computers: FLOW_E2E_SHARD=2/3 runs the second third of the files.
  const shard = process.env.FLOW_E2E_SHARD;
  if (shard && !/^[1-9]\/[1-9]$/.test(shard)) throw new Error('Invalid FLOW_E2E_SHARD');
  await run(['--test', '--test-concurrency=1', ...shard ? ['--test-shard=' + shard] : [], 'e2e/*.mjs'], testEnvironment);
} else if (!dir) {
  if (signed && windows) {
    const installers = outputs.filter(file => file.endsWith('.exe'));
    if (installers.length !== 1) throw new Error('Missing signed NSIS installer');
    verifyWindowsSignature(installers[0]);
  }
  await checksums(config.directories.output, outputs, architectures, pilot);
}
