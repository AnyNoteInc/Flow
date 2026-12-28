import { becomes } from './becomes.mjs';

/** A small process of a released build, published the way a person does it: a draft, its trial run, the card in the Inbox. */
export async function publishNotes(page, id, servers) {
  const target = await page.evaluate(async ([id, servers]) => {
    const agent = { id: 'analyst', name: 'Разбор', type: 'agent', position: [0, 0],
      parameters: { role: 'analyst', model: 'default', prompt: 'Оставь комментарий к обращению.', ...(servers && { servers }) } };
    const { revision, digest } = await window.flow.workflows.saveDraft({ expected: null, graph: { schemaVersion: 1, id, name: 'Разбор обращений', project: 'demo', trigger: { kind: 'manual' },
      nodes: [agent, { id: 'message', name: 'Черновик', type: 'draft', position: [250, 0], parameters: { channel: 'general' } }],
      connections: { 'Разбор': { main: [[{ node: 'Черновик', type: 'main', index: 0 }]] } } } });
    return { id, version: { revision, digest } };
  }, [id, servers]);
  return { target, content: await approveNotes(page, target) };
}

/** The trial run of the version and the decision to publish it. Resolves with what the card said once the version works. */
export async function approveNotes(page, target) {
  const content = await page.evaluate(async target => {
    const { workflows, inbox } = window.flow;
    const report = await workflows.test({ ...target, testId: crypto.randomUUID() });
    if (!report.ok) throw new Error('The trial run failed: ' + report.reason);
    const request = await workflows.requestPublication({ ...target, action: 'publish' });
    const card = (await inbox.publications()).find(item => item.id === request.id);
    await inbox.decidePublication({ id: card.id, version: card.version, digest: card.digest, decision: 'approve' });
    return card.content;
  }, target);
  await becomes(page, async ({ id }) => (await window.flow.workflows.get(id)).deployment === 'ready', target, { timeout: 60_000 });
  return content;
}
