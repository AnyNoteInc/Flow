import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { testProfiles, verifyStorage } from './stage-three.mjs';

// Check again after shutdown so the window and both Node network guards
// have flushed their records. A missing log is not evidence of isolation.
export async function verifyRun(home) {
  await verifyStorage(home);
  const logs = join(home, 'logs');
  const names = (await readdir(logs, { recursive: true })).filter(path => /\.(?:jsonl|log)$/.test(path));
  const entries = await Promise.all(names.map(name => readFile(join(logs, name), 'utf8')));
  assert.ok(entries.some(text => text.includes('core.start')), 'Missing core log');
  assert.equal(entries.some(text => text.includes('network.blocked')), false, 'Blocked network attempt');
}

// Every communication scenario runs twice, including in the packaged replay
// archive. Existing mail and transfer tests also keep their stage 2 upgrade.
export function stageFourProfiles(name, options, exercise) {
  testProfiles(name, options, exercise, [0, 3]);
}

export function regressionProfiles(name, options, exercise) {
  testProfiles(name, options, exercise, [0, 2, 3]);
}
