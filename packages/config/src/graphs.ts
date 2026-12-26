import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { editableWorkflowId, Refusal, workflowDocument, type WorkflowDocument } from '@flow/shared';

const limit = 256 * 1024;
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const serialize = (graph: WorkflowDocument) => JSON.stringify(workflowDocument.parse(graph), null, 2) + '\n';
export const graphDigest = (graph: WorkflowDocument) => sha(serialize(graph));

export function graphFiles(home: string) {
  const root = join(home, 'workflows');
  const identity = (path: string) => {
    const info = lstatSync(path);
    if (!info.isDirectory()) throw new Error('Unsafe workflow directory');
    return [info.dev, info.ino].join('/');
  };
  const origin = [identity(home), identity(root)].join('/');
  function check() {
    if (origin !== [identity(home), identity(root)].join('/')) throw new Error('Workflow directory replaced');
  }
  function target(id: string, draft: boolean) {
    check();
    return join(root, editableWorkflowId.parse(id) + (draft ? '.draft.json' : '.json'));
  }
  function contents(path: string) {
    const before = lstatSync(path, { throwIfNoEntry: false });
    if (!before) return;
    if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw new Error('Unsafe workflow file');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || before.ino !== info.ino || before.dev !== info.dev || info.nlink !== 1 || info.size > limit) throw new Error('Workflow replaced');
      const bytes = readFileSync(fd);
      if (bytes.length !== before.size) throw new Error('Workflow changed');
      return { bytes, hash: sha(bytes) };
    } finally { closeSync(fd); }
  }
  function read(id: string, draft = true) {
    const file = contents(target(id, draft));
    if (!file) return;
    const graph = workflowDocument.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)));
    if (graph.id !== id) throw new Error('Wrong document');
    return { graph, hash: file.hash, digest: graphDigest(graph) };
  }
  function write(value: WorkflowDocument, draft: boolean, expected: string | null) {
    const graph = workflowDocument.parse(value);
    const path = target(graph.id, draft);
    const bytes = serialize(graph);
    if (Buffer.byteLength(bytes) > limit) throw new Error('Workflow too large');
    const temp = join(root, '.write-' + randomUUID() + '.tmp');
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      check();
      if ((contents(path)?.hash ?? null) !== expected) throw new Refusal('CONFLICT');
      if (contents(temp)?.hash !== sha(bytes)) throw new Error('Workflow changed');
      renameSync(temp, path);
    } catch (error) {
      try { check(); unlinkSync(temp); } catch { /* Never touch a replacement directory. */ }
      throw error;
    }
    return sha(bytes);
  }
  return {
    retract(id: string, expected: string, draft = false) {
      const path = target(id, draft);
      if (contents(path)?.hash !== expected) throw new Refusal('CONFLICT');
      check();
      unlinkSync(path);
    },
    read, write, draftHash: (id: string) => contents(target(id, true))?.hash,
    ids() {
      check();
      const names = readdirSync(root).flatMap(file => {
        const match = /^([a-z][a-z0-9-]{0,39})(?:\.draft)?\.json$/.exec(file);
        return match && editableWorkflowId.safeParse(match[1]).success ? [match[1]!] : [];
      });
      return [...new Set(names)].sort();
    },
  };
}
