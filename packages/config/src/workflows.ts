import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { workflowFile } from '@flow/shared';
import builtIn from './defaults/sentry-fix.json' with { type: 'json' };

export const issueWorkflowPath = 'workflows/sentry-fix.json';
const previous = new Set([
  'bf82ab320d8b3f96e763c0a0a1040f916e3c2fc156ca5cf1d1ce5c089444099e', // Initial replay template
  '13eb76a6659cef99d9260ac9d7b722aada51ac2190319e4505fe939420501988', // Browser permission gate
]);
const current = JSON.stringify(builtIn, null, 2) + '\n';
const exclusive = { flag: 'wx', mode: 0o600 };

function read(path: string) {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > 65536) throw new Error('Invalid workflow file');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const file = fstatSync(fd);
    if (file.ino !== info.ino || file.dev !== info.dev || file.nlink !== 1 || file.size !== info.size) {
      throw new Error('Workflow changed');
    }
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

// Only byte-for-byte unmodified bundled versions may be upgraded. Keep a
// non-executable copy of the previous file next to it and recheck before rename.
function upgrade(path: string, source: string) {
  const target = path + '.' + randomUUID();
  writeFileSync(target + '.bak', source, exclusive);
  writeFileSync(target + '.tmp', current, exclusive);
  try {
    if (read(path) !== source) throw new Error('Workflow changed');
    renameSync(target + '.tmp', path);
  } catch (error) {
    unlinkSync(target + '.tmp');
    throw error;
  }
}

// User-edited workflows stay local pending human publication.
export function readIssueWorkflow(home: string, seed = true) {
  if (!lstatSync(home).isDirectory() || !lstatSync(join(home, 'workflows')).isDirectory()) {
    throw new Error('Unsafe workflow directory');
  }
  const path = join(home, issueWorkflowPath);
  if (seed) {
    try { writeFileSync(path, current, exclusive); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  let source = read(path);
  if (seed && previous.has(createHash('sha256').update(source).digest('hex'))) {
    upgrade(path, source);
    source = read(path);
  }
  const definition = workflowFile.parse(JSON.parse(source));
  if (!isDeepStrictEqual(definition, builtIn)) throw new Error('Unpublished changes');
  return definition;
}


// Render only the reviewed template's topology, never its executable parameters.
export function issueTopology() {
  const links: Record<string, { main: Array<Array<{ node: string }>> }> = builtIn.connections;
  return builtIn.nodes.map(node => ({
    id: node.id, name: node.name,
    next: (links[node.name]?.main.flat() ?? []).map(edge => builtIn.nodes.find(step => step.name === edge.node)!.id),
  }));
}
