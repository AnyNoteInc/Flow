import { expect, it } from 'vitest';
import { unfinishedEdits } from './unfinished-edits';

const base = { revision: 1, digest: 'a'.repeat(64) }, next = { revision: 2, digest: 'b'.repeat(64) };

it('gives the text back to the account that typed it and to nobody else', () => {
  let owner: string | undefined;
  const store = unfinishedEdits(() => owner);
  // Typed before Codex told who is signed in.
  const { person } = store.read('plan');
  store.keep({ id: 'plan', person, edits: { base, text: 'раньше входа' } });
  owner = 'anna';
  expect(store.read('plan')).toEqual({ person, unfinished: { base, text: 'раньше входа' } });
  owner = undefined;
  expect(store.read('plan').person).toBe(person);

  owner = 'boris';
  const other = store.read('plan');
  expect(other).toEqual({ person: expect.not.stringMatching(person) });
  // The page of the last account answers late.
  store.keep({ id: 'plan', person, edits: { base, text: 'чужое' } });
  expect(store.read('plan')).toEqual(other);
  owner = undefined;
  expect(store.read('plan')).toEqual(other);
  owner = 'anna';
  expect(store.read('plan')).toEqual({ person, unfinished: { base, text: 'раньше входа' } });
});

it('moves the edits on top of the version just saved, and drops them when nothing is unsaved', () => {
  const store = unfinishedEdits(() => 'anna'), { person } = store.read('plan');
  store.keep({ id: 'plan', person, edits: { base, text: 'дальше' } });
  store.saved('plan', next, { revision: 9, digest: base.digest });
  expect(store.read('plan').unfinished?.base).toEqual(base);
  store.saved('plan', base, next);
  expect(store.read('plan').unfinished).toEqual({ base: next, text: 'дальше' });
  store.keep({ id: 'plan', person, edits: null });
  expect(store.read('plan')).toEqual({ person });
  store.keep({ id: 'plan', person, edits: { base, text: 'ещё' } });
  store.forget('plan');
  expect(store.read('plan')).toEqual({ person });
});
