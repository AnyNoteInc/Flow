import { lstatSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { workflowFile } from '@flow/shared';
import builtIn from './defaults/sentry-fix.json' with { type: 'json' };

export const issueWorkflowPath = 'workflows/sentry-fix.json';

// In the isolated demo the only graph eligible to run is the exact, reviewed
// built-in example. User-edited workflows stay local pending human publication.
export function readIssueWorkflow(home: string) {
  if (!lstatSync(join(home, 'workflows')).isDirectory()) throw new Error('Unsafe workflow directory');
  const path = join(home, issueWorkflowPath);
  try { writeFileSync(path, JSON.stringify(builtIn, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > 65536) throw new Error('Invalid workflow file');
  const definition = workflowFile.parse(JSON.parse(readFileSync(path, 'utf8')));
  if (!isDeepStrictEqual(definition, builtIn)) throw new Error('Unpublished changes');
  return definition;
}
