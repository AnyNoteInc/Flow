import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { appBundleId, deniedApps } from '@flow/shared';

/**
 * S7-13: the bundle ids computer use is denied — the running build's own, read from the Info.plist of the app it runs
 * in, so that a build under another name is covered too, and always both ids Flow may run under (org.flow.desktop,
 * com.github.Electron): a development build must not control an installed Flow, nor the other way round.
 */
export function ownBundleIds(executable = process.execPath, platform = process.platform): string[] {
  if (platform !== 'darwin') return deniedApps([]);
  try {
    // …/Name.app/Contents/MacOS/Name → …/Name.app/Contents/Info.plist
    const text = readFileSync(join(dirname(dirname(executable)), 'Info.plist'), 'utf8');
    const id = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]{1,255})<\/string>/.exec(text)?.[1]?.trim();
    return deniedApps(id && appBundleId.safeParse(id).success ? [id] : []);
  } catch { return deniedApps([]); }
}
