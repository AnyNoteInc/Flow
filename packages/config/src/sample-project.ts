import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { citation, type Citation } from '@flow/shared';

const examples = {
  'src/orders.ts': [
    'export function lookup(id: string) {',
    '  return id === "deleted" ? undefined : { paymentId: id };',
    '}',
  ],
  'src/RefundService.ts': [
    'import { lookup } from "./orders";',
    'export function refund(orderId: string) {',
    '  const order = lookup(orderId);',
    '  return order!.paymentId;',
    '}',
  ],
  'src/CancelService.ts': [
    'import { lookup } from "./orders";',
    'export function cancel(orderId: string) {',
    '  const order = lookup(orderId);',
    '  if (!order) return "absent";',
    '  return order.paymentId;',
    '}',
  ],
};
function directories(home: string) {
  const workspace = join(home, 'workspace');
  const repos = join(workspace, 'repos');
  const base = join(repos, 'flow-questions');
  return [resolve(home), workspace, repos, base, join(base, 'src')];
}
function verify(home: string) {
  const folders = directories(home);
  const root = folders[3]!;
  if (folders.some(path => !lstatSync(path).isDirectory()) ||
      realpathSync(root) !== join(realpathSync(home), 'workspace', 'repos', 'flow-questions') ||
      readdirSync(root).join() !== 'src' || readdirSync(folders[4]!).sort().join() !== 'CancelService.ts,RefundService.ts,orders.ts')
    throw new Error('Unexpected project');
  for (const [file, value] of Object.entries(examples)) {
    const path = join(root, file);
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 2048 ||
        (process.platform !== 'win32' && (info.mode & 0o222))) throw new Error('Unsafe sample');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const actual = fstatSync(fd);
      if (!actual.isFile() || actual.ino !== info.ino || actual.dev !== info.dev || actual.nlink !== 1 ||
        actual.size !== info.size || readFileSync(fd, 'utf8') !== value.join('\n') + '\n') throw new Error('Modified sample');
    } finally { closeSync(fd); }
  }
  return root;
}
export function prepareQuestionProject(home: string) {
  const folders = directories(home);
  if (folders.slice(0, 3).some(path => !lstatSync(path).isDirectory())) throw new Error('Unsafe workspace');
  const root = folders[3]!;
  if (!lstatSync(root, { throwIfNoEntry: false })) {
    mkdirSync(root, { mode: 0o700 });
    mkdirSync(folders[4]!, { mode: 0o700 });
    for (const [file, value] of Object.entries(examples))
      writeFileSync(join(root, file), value.join('\n') + '\n', { mode: 0o400, flag: 'wx' });
  }
  return verify(home);
}
export function questionProject(home: string) { return verify(home); }
export function readCitation(home: string, target: Citation) {
  const { file, line } = citation.parse(target);
  verify(home);
  const lines = examples[file];
  if (line > lines.length) throw new Error('Unknown reference');
  return { file, line, start: 1, lines: [...lines] };
}
