import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { parse } from 'yaml';

const require = createRequire(import.meta.url);

export function pinnedElectron() {
  delete process.env.ELECTRON_OVERRIDE_DIST_PATH;
  const root = dirname(require.resolve('electron/package.json'));
  const dist = join(root, 'dist');
  const executable = realpathSync(require('electron'));
  const expected = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
    : process.platform === 'win32' ? 'electron.exe' : 'electron';
  if (realpathSync(dist) !== dist || executable !== join(dist, expected)) throw new Error('Unexpected Electron executable');
  return executable;
}

export function componentsBase(raw) {
  if (!raw) return '';
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('FLOW_COMPONENTS_BASE_URL must be an HTTPS directory without credentials or query parameters');
  }
  return url.href.replace(/\/+$/, '') + '/';
}

/** S8-01: the number of a pilot build in the tag of its release. The application compares it with the releases on GitHub. */
export function buildNumber(raw) {
  if (!raw) return '';
  if (!/^[1-9]\d{0,6}$/.test(raw)) throw new Error('FLOW_BUILD_NUMBER must be the number of the build');
  return raw;
}

function required(name) {
  if (!process.env[name]) throw new Error('Missing release setting: ' + name);
  return process.env[name];
}

const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function installerConfig(stage, { qa, signed, localElectron, mac, windows, pilot, n8n = [] }) {
  const config = parse(await readFile('electron-builder.yml', 'utf8'));
  // Dependencies are already bundled and native bindings staged for each CPU.
  // Returning false also prevents a workspace-wide node_modules fallback.
  config.beforeBuild = async () => false;
  config.directories.app = join(stage, 'app');
  config.directories.buildResources = resolve('build');
  config.directories.output = qa ? join(stage, 'output') : resolve('release');
  config.extraResources = [{ from: join(stage, 'resources', '${arch}'), to: '.', filter: ['**/*'] }];
  config.electronVersion = require('electron/package.json').version;
  if (localElectron) {
    config.electronDist = join(dirname(require.resolve('electron/package.json')), 'dist');
  }
  if (qa) {
    config.appId += '.tests';
    config.productName = 'Flow Tests';
    // Playwright needs its inspector only in the separate, replay-only test package.
    config.electronFuses.enableNodeCliInspectArguments = true;
  }
  // S8-01: the application reads the releases on GitHub itself, electron-builder publishes nothing.
  config.publish = null;
  if (pilot && (!mac || qa || signed)) throw new Error('A pilot build is an unsigned macOS build');
  if (mac) {
    if (pilot) {
      // Without a Developer ID there is no team, and macOS would refuse the app its own libraries.
      // Only this build gives up that check.
      config.artifactName = 'Flow-${version}-pilot-${arch}.${ext}';
      config.mac.entitlements = config.mac.entitlementsInherit = 'build/entitlements.pilot.plist';
    }
    config.mac.notarize = signed;
    config.dmg.sign = signed === true;
    // The signer takes any binary file, an image too, for code. In the n8n tree only these files are code;
    // the rest is covered by the seal of the app.
    if (n8n.length) config.mac.signIgnore = ['/Contents/Resources/n8n/(?!(?:' + n8n.map(escaped).join('|') + ')$)'];
    config.mac.entitlements = resolve(config.mac.entitlements);
    config.mac.entitlementsInherit = resolve(config.mac.entitlementsInherit);
    if (signed) {
      for (const name of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']) required(name);
      config.forceCodeSigning = true;
    } else config.mac.identity = '-';
  }
  if (windows && signed) {
    // TODO(open-question-9) Use the company signing provider once confirmed.
    for (const name of ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET']) required(name);
    config.win.azureSignOptions = {
      endpoint: required('AZURE_SIGNING_ENDPOINT'),
      publisherName: required('AZURE_SIGNING_PUBLISHER'),
      codeSigningAccountName: required('AZURE_SIGNING_ACCOUNT'),
      certificateProfileName: required('AZURE_SIGNING_PROFILE'),
    };
    config.win.publisherName = config.win.azureSignOptions.publisherName;
    config.forceCodeSigning = true;
  }
  if (!signed) {
    process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
    for (const key of ['CSC_LINK', 'WIN_CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_KEY_PASSWORD',
      'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']) delete process.env[key];
  }
  config.icon = join(stage, 'icon.png');
  return config;
}

export async function prepareIcon(stage) {
  const { Resvg } = await import('@resvg/resvg-js');
  const mark = (await readFile('../ui/src/flow.svg', 'utf8'))
    .replace('width="40" height="26"', 'x="164" y="286" width="696" height="452"')
    .replace('#3A2FE0', 'white');
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">' +
    '<defs><linearGradient id="tile" x1="0" y1="0" x2="0.7" y2="1"><stop stop-color="#7651f8"/>' +
    '<stop offset="1" stop-color="#372bd5"/></linearGradient></defs>' +
    '<rect x="68" y="68" width="888" height="888" rx="206" fill="url(#tile)"/>' + mark + '</svg>';
  await writeFile(join(stage, 'icon.png'), new Resvg(icon).render().asPng());
}
