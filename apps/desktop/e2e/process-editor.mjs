import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { dailyMailGraph } from '@flow/shared';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

// S8-11 in the rehearsal build: live wiring, the real n8n, company-codex.mjs in place of Codex.
async function open(home) {
  const desktop = await launchCompany(home, await companyPackage());
  const page = await desktop.firstWindow();
  page.setDefaultTimeout(30_000);
  await until(page, async () => (await window.flow.engine.status()).state === 'ready', undefined, 90_000);
  await until(page, async () => (await window.flow.chat.state('main')).route);
  return { desktop, page };
}
const save = (page, graph) => page.evaluate(async graph => {
  const { draft } = await window.flow.workflows.get(graph.id);
  return window.flow.workflows.saveDraft({ graph, expected: { revision: draft.revision, digest: draft.digest } });
}, graph);
/** Checks the draft and publishes it the way the page and the Inbox do. */
const publish = (page, id) => page.evaluate(async id => {
  const { workflows, inbox } = window.flow;
  const { draft: { revision, digest } } = await workflows.get(id), target = { id, version: { revision, digest } };
  const started = Date.now(), checked = await workflows.test({ ...target, testId: crypto.randomUUID() }), took = Date.now() - started;
  if (!checked.ok) throw new Error('The check failed: ' + JSON.stringify(checked));
  const card = (await workflows.requestPublication({ ...target, action: 'publish' })).id;
  const { version, digest: signature, content } = (await inbox.publications()).find(item => item.id === card);
  const decided = await inbox.decidePublication({ id: card, version, digest: signature, decision: 'approve' });
  if (decided.status !== 'approved') throw new Error('Not approved');
  return { took, content, version: target.version };
}, id);
async function run(page, workflowId, version) {
  await until(page, async id => (await window.flow.workflows.get(id)).deployment === 'ready', workflowId, 60_000);
  const { runId } = await page.evaluate(input => window.flow.runs.start(input), { workflowId, version });
  await until(page, async id => !['queued', 'running', 'waiting'].includes((await window.flow.runs.get(id)).status), runId, 90_000);
  const detail = await page.evaluate(id => window.flow.runs.get(id), runId);
  assert.equal(detail.status, 'completed');
  const outputs = await page.evaluate(({ runId, ids }) => Promise.all(ids.map(stepId => window.flow.runs.output({ runId, stepId }))), { runId, ids: detail.steps.map(step => step.id) });
  return { detail, steps: detail.steps.map((step, i) => ({ ...step, output: outputs[i] })) };
}
const notes = page => page.evaluate(async () => (await window.flow.inbox.memory({ generation: (await window.flow.chat.state('main')).generation })).map(card => card.proposal));
const recorded = async home => (await readFile(join(home, 'state/rehearsal.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));

test('S8-11: a process from a template is edited, checked for longer than 25 seconds, published and run; its answers are kept whole',
  { timeout: 420_000, skip: process.platform !== 'darwin' && 'The pilot platform is macOS' }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-editor-'));
    let desktop, page;
    try {
      ({ desktop, page } = await open(home));
      const { graph } = await page.evaluate(() => window.flow.workflows.create({ kind: 'template', template: 'day' }));
      const [agent, result] = graph.nodes;
      const link = 'Прочитай https://docs.example.invalid/plan и составь план. Не торопись.';
      await assert.rejects(save(page, { ...graph, nodes: [{ ...agent, parameters: { ...agent.parameters, prompt: 'Открой http://docs.example.invalid' } }, result] }));
      await save(page, { ...graph, trigger: { kind: 'manual' }, nodes: [{ ...agent, parameters: { ...agent.parameters, prompt: link } }, { ...result, parameters: { channel: 'memory' } }] });
      const { took, content, version } = await publish(page, graph.id);
      assert.ok(took > 26_000, 'The check took ' + took);
      assert.match(content.changes.join(' '), /памят/);
      assert.equal(content.mailbox, undefined);

      // A site the person allows for the browser is none of this process's business.
      await page.evaluate(() => window.flow.browser.setSite({ site: 'docs.example.com', policy: 'allow' }));
      const { detail, steps } = await run(page, graph.id, version);
      const [, first, last] = steps;
      assert.equal(first.summary.length, 500);
      assert.ok(first.output.length > 900 && first.output.startsWith(first.summary));
      assert.equal(last.output, first.output);
      assert.match(last.summary, /Заметка ждёт решения/);
      assert.deepEqual((await notes(page)).map(({ scope, source, text }) => [scope, source.external, text === first.output]),
        [[{ kind: 'workflow', key: graph.id }, 'yes', true]]);
      const turns = (await recorded(home)).filter(item => item.prompt?.startsWith('Событие прогона'));
      // The check has no tools; the run has those of the role.
      assert.deepEqual(turns.map(item => item.tools), [false, true]);

      // The page of the run shows the whole answer, the page of the process its own runs.
      await page.evaluate(id => { window.location.hash = '#/processes?run=' + id; }, detail.id);
      await page.getByText('Результат целиком').first().click();
      await page.getByText(first.output, { exact: true }).first().waitFor();
      await run(page, graph.id, version);
      assert.deepEqual((await page.evaluate(workflowId => window.flow.runs.recent({ workflowId, limit: 1 }), graph.id)).length, 1);
      assert.equal((await page.evaluate(workflowId => window.flow.runs.recent({ workflowId, limit: 50 }), graph.id)).at(-1).id, detail.id);

      // A copy is a draft of its own and can be deleted; a process that was published stays.
      const copy = await page.evaluate(id => window.flow.workflows.create({ kind: 'copy', id }), graph.id);
      assert.equal(copy.graph.nodes[0].parameters.prompt, link);
      const remove = (id, { revision, digest }) => page.evaluate(input => window.flow.workflows.remove(input), { id, expected: { revision, digest } });
      assert.deepEqual(await remove(copy.graph.id, { ...copy, digest: 'f'.repeat(64) }), { ok: false, reason: 'changed' });
      assert.deepEqual(await remove(copy.graph.id, copy), { ok: true });
      assert.deepEqual(await remove(graph.id, version), { ok: false, reason: 'published' });
      assert.deepEqual((await page.evaluate(() => window.flow.workflows.list())).map(item => item.id).filter(id => id.startsWith(graph.id)), [graph.id]);
      await page.evaluate(() => { window.location.hash = '#/processes'; });
      await page.getByRole('link', { name: 'Открыть схему «' + graph.name + '»' }).waitFor();
    } finally {
      await desktop?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });

/** Answers in place of okno in the home folder of the test profile: Node under the name the application starts. */
async function recordedMailbox(home, messages) {
  const binary = join(home, '.local/bin/perry'), config = join(home, 'Library/Application Support/okno/config.toml');
  await Promise.all([binary, config].map(file => mkdir(dirname(file), { recursive: true })));
  await copyFile(process.execPath, binary, constants.COPYFILE_FICLONE);
  await writeFile(config, '# rehearsal\n', { mode: 0o600 });
  await mkdir(join(home, 'mcp'), { recursive: true });
  await writeFile(join(home, 'mcp/okno.toml'), '[mcp_servers.okno]\ncommand = ' + JSON.stringify(binary) + '\nargs = ["tools", "okno", "mcp", "serve"]\n', { mode: 0o600 });
  await writeFile(join(home, 'letters.json'), JSON.stringify(messages));
  // `perry tools okno mcp serve` runs in the home folder, so Node takes this file for its program.
  await writeFile(join(home, 'tools'), `
    const { readFileSync } = require('node:fs');
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'okno', version: '1' } } :
        { content: [], structuredContent: { messages: JSON.parse(readFileSync('letters.json', 'utf8')), capped: false } };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
    });
  `);
}
const letter = (id, subject, minutesAgo) => ({ id, unread: false, received: new Date(Date.now() - minutesAgo * 60_000).toISOString(), from: 'Вера Летова', subject,
  untrusted_preview: '-----BEGIN UNTRUSTED DATA-----\nПроверить расчёты до пятницы.\n-----END UNTRUSTED DATA-----' });

test('S8-11: a copy of the mail summary reads recorded letters, gives them to a closed agent and offers the result as a note',
  { timeout: 420_000, skip: process.platform !== 'darwin' && 'The pilot platform is macOS' }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-letters-'));
    let desktop, page;
    try {
      const mailbox = [letter('m1', 'Сверка PAY-123', 90), letter('m2', 'Отчёт за декабрь', 60)];
      await recordedMailbox(home, mailbox);
      ({ desktop, page } = await open(home));
      const copy = await page.evaluate(async graph => {
        await window.flow.workflows.saveDraft({ graph, expected: null });
        return window.flow.workflows.create({ kind: 'copy', id: graph.id });
      }, dailyMailGraph('okno'));
      assert.deepEqual(copy.graph.nodes.map(node => node.type), ['letters', 'agent', 'draft']);
      assert.equal(copy.graph.trigger.kind, 'schedule');
      const [letters, ...rest] = copy.graph.nodes;
      await save(page, { ...copy.graph, nodes: [{ ...letters, parameters: { ...letters.parameters, since: 'run' } }, ...rest] });
      const { content, version } = await publish(page, copy.graph.id);
      assert.equal(content.mailbox, 'okno');
      assert.match(content.changes.join(' '), /Exchange/);
      assert.doesNotMatch(await readFile(join(home, 'state/rehearsal.jsonl'), 'utf8'), /PAY-123/, 'The check opened the mailbox');

      const { detail, steps: [, read, agent, result] } = await run(page, copy.graph.id, version);
      assert.equal(read.summary, 'Прочитанных писем — 2.');
      assert.match(read.output, /Вера Летова · Отчёт за декабрь — Сводка письма «Отчёт за декабрь»\.\n.*Сверка PAY-123/);
      assert.equal(agent.summary, 'Отчёт готов');
      assert.match(agent.output, /Писем: 2\.$/);
      assert.match(result.summary, /^Итог готов\. Заметка ждёт решения/);
      // The history anybody of this computer can read holds no text of a letter.
      assert.doesNotMatch(JSON.stringify(detail), /PAY-123|Летова|Разобрано/);
      assert.deepEqual((await notes(page)).map(item => item.scope), [{ kind: 'workflow', key: copy.graph.id }]);
      const turns = (await recorded(home)).filter(item => item.prompt?.includes('PAY-123'));
      assert.equal(turns.length, 2);
      assert.deepEqual(turns.map(item => [item.tools, item.ephemeral, item.sandbox]), [[false, true, 'read-only'], [false, true, 'read-only']]);

      // The next run gets only the letter the last one did not have.
      await writeFile(join(home, 'letters.json'), JSON.stringify([...mailbox, letter('m3', 'Новый договор', 5)]));
      const next = await run(page, copy.graph.id, version);
      assert.equal(next.steps[1].summary, 'Прочитанных писем — 1.');
      assert.match(next.steps[1].output, /Новый договор/);
      assert.doesNotMatch(next.steps[1].output, /PAY-123/);

      await page.evaluate(id => { window.location.hash = '#/processes?run=' + id; }, next.detail.id);
      await page.getByText('Результат целиком').first().click();
      await page.getByText(/Новый договор — Сводка/).first().waitFor();
      // The blocks have their own names, and a neutral line is nothing to remember.
      await page.locator('.run-steps strong').getByText('Сводка', { exact: true }).waitFor();
      assert.deepEqual(await page.locator('.run-steps strong').allTextContents(), ['Запуск процесса', 'Письма', 'Сводка', 'Результат']);
      assert.equal(await page.getByRole('button', { name: 'Запомнить', exact: true }).count(), 0);
    } finally {
      await desktop?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
