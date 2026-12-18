import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { until } from './support/workflow.mjs';
import { launch } from './support/launch.mjs';

const options = { timeout: 150_000 };
const playback = { engine: true, sentry: true };
const pending = () => window.flow.inbox.list({ status: 'pending' });
const draftList = () => window.flow.inbox.drafts();
const getRun = (page, id) => page.evaluate(key => window.flow.runs.get(key), id);
const link = 'https://gitlab.invalid/demo/billing/-/merge_requests/241';

test('Sentry → reviewed change → one simulated GitLab MR and an unsent Mattermost draft, also after restart', options, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-delivery-'));
  let desktop;
  try {
    desktop = await launch(home, playback);
    const page = await desktop.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    const card = page.getByRole('article', { name: 'Повторная оплата' });
    await card.waitFor({ timeout: 60_000 });
    const [first] = await page.evaluate(pending);
    const { runId } = first;
    assert.equal(first.content.issue, 'PAY-241');
    assert.equal(first.content.target.branch, 'flow/payment-' + runId);
    assert.equal((await getRun(page, runId)).delivery, undefined);
    assert.deepEqual(await page.evaluate(draftList), []);
    await card.locator('.decision-target summary').click();
    await card.getByText('flow/payment-' + runId + ' → main').waitFor();
    await card.getByRole('button', { name: 'Править' }).click();
    const patch = 'Проверено. Повторное списание исключено.';
    await card.getByRole('textbox', { name: 'Черновик ответа в Mattermost' }).fill(patch);
    await card.getByRole('button', { name: 'Сохранить черновик' }).click();
    await card.getByText(patch, { exact: true }).waitFor();
    const [{ id, version, digest }] = await page.evaluate(pending);
    await card.getByRole('button', { name: 'Принять' }).click();
    await page.locator('.run-detail > header [data-run=completed]').waitFor({ timeout: 60_000 });
    await page.getByRole('heading', { name: 'Тестовый MR !241' }).waitFor();
    const draft = patch + '\n\n' + link;
    assert.equal(await page.getByLabel('Текст черновика').textContent(), draft);
    const run = await getRun(page, runId);
    assert.deepEqual(run.steps.slice(-4).map(step => step.kind), ['decision', 'publish', 'draft', 'cleanup']);
    assert.equal(run.steps.filter(step => step.kind === 'publish').length, 1);
    assert.deepEqual(run.delivery.target, first.content.target);
    assert.match(run.delivery.commit, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
    assert.equal(run.delivery.stage, 'draft');
    assert.equal(run.delivery.mode, 'replay');
    assert.equal(run.delivery.mr.url, link);
    assert.equal(run.delivery.text, draft);
    await assert.rejects(page.evaluate(command => window.flow.inbox.decide(command),
      { id, version, digest, decision: 'approve' }));
    assert.deepEqual(await page.evaluate(draftList), [{ runId, result: run.delivery }]);
    assert.deepEqual(errors, []);
    await desktop.close();
    desktop = undefined;

    desktop = await launch(home, playback);
    const reopened = await desktop.firstWindow();
    await reopened.getByRole('navigation', { name: 'Входящие' }).getByRole('link', { name: 'Сообщения' }).click();
    assert.equal(await reopened.getByLabel('Текст черновика').textContent(), draft);
    await reopened.getByText('Сообщение не отправлено').waitFor();
    await reopened.locator('.drafts').getByRole('link', { name: 'Открыть прогон' }).click();
    await reopened.locator('.run-detail > header [data-run=completed]').waitFor();
    assert.deepEqual((await getRun(reopened, runId)).delivery, run.delivery);
    assert.deepEqual(await reopened.evaluate(draftList), [{ runId, result: run.delivery }]);
    assert.deepEqual(await reopened.evaluate(pending), []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('a changed worktree between review and approval stops publication', options, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-modified-'));
  let desktop;
  try {
    desktop = await launch(home, playback);
    const page = await desktop.firstWindow();
    const card = page.getByRole('article', { name: 'Повторная оплата' });
    await card.waitFor({ timeout: 60_000 });
    const [{ runId }] = await page.evaluate(pending);
    await writeFile(join(home, 'workspace', 'worktrees', runId, 'checkout.json'), '{}\n');
    await card.getByRole('button', { name: 'Принять' }).click();
    await until(page, async run => (await window.flow.runs.get(run)).status === 'cancelled', runId);
    assert.deepEqual(await page.evaluate(pending), []);
    assert.deepEqual(await page.evaluate(() => window.flow.inbox.list({ status: 'approved' })), []);
    assert.equal((await getRun(page, runId)).delivery, undefined);
    assert.deepEqual(await page.evaluate(draftList), []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('a new signed-in training user cannot edit, return or approve a former session review', options, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-pair-ownership-'));
  let desktop;
  try {
    desktop = await launch(home, playback);
    const page = await desktop.firstWindow();
    const card = await until(page, async () => (await window.flow.inbox.list({ status: 'pending' }))
      .find(item => item.content.kind === 'change'), undefined, 65_000);
    const { id, version, digest, runId } = card;
    await page.evaluate(async () => {
      await window.flow.auth.signOut({ pendingOnly: false });
      await window.flow.auth.signIn({ method: 'chatgpt' });
    });
    for (const action of [{ decision: 'edit', patch: 'Новый черновик' }, { decision: 'return', patch: 'Исправить' },
      { decision: 'approve' }]) await assert.rejects(page.evaluate(command => window.flow.inbox.decide(command),
      { id, version, digest, ...action }));
    const run = await getRun(page, runId);
    assert.equal(run.status, 'cancelled');
    assert.equal(run.steps.filter(item => item.kind === 'develop').length, 2);
    assert.equal(run.delivery, undefined);
    assert.deepEqual(await page.evaluate(draftList), []);
  } finally { await desktop?.close(); await rm(home, { recursive: true, force: true }); }
});
