import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, readdirSync, readSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { agentHeader, documentText, profileDocument, skillHeader, workflowKey, type ProfileDocument, type ProfileSave } from '@flow/shared';
import { checkedFolder, listFolder, parseMaterial, readMaterial, type LayerItem } from './layers.js';
import { activeWrites } from './profile-writes.js';
import { parseFile } from './parser.js';
import { checkedText, pinnedDirectory, sourceDigest } from './server-sources.js';

export function profilePath(kind: ProfileSave['kind'], id: string) {
  const name = workflowKey.parse(id);
  return kind === 'skill' ? 'skills/' + name + '/SKILL.md' : 'agents/' + name + '.md';
}

export function profileContent(item: LayerItem) {
  const { kind, name } = item.info;
  if (kind !== 'profile' && kind !== 'skill') throw new Error('Unsupported file');
  const path = profilePath(kind, name);
  const markdown = documentText.parse(item.files.find(file => file.path === path)?.text);
  const file = parseFile(path, markdown);
  if (typeof file !== 'object' || !('header' in file)) throw new Error('Missing metadata');
  let details: ProfileDocument;
  if (kind === 'profile') {
    const header = agentHeader.parse(file.header);
    details = profileDocument.parse({
      kind, name: header.name, title: header.title ?? name, model: header.model, skills: header.skills ?? [],
      mcp: header.mcp ?? [], sandbox: header.sandbox ?? 'read-only', computerUse: header.computer_use ?? false,
      instructions: file.content,
    });
  } else {
    const { description, name } = skillHeader.parse(file.header);
    details = profileDocument.parse({ kind, name, description, instructions: file.content });
  }
  if (details.name !== name) throw new Error('Mismatched profile name');
  return { markdown, details };
}

export function saveProfile(home: string, input: Pick<ProfileSave, 'name' | 'kind' | 'markdown'>, previous: string | null,
  sensitive: (value: string) => boolean, check: () => void) {
  const { name, kind, markdown } = input;
  const path = profilePath(kind, name);
  const file = { path, directory: false, text: markdown };
  const item = parseMaterial({ kind: 'user' }, kind === 'profile' ? [file] :
    [{ path: 'skills/' + name, directory: true, text: '' }, file], sensitive);
  profileContent(item);
  if (Buffer.byteLength(markdown) > 65536) throw new Error('Document too large');
  const root = pinnedDirectory(home)();
  if (kind === 'skill' && previous !== null) {
    const contents = readMaterial(root, 'skills/' + name);
    const bytes = contents.reduce((total, file) => total + Buffer.byteLength(file.path === path ? markdown : file.text), 0);
    if (bytes > 524288) throw new Error('Material exceeds limit');
  }
  const base = pinnedDirectory(checkedFolder(join(root, path.split('/')[0]!)));
  const target = join(root, path);
  check();
  const folder = dirname(target);
  // Never adopt attachments from an existing directory without a verified main file.
  const creating = kind === 'skill' && previous === null;
  if (previous === null && listFolder(base()).length >= 128) throw new Error('Directory full');
  if (creating) mkdirSync(folder, { mode: 0o700 });
  const pin = pinnedDirectory(checkedFolder(folder));
  function verify() {
    listFolder(base()); pin();
    if (creating && readdirSync(folder).some(file => !activeWrites.has(join(folder, file)))) throw new Error('Unexpected skill contents');
    const before = lstatSync(target, { throwIfNoEntry: false });
    if ((before ? sourceDigest(checkedText(root, path).text) : null) !== previous) throw new Error('Profile changed');
  }
  const temp = join(pin(), '.flow-' + randomUUID() + '.tmp');
  try {
    verify();
    const fd = openSync(temp, 'wx+', 0o600);
    activeWrites.add(temp);
    try {
      writeFileSync(fd, markdown);
      fsyncSync(fd);
      if (kind === 'profile' || previous !== null) check();
      verify();
      const current = lstatSync(temp);
      const original = fstatSync(fd);
      const bytes = Buffer.alloc(Buffer.byteLength(markdown));
      if (current.ino !== original.ino || current.dev !== original.dev || current.nlink !== 1 ||
          !current.isFile() || current.size !== bytes.length || readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length ||
          !bytes.equals(Buffer.from(markdown))) throw new Error('Changed temporary file');
    } finally { closeSync(fd); }
    verify();
    renameSync(temp, target);
  } catch (error) {
    try {
      if (activeWrites.has(temp)) unlinkSync(join(pin(), basename(temp)));
      if (creating) rmdirSync(pin());
    } catch { /* Never remove a replaced or non-empty folder. */ }
    throw error;
  } finally { activeWrites.delete(temp); }
}
