import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { launch } from './support/launch.mjs';

async function until(page, probe, expected) {
  for (let i = 0; i < 240; i++) {
    const value = await page.evaluate(probe);
    if (expected(value)) return value;
    await delay(250);
  }
  const status = await page.evaluate(async () => ({
    engine: (await window.flow.engine.status()).state,
    runs: (await window.flow.runs.list()).map(r => r.status),
    events: (await window.flow.logs.list()).length,
  }));
  assert.fail('Timed out waiting for an approval transition ' + JSON.stringify(status));
}

test('recorded issue opens an approval, protects revisions and resumes the same n8n execution after feedback', {
  timeout: 150_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-approval-'));
  let desktop;
  try {
    desktop = await launch(home, { engine: true, sentry: true });
    const page = await desktop.firstWindow();
    const pending = () => window.flow.inbox.list({ status: 'pending' });
    const [first] = await until(page, pending, list => list.length > 0);
    assert.equal(first.content.issue, 'PAY-241');
    assert.equal(first.content.round, 2);
    assert.ok(first.content.diff.includes('preventDuplicateCharge'));
    const send = command => page.evaluate(value => window.flow.inbox.decide(value), command);
    const original = { id: first.id, version: first.version, digest: first.digest };
    await assert.rejects(send({ ...original, decision: 'return', patch: ' ' }));
    await assert.rejects(send({ ...original, decision: 'edit', patch: 'Authorization: Bearer synthetic' }));
    const card = page.getByRole('article', { name: 'Повторная оплата' });
    const badge = page.locator('.flow-nav-link[href="#/inbox"] .flow-badge');
    await badge.filter({ hasText: /^1$/ }).waitFor();
    await card.getByRole('button', { name: 'Править' }).click();
    const corrected = 'Изменённый ответ. Проходит basic test. Проверены поля token: string; password: string;';
    await card.getByRole('textbox', { name: 'Черновик ответа в Mattermost' }).fill(corrected);
    await card.getByRole('button', { name: 'Сохранить черновик' }).click();
    await card.getByText(corrected, { exact: true }).waitFor();
    await assert.rejects(send({ ...original, decision: 'approve' }));
    const [edited] = await page.evaluate(pending);
    assert.equal(edited.content.draft, corrected);
    await card.getByRole('button', { name: 'Вернуть', exact: true }).click();
    await card.getByRole('textbox', { name: 'Комментарий разработчику' }).fill('Проверь повтор после подтверждения.');
    await card.getByRole('button', { name: 'Вернуть с комментарием' }).click();
    const [revised] = await until(page, pending, list => list.length > 0 && list[0].id !== first.id);
    assert.equal(revised.content.round, 3);
    assert.equal(revised.content.draft, corrected);
    assert.equal(revised.runId, first.runId);
    await assert.rejects(send({ id: revised.id, version: revised.version, digest: revised.digest, decision: 'return', patch: 'Ещё раз' }));
    await card.getByText('Лимит доработок достигнут.', { exact: false }).waitFor();
    await card.getByRole('button', { name: 'Отклонить' }).click();
    await card.waitFor({ state: 'detached' });
    await assert.rejects(send({ id: revised.id, version: revised.version, digest: revised.digest, decision: 'approve' }));
    await until(page, () => window.flow.runs.list(), list => list[0]?.status === 'completed');
    assert.deepEqual(await page.evaluate(pending), []);
    // The edited draft contains credential-like assignments. It may be
    // reviewed by a person but should not be passed to an automatic summary.
    await badge.waitFor({ state: 'detached' });
    const run = await page.evaluate(id => window.flow.runs.get(id), first.runId);
    assert.equal(run.steps.filter(step => step.kind === 'develop').length, 3);
    assert.equal(run.steps.filter(step => step.kind === 'approval').length, 2);
    assert.equal(run.steps.some(step => step.kind === 'publish'), false);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});
