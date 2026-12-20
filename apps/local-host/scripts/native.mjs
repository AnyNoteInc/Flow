// Builds the keychain helper for macOS. Other platforms have no local server and skip it.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
if (process.platform !== 'darwin') process.exit(0);
const out = join(root, 'dist', 'native');
mkdirSync(out, { recursive: true });
const source = join(root, 'native', 'flow-keychain.swift');
const parts = [];
for (const arch of ['arm64', 'x86_64']) {
  const file = join(out, 'flow-keychain-' + arch);
  execFileSync('xcrun', ['swiftc', '-O', '-target', arch + '-apple-macos13.0', '-suppress-warnings', '-o', file, source], { stdio: 'inherit' });
  parts.push(file);
}
execFileSync('lipo', ['-create', '-output', join(out, 'flow-keychain'), ...parts], { stdio: 'inherit' });
