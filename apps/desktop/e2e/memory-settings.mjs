import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';
import { until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';

testProfiles('memory settings apply only to new proven diagnostics and survive a restart', { timeout: 125_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-rules-'));
  let desktop;
  try {
    desktop = await launch(home, { engine: true });
    let page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    const session = () => until(page, async () => {
      const chat = await window.flow.chat.state('main');
      return chat.route && { generation: chat.generation };
    });
    const user = await session();
    const before = await page.evaluate(s => window.flow.memory.settings(s), user);
    assert.deepEqual(before.value.automatic, []);
    assert.equal(before.value.budget, 4000);
    const manual = { ...user, origin: { kind: 'manual', scope: { kind: 'workflow', key: 'engine-check' } }, text: 'Всегда сверяйте срок.' };
    assert.equal(await page.evaluate(input => window.flow.memory.suggest(input), manual), 'pending');
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Память', exact: true }).click();
    // S6-14: the recorded profile has no process CODEX_HOME and never signs in to one.
    const processes = page.getByRole('region', { name: 'Память Codex в процессах' });
    await processes.getByText('Недоступна', { exact: true }).waitFor();
    assert.ok(await processes.getByRole('button', { name: 'Сбросить память процессов' }).isDisabled());
    assert.equal(await processes.getByRole('button', { name: 'Войти для процессов' }).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.flow.memory.processes.status()), { account: 'unavailable' });
    await assert.rejects(page.evaluate(() => window.flow.memory.processes.login()));
    const budget = page.getByLabel('Объём контекста', { exact: true });
    const save = page.getByRole('button', { name: 'Сохранить правила' });
    await budget.fill('17000');
    assert.ok(await save.isDisabled());
    await budget.fill('0');
    await page.getByRole('switch', { name: 'Автопринятие · Процессы' }).click();
    await choose(page.getByLabel('День уборки'), '4');
    await choose(page.getByLabel('Время уборки'), '17');
    await save.click();
    await page.getByText('Правила памяти сохранены').waitFor();
    const updated = await page.evaluate(s => window.flow.memory.settings(s), user);
    assert.deepEqual(updated.value, { budget: 0, automatic: ['workflow'], cleanup: true, weekday: 4, hour: 17 });
    await assert.rejects(page.evaluate(input => window.flow.memory.configure(input), { ...user, ...before }));
    await assert.rejects(page.evaluate(input => window.flow.memory.configure(input), { ...updated, generation: user.generation + 1 }));
    assert.equal((await page.evaluate(s => window.flow.inbox.memory(s), user)).length, 1);
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 75_000 });
    const { runId } = await page.evaluate(() => window.flow.runs.start({ workflowId: 'engine-check' }));
    const note = await until(page, async s => (await window.flow.memory.list(s)).items.find(row => row.entry.confirmedBy === 'rule'), user);
    assert.equal(note.entry.source.id, runId);
    assert.equal(note.entry.source.external, 'no');
    assert.match(await readFile(join(home, 'memory/workflows/engine-check.md'), 'utf8'), /ok:rule/);
    const [card] = await page.evaluate(s => window.flow.inbox.memory(s), user);
    assert.equal(card.proposal.text, manual.text);
    await desktop.close();
    desktop = await launch(home);
    page = await desktop.firstWindow();
    const current = await session();
    assert.deepEqual(await page.evaluate(s => window.flow.memory.settings(s), current), updated);
    const [recovered] = await page.evaluate(async s => (await window.flow.memory.list(s)).items, current);
    assert.deepEqual(recovered.entry, note.entry);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});
