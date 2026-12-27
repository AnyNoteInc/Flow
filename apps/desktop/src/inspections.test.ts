import { viewReason } from '@flow/engine';
import { expect, it } from 'vitest';
import { inspections } from './inspections';

/** Work that ends when the test says so. */
function gate() {
  const log: string[] = [], ends = new Map<string, () => void>();
  const work = (name: string) => () => new Promise<string>(done => { log.push(name); ends.set(name, () => done(name)); });
  const end = async (name: string) => { ends.get(name)!(); await new Promise(done => setTimeout(done)); };
  return { log, work, end };
}

it('runs a few at a time, lets a newer request of a view replace one that waits, and answers equal ones once', async () => {
  const { log, work, end } = gate();
  const inspection = inspections(2, 4);
  let asked = 0;
  const ask = (name: string, view?: string, of = name, order = ++asked) => inspection(work(name), view ? { view, of, order } : undefined).catch(viewReason);
  const answers = [ask('a', 'local'), ask('b', 'local'), ask('c', 'local'), ask('d', 'log')];
  expect(log).toEqual(['a', 'b']);
  // One that runs goes on; the waiting one of the same view gives way, that of another does not.
  const newer = ask('e', 'local'), same = ask('f', 'local', 'e');
  expect(await answers[2]).toBe('replaced');
  // One asked for earlier that comes to the queue later does not push the newer one out.
  expect(await ask('late', 'local', 'late', 1)).toBe('replaced');
  const plain = ask('g'), more = ask('h'), many = ask('i');
  expect(await many).toBe('time');
  await end('a');
  expect(log).toEqual(['a', 'b', 'd']);
  // The place of a finished one goes to the next, not to a newcomer.
  void ask('j', 'files');
  await end('b');
  expect(log).toEqual(['a', 'b', 'd', 'e']);
  await end('d');
  await end('e');
  expect(await newer).toBe('e');
  expect(await same).toBe('e');
  await end('g');
  await end('h');
  expect([await plain, await more]).toEqual(['g', 'h']);
  expect(log).toEqual(['a', 'b', 'd', 'e', 'g', 'h', 'j']);
});

it('goes on after a failure', async () => {
  const inspection = inspections(1);
  await expect(inspection(() => Promise.reject(new Error('git failed')))).rejects.toThrow('git failed');
  expect(await inspection(async () => 'next')).toBe('next');
});
