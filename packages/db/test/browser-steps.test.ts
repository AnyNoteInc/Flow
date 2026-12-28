import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStorage, type Storage } from '../src/index.js';

let home: string, db: Storage;
const version = { revision: 1, digest: 'c'.repeat(64) };
const event = { source: 'sentry' as const, key: 'step', title: 'Пример', project: 'billing-api', time: new Date().toISOString() };
beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'flow-browser-steps-')));
  for (const name of ['state', 'backups']) mkdirSync(join(home, name), { recursive: true });
  db = await openStorage(home, { mode: 'replay', migrationsFolder: join(import.meta.dirname, '../migrations') });
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

function waiting() {
  const run = db.runs.enqueue('journal', event, 0, version).run;
  db.runs.claim(1, ['journal']);
  db.runs.bind(run.id, '41', 'workflow1');
  db.runs.complete(db.runs.begin(run.id, 'dispatch').id);
  const step = db.runs.begin(run.id, 'browser', 'site');
  return { run: run.id, step: step.id };
}

it('keeps a browser step only for its run, execution and graph, and drops the sealed address once it is done', () => {
  const { run, step } = waiting();
  const record = { stepId: step, runId: run, nodeId: 'site', executionId: '41', workflow: 'workflow1', graphDigest: version.digest,
    resumeCipher: new Uint8Array(92).fill(7) };
  for (const change of [{ executionId: '42' }, { nodeId: 'other' }, { graphDigest: 'd'.repeat(64) }])
    expect(() => db.browserSteps.begin({ ...record, ...change })).toThrow();
  expect(db.browserSteps.begin(record)).toMatchObject({ phase: 'open', attempts: 1 });
  expect(() => db.browserSteps.begin(record)).toThrow();
  db.runs.wait(run);
  expect(db.browserSteps.stranded().map(item => item.stepId)).toEqual([step]);
  db.browserSteps.phase(step, 'submit');
  expect(db.browserSteps.retry(step)).toMatchObject({ phase: 'open', attempts: 2 });
  // The application closed while the form was going: a restart does not forget that.
  db.browserSteps.phase(step, 'sending');
  db.browserSteps.unsent(step);
  expect(db.browserSteps.get(step)!.phase).toBe('working');
  db.browserSteps.phase(step, 'sending');
  db.browserSteps.phase(step, 'site');
  expect(db.browserSteps.retry(step)).toMatchObject({ phase: 'sending', attempts: 3 });
  db.browserSteps.phase(step, 'sent');
  db.browserSteps.phase(step, 'working');
  expect(db.browserSteps.retry(step)).toMatchObject({ phase: 'sent', attempts: 4 });
  db.runs.resume(run, { summary: 'Записано' });
  expect(db.browserSteps.stranded()).toEqual([]);
  db.browserSteps.done(step);
  const done = db.browserSteps.get(step)!;
  expect(done.phase).toBe('done');
  expect(done.resumeCipher.length).toBe(0);
});

it('forgets a step whose run went to another execution or ended', () => {
  const { run, step } = waiting();
  db.browserSteps.begin({ stepId: step, runId: run, nodeId: 'site', executionId: '41', workflow: 'workflow1', graphDigest: version.digest,
    resumeCipher: new Uint8Array(92) });
  expect(db.browserSteps.stranded()).toHaveLength(1);
  db.runs.finish(run, 'cancelled');
  expect(db.browserSteps.stranded()).toEqual([]);
  // The cancelled run's step keeps no sealed address either.
  expect(db.browserSteps.get(step)!.resumeCipher.length).toBe(92);
  db.browserSteps.finishRun(run);
  expect(db.browserSteps.get(step)!.phase).toBe('done');
  expect(db.browserSteps.get(step)!.resumeCipher.length).toBe(0);
});
