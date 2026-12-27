import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';
import { proposeNote } from './support/memory.mjs';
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
    const manual = 'Всегда сверяйте срок.';
    assert.equal(await proposeNote(page, home, manual, { kind: 'workflow', key: 'engine-check' }), 'pending');
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Память', exact: true }).click();
    // S6-14: the recorded profile has no process CODEX_HOME and never signs in to one.
    const processes = page.getByRole('group', { name: 'Память Codex в процессах' });
    await processes.getByText(/^Недоступна/).waitFor();
    assert.equal(await processes.getByRole('button').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.flow.memory.processes.status()), { account: 'unavailable' });
    await assert.rejects(page.evaluate(() => window.flow.memory.processes.login()));
    // Every choice is saved at once. A rule set by an earlier version keeps working and stays when something else changes.
    const old = await page.evaluate(s => window.flow.memory.settings(s), user);
    await page.evaluate(input => window.flow.memory.configure(input), { ...user, ...old, value: { ...old.value, automatic: ['workflow'] } });
    await page.getByRole('button', { name: 'Общие', exact: true }).click();
    await page.getByRole('button', { name: 'Память', exact: true }).click();
    const saved = value => until(page, async ([s, value]) => {
      const settings = await window.flow.memory.settings(s);
      return Object.entries(value).every(([key, item]) => settings.value[key] === item) && settings;
    }, [user, value]);
    await choose(page.getByLabel('Сколько заметок получает процесс'), '0');
    await saved({ budget: 0 });
    await choose(page.getByLabel('День уборки'), '4');
    await saved({ weekday: 4 });
    await choose(page.getByLabel('Время уборки'), '17');
    const updated = await saved({ hour: 17 });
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
    assert.equal(card.proposal.text, manual);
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
