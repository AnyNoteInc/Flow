import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';
import { choose } from './support/select.mjs';
import { openTab } from './support/navigate.mjs';

testProfiles('rejects edited templates, recovers the approved graph without a restart and preserves waiting decisions', {
  timeout: 125_000,
}, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-template-'));
  let app;
  try {
    const original = await readFile(new URL('../../../packages/config/src/defaults/sentry-fix.json', import.meta.url), 'utf8');
    const changed = JSON.stringify({ ...JSON.parse(original), name: 'unpublished' });
    const file = join(home, 'workflows', 'sentry-fix.json');
    await mkdir(join(home, 'workflows'));
    await writeFile(file, changed);
    app = await launch(home, { engine: true, sentry: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(20_000);
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 65_000 });
    const sample = page.locator('.sample-start');
    await sample.getByText(/Шаблон не загружен/).waitFor();
    assert.equal(await sample.getByRole('button', { name: 'Подать тестовую ошибку' }).isDisabled(), true);
    await assert.rejects(page.evaluate(() => window.flow.runs.start({ workflowId: 'sentry-fix' })));
    assert.deepEqual(await page.evaluate(() => window.flow.runs.list()), []);
    assert.equal(await readFile(file, 'utf8'), changed);

    await page.evaluate(async () => {
      const { generation } = await window.flow.chat.state('main');
      for (const [name, model] of [['developer', 'fast'], ['reviewer', 'detailed']]) {
        const rows = (await window.flow.profiles.list({ generation })).rows;
        const { path, digest, revision } = rows.find(row => row.name === name);
        const markdown = '---\nname: ' + name + '\nmodel: ' + model + '\nsandbox: ' +
          (name === 'developer' ? 'workspace-write' : 'read-only') + '\n---\nСверяй повторное списание.';
        const changed = await window.flow.profiles.save({ generation, name, kind: 'profile', markdown, expected: { path, digest, revision } });
        await window.flow.profiles.review({ generation, ref: { path: changed.path, digest: changed.digest, revision: changed.revision },
          action: 'approve' });
      }
    });
    await writeFile(file, original);
    await page.locator('[data-template=active]').waitFor();
    await openTab(page, 'Процессы', 'Прогоны');
    await page.locator('.run-list button').first().click();
    await page.getByRole('link', { name: 'Перейти во «Входящие»' }).waitFor();
    const [run] = await page.evaluate(() => window.flow.runs.list());
    const detail = await page.evaluate(id => window.flow.runs.get(id), run.id);
    const review = detail.steps.filter(step => step.kind === 'develop' || step.kind === 'review');
    assert.deepEqual(review.map(step => step.model), ['fast', 'detailed', 'fast', 'detailed']);
    assert.equal(new Set(review.map(step => step.threadId)).size, 4);
    assert.equal(detail.status, 'waiting');
    const [approval] = await page.evaluate(() => window.flow.inbox.list({ status: 'pending' }));
    assert.equal(approval.runId, detail.id);
    assert.match(review[1].summary, /Добавь регрессионный тест/);
    assert.match(review[3].summary, /Изменения приняты/);
    const { diff, tests, proof, round } = approval.content;
    assert.equal(round, 2);
    assert.equal(tests.length, 2);
    assert.match(diff, /\+  "checkRepeatedSubmit": true/);
    assert.deepEqual(proof, { author: review[2].threadId, reviewer: review[3].threadId,
      digest: createHash('sha256').update(JSON.stringify([run.id, round, review[2].threadId, diff, tests])).digest('hex') });
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await writeFile(file, changed);
    await page.locator('[data-template=lastValid]').waitFor();
    assert.equal((await page.evaluate(() => window.flow.inbox.list({ status: 'pending' })))[0].digest, approval.digest);
    await writeFile(file, original);
    await page.locator('[data-template=active]').waitFor();
    assert.equal((await page.evaluate(() => window.flow.runs.list())).length, 1);
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Codex и модели' }).click();
    await choose(page.getByRole('combobox', { name: 'Число слотов' }), '2');
    await page.getByText('Сохранено на этом устройстве', { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.flow.settings.get('codex'))).slots, 2);
    assert.equal((await page.evaluate(() => window.flow.engine.status())).slots, 2);
    await assert.rejects(page.evaluate(() => window.flow.settings.set('codex', { slots: 1000000 })), /INVALID_REQUEST/);
    await choose(page.getByRole('combobox', { name: 'Число слотов' }), '1');
    await page.getByText('Сохранено на этом устройстве', { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.flow.engine.status())).slots, 1);

    // The replay runtime and its one-use callback stay in process memory.
    // An old card must never approve a new execution after closing the app.
    await app.close();
    app = undefined;
    app = await launch(home, { engine: true, sentry: true });
    const reopened = await app.firstWindow();
    const trigger = reopened.getByRole('button', { name: 'Подать тестовую ошибку' });
    await trigger.waitFor({ timeout: 50_000 });
    const previous = await reopened.evaluate(id => window.flow.runs.get(id), run.id);
    assert.equal(previous.status, 'interrupted');
    const pending = () => window.flow.inbox.list({ status: 'pending' });
    assert.deepEqual(await reopened.evaluate(pending), []);
    const { id, version, digest } = approval;
    await assert.rejects(reopened.evaluate(command => window.flow.inbox.decide(command), {
      id, version, digest, decision: 'approve',
    }));
    await trigger.click();
    await reopened.getByRole('article', { name: 'Повторная оплата' }).waitFor({ timeout: 50_000 });
    const [fresh] = await reopened.evaluate(pending);
    assert.notEqual(fresh.runId, run.id);
    assert.notEqual(fresh.id, id);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
