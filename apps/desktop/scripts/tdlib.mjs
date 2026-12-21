import { createRequire } from 'node:module';
import { chmod, copyFile } from 'node:fs/promises';
import { join } from 'node:path';

// S6-17.5b: TDLib and its Node addon go next to the other native modules, outside app.asar, where
// macOS checks their signature. Both come from packages pinned in pnpm-lock.yaml. The pilot ships
// for macOS only; elsewhere the app says that Telegram is not available.
export async function installTdlib(folder = 'dist', arch = process.arch) {
  if (process.platform !== 'darwin') return;
  const integrations = createRequire(new URL('../../../packages/integrations/package.json', import.meta.url));
  const library = createRequire(integrations.resolve('prebuilt-tdlib')).resolve('@prebuilt-tdlib/darwin-' + arch + '/libtdjson.dylib');
  const addon = join(integrations.resolve('tdl'), '../../prebuilds/darwin-' + arch + '/tdl.node');
  for (const [from, name] of [[library, 'libtdjson.dylib'], [addon, 'tdl.node']]) {
    await copyFile(from, join(folder, name));
    await chmod(join(folder, name), 0o755);
  }
}
