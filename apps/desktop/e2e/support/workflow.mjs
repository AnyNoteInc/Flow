import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

export async function until(page, probe, value, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await page.evaluate(probe, value);
    if (result) return result;
    await delay(120);
  }
  assert.fail('Expected workflow transition was not observed');
}

export async function prepareSummary(page, update = {}) {
  await page.getByRole('link', { name: 'Процессы', exact: true }).click();
  await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 80_000 });
  await page.getByRole('button', { name: 'Создать сводку', exact: true }).click();
  await page.getByRole('button', { name: 'Протестировать' }).waitFor();
  return page.evaluate(async patch => {
    const { workflows, inbox } = window.flow;
    const { draft } = await workflows.get('morning-digest');
    const graph = { ...draft.graph, ...patch };
    const expected = graph.id === draft.graph.id ? { revision: draft.revision, digest: draft.digest } : null;
    const { revision, digest } = await workflows.saveDraft({ graph, expected });
    const target = { id: graph.id, version: { revision, digest } };
    const report = await workflows.test({ ...target, testId: crypto.randomUUID() });
    if (!report.ok) throw new Error('Synthetic rehearsal failed');
    const { id } = await workflows.requestPublication({ ...target, action: 'publish' });
    const card = (await inbox.publications()).find(item => item.id === id);
    const decided = await inbox.decidePublication({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' });
    if (decided.status !== 'approved') throw new Error('Synthetic approval failed');
    return target;
  }, update);
}

/** Checks the draft and publishes it the way the page and the Inbox do. Answers its version. */
export const publishDraft = (page, id) => page.evaluate(async id => {
  const { workflows, inbox } = window.flow;
  const { draft: { revision, digest } } = await workflows.get(id), target = { id, version: { revision, digest } };
  const checked = await workflows.test({ ...target, testId: crypto.randomUUID() });
  if (!checked.ok) throw new Error('The check failed: ' + JSON.stringify(checked));
  const request = (await workflows.requestPublication({ ...target, action: 'publish' })).id;
  const card = (await inbox.publications()).find(item => item.id === request);
  const decided = await inbox.decidePublication({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' });
  if (decided.status !== 'approved') throw new Error('Not approved');
  return target.version;
}, id);
