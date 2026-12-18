import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileArea, settingsGroup, type FileArea, type SettingsGroup } from '@flow/shared';
import { stringify } from 'smol-toml';

export function settingsDirectory(home: string, area: FileArea) {
  if (!lstatSync(home).isDirectory()) throw new Error('Unsafe home');
  const target = join(home, fileArea.parse(area));
  if (area === 'exports') mkdirSync(target, { recursive: true, mode: 0o700 });
  if (!lstatSync(target).isDirectory()) throw new Error('Unsafe group directory');
  return target;
}

// Only the core supplies the projected fields. A renderer may select a group,
// never a destination or the values to write.
export function writeGroupExport(home: string, group: SettingsGroup, fields: Record<string, unknown>,
  sensitive: (text: string) => boolean) {
  const folder = settingsDirectory(home, 'exports');
  const name = settingsGroup.parse(group) + '-' + randomUUID() + '.toml';
  const content = stringify({ format: 1, group, [group]: fields });
  if (!Object.keys(fields).length || sensitive(content) || Buffer.byteLength(content) > 1024 * 1024)
    throw new Error('Unavailable export');
  const path = join(folder, name);
  const file = openSync(path, 'wx', 0o600);
  try {
    try { writeFileSync(file, content); fsyncSync(file); }
    finally { closeSync(file); }
  } catch (error) {
    unlinkSync(path);
    throw error;
  }
  return 'exports/' + name;
}
