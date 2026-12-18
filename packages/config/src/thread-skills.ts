import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { boundProfile, digest, sourceKey, workflowKey, type BoundProfile, type TeamFile } from '@flow/shared';
import { checkedFolder, listFolder, readMaterial } from './layers.js';
import { checkedText, pinnedDirectory, sourceDigest } from './server-sources.js';

function slots(codex: string, initialize = false) {
  const root = pinnedDirectory(checkedFolder(codex))();
  const parent = join(root, 'flow-threads');
  if (initialize && !lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { mode: 0o700 });
  return checkedFolder(parent);
}
function inspect(base: string, id: string) {
  const root = checkedFolder(join(checkedFolder(base), boundProfile.shape.slot.parse(id)));
  if (readdirSync(root).join() !== 'skills') throw new Error('Unexpected thread files');
  const folder = checkedFolder(join(root, 'skills'));
  const names = listFolder(folder, 20);
  if (names.join() !== readdirSync(folder).sort().join()) throw new Error('Unexpected thread files');
  const files = names.flatMap(name => readMaterial(root, 'skills/' + workflowKey.parse(name)));
  const paths = new Set(files.map(file => file.path));
  for (const file of files) if (file.directory) {
    const dir = checkedFolder(join(root, file.path));
    if (readdirSync(dir).some(name => !paths.has(file.path + '/' + name))) throw new Error('Unexpected nested files');
  }
  const identity = (path: string) => {
    const stat = lstatSync(path);
    return [path, stat.dev, stat.ino, stat.birthtimeMs];
  };
  const seal = sourceDigest(JSON.stringify([identity(root), identity(folder), files]));
  return { root, folder, files, names, seal };
}
function release(parent: string, id: string, seal: string, marker: string) {
  const stored = checkedText(parent, id + '.sha256', 64);
  if (stored.text !== seal || stored.fingerprint !== marker) throw new Error('Changed thread receipt');
  const tree = inspect(parent, id);
  if (tree.seal !== seal) throw new Error('Changed thread files');
  for (const file of tree.files.reverse()) {
    const path = join(tree.root, sourceKey.parse(file.path));
    if (realpathSync(path) !== path) throw new Error('Replaced skill path');
    if (file.directory) rmdirSync(path);
    else unlinkSync(path);
  }
  rmdirSync(tree.folder);
  rmdirSync(tree.root);
  if (checkedText(parent, id + '.sha256', 64).fingerprint !== marker) throw new Error('Changed thread receipt');
  unlinkSync(join(parent, id + '.sha256'));
}

// Each new app-server instance receives an independent skill tree. The client
// sees descriptors at thread/start and explicit skill inputs at turn/start.
export function stageThreadSkills(codex: string, slot: string, selected: TeamFile[][]) {
  const parent = slots(codex, true);
  const check = pinnedDirectory(parent);
  const id = boundProfile.shape.slot.parse(slot);
  const home = join(parent, id);
  mkdirSync(home, { mode: 0o700 });
  const root = pinnedDirectory(home);
  const identity = (path: string) => {
    const stat = lstatSync(path);
    return sourceDigest(JSON.stringify([stat.dev, stat.ino, stat.birthtimeMs, stat.isDirectory()]));
  };
  const created: [string, boolean, string][] = [];
  try {
    mkdirSync(join(home, 'skills'), { mode: 0o700 });
    created.push(['skills', true, identity(join(home, 'skills'))]);
    if (selected.length > 20) throw new Error('Too many skills');
    for (const skill of selected) {
      const name = workflowKey.parse(skill[0]?.path.split('/')[1]);
      const prefix = 'skills/' + name;
      if (!skill.some(file => !file.directory && file.path === prefix + '/SKILL.md')) throw new Error('Missing skill');
      for (const file of skill) {
        if (file.path !== prefix && !file.path.startsWith(prefix + '/')) throw new Error('Mismatched skill');
        const path = join(root(), sourceKey.parse(file.path));
        checkedFolder(dirname(path));
        if (file.directory) mkdirSync(path, { mode: 0o700 });
        else writeFileSync(path, file.text, { flag: 'wx', mode: 0o400 });
        created.push([file.path, file.directory, identity(path)]);
      }
    }
    const tree = inspect(check(), id);
    const wanted = new Map(selected.flat().map(file => [file.path, file]));
    if (tree.files.length !== wanted.size || tree.files.some(file => wanted.get(file.path)?.text !== file.text ||
        wanted.get(file.path)?.directory !== file.directory || file.executable)) throw new Error('Changed copy');
    writeFileSync(join(check(), id + '.sha256'), tree.seal, { flag: 'wx', mode: 0o600 });
    const marker = checkedText(check(), id + '.sha256', 64);
    return { home, seal: tree.seal, close: () => release(check(), id, tree.seal, marker.fingerprint) };
  } catch (error) {
    try {
      for (const [relative, folder, stamp] of created.reverse()) {
        const path = join(root(), relative);
        if (realpathSync(path) !== path || identity(path) !== stamp) break;
        if (folder) rmdirSync(path);
        else unlinkSync(path);
      }
      rmdirSync(root());
    } catch { /* Keep unexpected files for diagnosis. */ }
    throw error;
  }
}

export function threadSkills(codex: string, input: BoundProfile) {
  const profile = boundProfile.parse(input);
  const tree = inspect(slots(codex), profile.slot);
  if (tree.seal !== profile.seal || tree.names.join() !== profile.skills.map(item => item.name).sort().join())
    throw new Error('Unverified skill tree');
  const requested = profile.skills.flatMap(skill => skill.requested ?
    [{ name: skill.name, path: join(tree.folder, skill.name, 'SKILL.md'),
      digest: sourceDigest(tree.files.find(file => file.path === 'skills/' + skill.name + '/SKILL.md')!.text) }] : []);
  return { home: tree.root, requested };
}

export function recoverThreadSkills(codex: string) {
  const base = slots(codex, true);
  let failed = false;
  for (const name of listFolder(base, 256)) {
    const id = boundProfile.shape.slot.safeParse(name);
    if (!id.success) {
      if (!name.endsWith('.sha256') || !boundProfile.shape.slot.safeParse(name.slice(0, -7)).success ||
          lstatSync(join(base, name), { throwIfNoEntry: false })) failed = true;
      continue;
    }
    try {
      const { text, fingerprint } = checkedText(base, id.data + '.sha256', 64);
      release(base, id.data, digest.parse(text), fingerprint);
    } catch { failed = true; }
  }
  return !failed;
}
