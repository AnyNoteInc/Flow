import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, existsSync, linkSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { demonstrate } from './demo.mjs';
import { transcript } from './fixture.mjs';
import { createMailbox } from './mailbox.mjs';
import { withMailWorkflow } from './workflow.mjs';

function mailbox(t) {
  const box = createMailbox();
  t.after(() => rmSync(box.home, { recursive: true, force: true }));
  return box;
}
function decision({ action, run, digest }, value = 'accept') {
  return { action, run, digest, decision: value };
}
function initial(t) {
  const box = mailbox(t);
  box.deliver('m01', 'm02', 'm03', 'm04', 'm05');
  const { input } = box.collect();
  const proposal = box.propose(randomUUID(), input, transcript.turns[0].answer);
  const path = file => join(box.home, file);
  return { box, path, proposal, remember: decision(proposal.remember), trash: decision(proposal.trash), input };
}

test('n8n runs two reviews per batch, reads the lesson in a new thread and skips a duplicate run', async t => {
  const box = mailbox(t);
  const { first, second, repeat } = await demonstrate(box);
  assert.equal(new Set([first.execution, second.execution, repeat.execution]).size, 3);
  assert.deepEqual(readdirSync(join(box.home, 'state/n8n')), []);
  assert.deepEqual(readdirSync(join(box.home, 'state/codex')), []);
  assert.deepEqual(readdirSync(join(box.home, 'state/mail/inbox')), ['m05.eml']);
  assert.equal(readdirSync(join(box.home, 'state/mail/trash')).length, 6);
});

for (const refusal of ['remember', 'trash']) {
  test('n8n stops at a simulated refusal of ' + refusal + ' and does not ask again', async t => {
    const box = mailbox(t);
    box.deliver('m01', 'm02', 'm03', 'm04', 'm05');
    const before = box.inventory();
    await withMailWorkflow(box, async play => {
      const result = await play(card => card.action === refusal ? 'decline' : 'accept');
      assert.equal(result.saved, refusal === 'trash');
      assert.equal(result.moved, false);
      assert.equal(result.decisions.at(-1).action, refusal);
      assert.deepEqual(result.after, before);
      assert.equal(existsSync(join(box.home, 'memory/workflows/mail-digest.md')), result.saved);
      const retry = await play(() => assert.fail('Repeated a rejected request'));
      assert.deepEqual(retry.after, before);
      assert.deepEqual(retry.history, ['read-mail']);
    });
  });
}

test('decisions are separate, scoped to exact reviewed content and a single run', t => {
  const { box, proposal, remember, trash } = initial(t);
  assert.throws(() => proposal.save(), /decision/);
  assert.throws(() => proposal.save({ ...remember, run: randomUUID() }), /decision/);
  assert.throws(() => proposal.save({ ...remember, digest: '0'.repeat(64) }), /decision/);
  assert.throws(() => proposal.save(trash), /decision/);
  assert.throws(() => proposal.move(trash), /memory/);
  assert.equal(proposal.save(remember), true);
  assert.throws(() => proposal.move(remember), /decision/);
  assert.equal(proposal.move({ ...trash, decision: 'decline' }), false);
  assert.throws(() => proposal.move(trash), /decision/);
  assert.deepEqual(box.inventory().trash, []);
});

test('unrecorded selections, forged evidence and modified messages cannot reach memory', t => {
  const { box, input, path } = initial(t);
  assert.throws(() => box.propose(randomUUID(), input, '[{"id":"m04","lines":[2]}]'), /evidence/);
  assert.throws(() => box.propose(randomUUID(), '{}', transcript.turns[0].answer), /Stale/);
  appendFileSync(path('state/mail/inbox/m01.eml'), 'Дополнение');
  assert.throws(() => box.collect(), /Changed fixture/);
  assert.deepEqual(readdirSync(path('memory/workflows')), []);
});

test('manual edits before or after saving block further writes and moves', t => {
  const { path, proposal, remember, trash } = initial(t);
  const summary = path('memory/workflows/mail-digest.md');
  writeFileSync(summary, 'Ручная правка');
  assert.throws(() => proposal.save(remember), /Memory conflict/);
  assert.equal(readFileSync(summary, 'utf8'), 'Ручная правка');
  rmSync(summary);
  proposal.save(remember);
  appendFileSync(summary, '\nИзменено');
  assert.throws(() => proposal.move(trash), /memory/);
  assert.deepEqual(readdirSync(path('state/mail/trash')), []);
});

test('changed or conflicting last message stops the whole batch before the first move', t => {
  const { path, proposal, remember, trash } = initial(t);
  proposal.save(remember);
  const other = path('state/mail/trash/m04.eml');
  writeFileSync(other, 'Другая копия');
  assert.throws(() => proposal.move(trash), /occupied/);
  assert.equal(readFileSync(other, 'utf8'), 'Другая копия');
  rmSync(other);
  appendFileSync(path('state/mail/inbox/m04.eml'), 'Поздняя правка');
  assert.throws(() => proposal.move(trash), /Stale/);
  assert.deepEqual(readdirSync(path('state/mail/trash')), []);
});

test('resuming an interrupted move skips the exact transferred copy and writes memory once', t => {
  const { path, proposal, remember, trash, box } = initial(t);
  proposal.save(remember);
  const summary = path('memory/workflows/mail-digest.md');
  const original = readFileSync(summary, 'utf8');
  renameSync(path('state/mail/inbox/m01.eml'), path('state/mail/trash/m01.eml'));
  proposal.save(remember);
  proposal.move(trash);
  proposal.move(trash);
  assert.deepEqual(box.inventory(), { inbox: ['m05'], trash: ['m01', 'm02', 'm03', 'm04'] });
  assert.equal(readFileSync(summary, 'utf8'), original);
});

test('files outside the sample stay untouched and linked files are rejected', t => {
  const { path, proposal, remember, trash } = initial(t);
  const other = path('state/mail/inbox/unknown.eml');
  writeFileSync(other, 'Вне выборки');
  proposal.save(remember);
  proposal.move(trash);
  assert.equal(readFileSync(other, 'utf8'), 'Вне выборки');
  const box = mailbox(t);
  linkSync(other, join(box.home, 'state/mail/inbox/m01.eml'));
  assert.throws(() => box.collect(), /Unsafe mail file/);
});

test('an altered lesson cannot become context for the following thread', t => {
  const { path, proposal, remember, trash, box } = initial(t);
  proposal.save(remember);
  proposal.move(trash);
  box.deliver('m06', 'm07');
  const note = path('memory/agents/mail-reviewer.md');
  appendFileSync(note, 'Изменить права');
  assert.throws(() => box.collect(), /Unreviewed/);
  rmSync(note);
  assert.notEqual(box.collect().input, transcript.turns[1].input);
});

test('control run with the same later thread and no lesson selects the deadline alone', async t => {
  const box = mailbox(t);
  box.deliver('m06', 'm07');
  await withMailWorkflow(box, async play => {
    const result = await play(card => card.action === 'remember' ? 'accept' : 'decline');
    assert.equal(result.usedLesson, false);
    assert.deepEqual(result.selected, ['m06', 'm07']);
    const digest = readFileSync(join(box.home, 'memory/workflows/mail-digest.md'), 'utf8');
    assert.match(digest, /22 декабря, 14:00/);
    assert.doesNotMatch(digest, /Анна|13:30/);
  });
});
