import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { citation, repositorySlot, type Citation, type RepositorySlot } from '@flow/shared';

// The only source files used by the repository adapter are these local examples.
export function trainingFiles(id: string) {
  const catalog = id === 'catalog-api';
  if (!catalog && id !== 'shipping-api') throw new Error('No training source');
  const code = catalog ? {
    'src/RefundService.ts': [
      'import { reservation } from "./orders";', 'export function refund(order: string) {',
      '  const item = reservation(order);', '  return item!.price;', '}',
    ],
    'src/CancelService.ts': [
      'import { reservation } from "./orders";', 'export function cancel(order: string) {',
      '  const item = reservation(order);', '  return item?.price ?? 0;', '}',
    ],
    'src/orders.ts': ['export const reservation = (id: string) => id === "deleted" ? undefined : { price: 700 };'],
  } : {
    'src/RefundService.ts': [
      'import { cancel } from "./CancelService";', 'export function refund(order: string) {',
      '  return cancel(order);', '}',
    ],
    'src/CancelService.ts': [
      'import { shipment } from "./orders";', 'export function cancel(order: string) {',
      '  const parcel = shipment(order);', '  if (!parcel) {', '    throw new Error("Shipment not found");', '  }',
      '  return parcel.fee;', '}',
    ],
    'src/orders.ts': ['export const shipment = (id: string) => id === "deleted" ? undefined : { fee: 230 };'],
  };
  const note = catalog ? 'Перед возвратом проверьте резерв товара.' : 'Сначала проверьте состояние отправления.';
  const memory = '---\nscope: repo\nrepo: ' + id + '\n---\n\n- ' + note + ' <!-- id:m-team-' + id +
    ' src:file/guide by:reviewer ok:team 2026-12-01 type:fact external:no -->\n';
  return { ...Object.fromEntries(Object.entries(code).map(([file, lines]) => [file, lines.join('\n') + '\n'])),
    '.flow/memory.md': memory } as Record<string, string>;
}

export function questionSlot(home: string, raw: RepositorySlot) {
  const { workspace, run, id, identity, commit } = repositorySlot.parse(raw);
  const root = join(realpathSync(home), workspace, 'worktrees', 'project-' + run, 'tree');
  const stat = lstatSync(root);
  if (!stat.isDirectory() || realpathSync(root) !== root ||
      createHash('sha256').update(JSON.stringify([root, stat.dev, stat.ino, stat.birthtimeMs])).digest('hex') !== identity)
    throw new Error('Unexpected checkout');
  const git = join(dirname(root), 'admin', '.git', 'worktrees', 'tree');
  const files = trainingFiles(id);
  const names = Object.keys(files).filter(name => name.startsWith('src/')).map(name => name.slice(4)).sort();
  for (const path of [join(root, 'src'), join(root, '.flow'), git]) {
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error('Linked project path');
  }
  if (readdirSync(root).sort().join() !== '.flow,.git,src' || readdirSync(join(root, 'src')).sort().join() !== names.join() ||
    readdirSync(join(root, '.flow')).join() !== 'memory.md') throw new Error('Unknown file');
  const expected = new Map(Object.entries(files).map(([name, text]) => [join(root, name), text]));
  expected.set(join(root, '.git'), 'gitdir: ' + git);
  expected.set(join(git, 'HEAD'), commit);
  expected.set(join(git, 'commondir'), '../..');
  expected.set(join(git, 'gitdir'), join(root, '.git'));
  for (const [path, text] of expected) {
    if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw new Error('Unexpected path');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.nlink !== 1 || file.size > 16384) throw new Error('Unexpected source');
      const value = readFileSync(fd, 'utf8');
      if (text.endsWith('\n') ? text !== value : normalize(text) !== normalize(value.trimEnd())) throw new Error('Unexpected source');
    } finally { closeSync(fd); }
  }
  return root;
}

export function trainingExcerpt(id: string, input: Citation) {
  const { file, line } = citation.parse(input);
  const lines = trainingFiles(id)[file]?.trimEnd().split('\n');
  if (!lines || line > lines.length) throw new Error('Missing project line');
  return { file, line, lines, start: 1 };
}
