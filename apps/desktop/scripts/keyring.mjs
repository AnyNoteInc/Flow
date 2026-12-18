import { createRequire } from 'node:module';
import { copyFile } from 'node:fs/promises';

export async function installKeyring(destination = 'dist/keyring.node', arch = process.arch) {
  const require = createRequire(import.meta.url);
  const binding = createRequire(require.resolve('@napi-rs/keyring'));
  const libc = process.platform === 'linux' ? (process.report.getReport().header.glibcVersionRuntime ? '-gnu' : '-musl') : '';
  const target = process.platform + '-' + arch + (process.platform === 'win32' ? '-msvc' : libc);
  await copyFile(binding.resolve('@napi-rs/keyring-' + target), destination);
}
