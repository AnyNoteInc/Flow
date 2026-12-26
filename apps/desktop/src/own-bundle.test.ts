import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ownBundleIds } from './own-bundle';

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
function bundle(plist?: string) {
  const root = mkdtempSync(join(tmpdir(), 'flow-bundle-'));
  folders.push(root);
  mkdirSync(join(root, 'Flow.app/Contents/MacOS'), { recursive: true });
  if (plist !== undefined) writeFileSync(join(root, 'Flow.app/Contents/Info.plist'), plist);
  return join(root, 'Flow.app/Contents/MacOS/Flow');
}
const plist = (id: string) => '<?xml version="1.0"?>\n<plist version="1.0"><dict>\n\t<key>CFBundleName</key>\n\t<string>Flow</string>\n' +
  '\t<key>CFBundleIdentifier</key>\n\t<string>' + id + '</string>\n</dict></plist>';
const fallback = ['org.flow.desktop', 'com.github.Electron'];

it('denies the bundle id of the running build and both ids of Flow', () => {
  // A development build cannot control an installed Flow, and an installed one cannot control a development build.
  expect(ownBundleIds(bundle(plist('com.github.Electron')), 'darwin')).toEqual(['com.github.Electron', 'org.flow.desktop']);
  expect(ownBundleIds(bundle(plist('org.flow.desktop')), 'darwin')).toEqual(fallback);
  expect(ownBundleIds(bundle(plist('com.example.Flow')), 'darwin')).toEqual(['com.example.Flow', ...fallback]);
});

it('denies both ids when the Info.plist is missing, binary or names no valid id', () => {
  for (const text of [undefined, 'bplist00\u0000', plist(''), plist('a b'), plist('nodots')])
    expect(ownBundleIds(bundle(text), 'darwin')).toEqual(fallback);
  expect(ownBundleIds('/nonexistent/Electron', 'linux')).toEqual(fallback);
});

it.runIf(process.platform === 'darwin')('reads the Electron of this checkout', () => {
  // The development build runs in Electron.app: its windows belong to com.github.Electron.
  const electron = createRequire(import.meta.url)('electron') as string;
  expect(ownBundleIds(electron)).toEqual(['com.github.Electron', 'org.flow.desktop']);
});
