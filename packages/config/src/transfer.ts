import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, fstatSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse, stringify } from 'smol-toml';
import { portableSettings, transferName, type PortableSettings } from '@flow/shared';
import { checkedText, pinnedDirectory, sourceDigest } from './server-sources.js';

const limit = 1_048_576;
const name = transferName.value;
type Sensitive = (value: string) => boolean;
function check(raw: string, sensitive: Sensitive) {
  // Literal references are the only permitted credential-shaped strings.
  if (!raw || Buffer.byteLength(raw) > limit || sensitive(raw.replace(/\$\{secret:(sentry|jira|gitlab)\}/g, '')))
    throw new Error('Invalid settings snapshot');
}
function decode(text: string, sensitive: Sensitive) {
  check(text, sensitive);
  const value = portableSettings.parse(parse(text));
  // Check parsed values too, including escaped characters in TOML strings.
  check(JSON.stringify(value), sensitive);
  return value;
}
export function serializeSettings(input: PortableSettings, sensitive: Sensitive) {
  const value = portableSettings.parse(input);
  const text = stringify(value).trimEnd() + '\n';
  if (!isDeepStrictEqual(decode(text, sensitive), value)) throw new Error('Lossy settings export');
  return text;
}

// Only the root file is transferable. No renderer-supplied path, symlink,
// hardlink, executable or user-selected directory is opened.
export function transferFile(home: string, sensitive: Sensitive) {
  const pinned = pinnedDirectory(home);
  const read = () => {
    const { text, fingerprint } = checkedText(pinned(), name, limit);
    return { value: decode(text, sensitive), fingerprint, digest: sourceDigest(text) };
  };
  function current() {
    if (!lstatSync(join(pinned(), name), { throwIfNoEntry: false })) return null;
    return read().fingerprint;
  }
  function write(value: PortableSettings, beforePublish?: () => void) {
    const root = pinned();
    const target = join(root, name);
    const expected = current();
    const text = serializeSettings(value, sensitive);
    const relative = 'transfer-' + randomUUID() + '.tmp';
    const tmp = join(root, relative);
    if (pinned() !== root) throw new Error('Changed export root');
    const fd = openSync(tmp, 'wx', 0o600);
    const handle = fstatSync(fd);
    function owned() {
      const stat = lstatSync(join(pinned(), relative));
      return stat.dev === handle.dev && stat.ino === handle.ino && stat.isFile() && stat.nlink === 1;
    }
    try {
      try {
        if (!owned()) throw new Error('Changed temporary file');
        writeFileSync(fd, text, 'utf8');
        fsyncSync(fd);
      } finally { closeSync(fd); }
      if (!owned() || checkedText(pinned(), relative, limit).text !== text) throw new Error('Changed output');
      beforePublish?.();
      if (current() !== expected || !owned() || checkedText(pinned(), relative, limit).text !== text)
        throw new Error('Changed export');
      renameSync(tmp, target);
      return name;
    } catch (error) {
      try { if (owned()) unlinkSync(tmp); } catch { /* Never follow a replaced temporary path. */ }
      throw error;
    }
  }
  return { read, write };
}
