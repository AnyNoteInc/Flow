import assert from 'node:assert/strict';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { dailyMailGraph } from '@flow/shared';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { choose } from './support/select.mjs';
import { saved, tile, until } from './support/workflow.mjs';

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

test('S8-11: a person builds a process on the canvas by pointer and keyboard, checks, publishes and runs it and reads what each block answered',
  { timeout: 420_000, skip: process.platform !== 'darwin' && 'The pilot platform is macOS' }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-canvas-'));
    const errors = [];
    let desktop, page;
    try {
      ({ desktop, page } = await open(home));
      page.on('pageerror', error => errors.push(error.message));
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 860));
      const button = name => page.getByRole('button', { name, exact: true });
      const panel = name => page.getByRole('complementary', { name, exact: true });
      const field = name => page.getByRole('textbox', { name, exact: true });
      const order = () => page.locator('.workflow-tile strong').allTextContents();
      const becomes = expected => until(page, names => [...document.querySelectorAll('.workflow-tile strong')].map(item => item.textContent).join() === names, expected.join());
      const handle = (id, side) => page.locator('.react-flow__node[data-id="' + id + '"] .react-flow__handle.' + side);
      const middle = async item => { const { x, y, width, height } = await item.boundingBox(); return [x + width / 2, y + height / 2]; };
      async function drag(from, to) {
        await page.mouse.move(...from);
        await page.mouse.down();
        await page.mouse.move(from[0] + 15, from[1] + 15, { steps: 4 });
        await page.mouse.move(...to, { steps: 12 });
        await page.mouse.up();
      }

      // From an empty canvas, without any connection.
      await page.getByRole('link', { name: 'Процессы', exact: true }).click();
      await button('Создать процесс').click();
      await page.getByRole('dialog', { name: 'Новый процесс' }).getByRole('button', { name: /С нуля/ }).click();
      await tile(page, 'Агент').waitFor();
      const id = await page.evaluate(() => new URLSearchParams(window.location.hash.split('?')[1]).get('workflow'));
      const draft = () => page.evaluate(async key => (await window.flow.workflows.get(key)).draft, id);
      await field('Название процесса').fill('Разбор недели');

      // The keyboard adds a block from the palette and stays on it.
      await button('Добавить блок').focus();
      await page.keyboard.press('Enter');
      await panel('Новый блок').waitFor();
      await page.locator('[data-step=draft]').focus();
      await page.keyboard.press('Enter');
      await becomes(['Запуск', 'Агент', 'Результат']);
      await until(page, () => document.activeElement?.dataset.tile === 'draft');

      // «+» on a link puts a block there; an unfinished one takes the keyboard and says what is missing.
      await button('Добавить блок после «Агент»').click();
      await page.locator('[data-step=agent]').click();
      await becomes(['Запуск', 'Агент', 'Агент 2', 'Результат']);
      await page.locator('.workflow-tile[data-problem]').getByText('Заполните это поле.').waitFor();
      await until(page, () => document.activeElement?.tagName === 'TEXTAREA');
      await page.keyboard.type('Проверь отчётт');
      await page.keyboard.press('Backspace');
      assert.equal(await field('Инструкция').inputValue(), 'Проверь отчёт');
      await field('Название').fill('Проверка');
      await becomes(['Запуск', 'Агент', 'Проверка', 'Результат']);
      await saved(page);

      // A link from the start to a block makes it the first one; undo and redo bring the order back and forth.
      await drag(await middle(handle('@start', 'source')), await middle(handle('agent-2', 'target')));
      await becomes(['Запуск', 'Проверка', 'Агент', 'Результат']);
      await tile(page, 'Проверка').focus();
      await page.keyboard.press('Meta+z');
      await becomes(['Запуск', 'Агент', 'Проверка', 'Результат']);
      await page.keyboard.press('Meta+Shift+z');
      await becomes(['Запуск', 'Проверка', 'Агент', 'Результат']);
      await button('Отменить').click();
      await becomes(['Запуск', 'Агент', 'Проверка', 'Результат']);
      // A link that would break the rules says why. Without a panel the whole chain is in view.
      await page.keyboard.press('Escape');
      await page.locator('.side-panel').waitFor({ state: 'hidden' });
      await drag(await middle(handle('draft', 'source')), await middle(handle('agent', 'target')));
      await page.getByText('«Результат» может быть только последним.').waitFor();
      await button('Понятно').click();
      assert.deepEqual(await order(), ['Запуск', 'Агент', 'Проверка', 'Результат']);

      // A tile is moved by hand, a copy appears beside its block, Delete removes it.
      const [x, y] = await middle(tile(page, 'Проверка'));
      const before = (await draft()).graph.nodes[1].position;
      await drag([x, y], [x, y + 120]);
      await tile(page, 'Проверка').focus();
      await page.keyboard.press('Meta+d');
      await becomes(['Запуск', 'Агент', 'Проверка', 'Проверка 2', 'Результат']);
      await tile(page, 'Проверка 2').focus();
      await page.keyboard.press('Delete');
      await becomes(['Запуск', 'Агент', 'Проверка', 'Результат']);
      await saved(page);
      const { graph } = await draft();
      assert.ok(graph.nodes[1].position[1] > before[1] + 60, 'The tile did not move: ' + graph.nodes[1].position);
      // A block from the palette is dropped on the canvas; there is one «Браузер» and it is removed again.
      await button('Добавить блок').click();
      await page.locator('[data-step=browser]').dragTo(page.locator('.react-flow__pane'), { targetPosition: { x: 40, y: 400 } });
      await panel('Браузер').waitFor();
      await button('Удалить блок').click();
      await becomes(['Запуск', 'Агент', 'Проверка', 'Результат']);
      await saved(page);

      // Everything is there after the window is opened again.
      await page.reload();
      await tile(page, 'Проверка').click();
      assert.equal(await field('Инструкция').inputValue(), 'Проверь отчёт');
      assert.deepEqual((await draft()).graph, graph);

      // Somebody else saved meanwhile: nothing is lost before the person chooses.
      const elsewhere = project => page.evaluate(async ({ id, project }) => {
        const { revision, digest, graph } = (await window.flow.workflows.get(id)).draft;
        await window.flow.workflows.saveDraft({ graph: { ...graph, project }, expected: { revision, digest } });
      }, { id, project });
      await field('Инструкция').fill('Проверь отчёт. Не торопись.');
      await elsewhere('alpha');
      await button('Оставить мои правки').click();
      await saved(page);
      assert.deepEqual([(await draft()).graph.project, (await draft()).graph.nodes[1].parameters.prompt], ['personal', 'Проверь отчёт. Не торопись.']);
      await field('Инструкция').fill('Лишнее');
      await elsewhere('beta');
      await button('Взять новую версию').click();
      await saved(page);
      assert.equal(await field('Инструкция').inputValue(), 'Проверь отчёт. Не торопись.');
      assert.equal((await draft()).graph.project, 'beta');

      // One button: check, publish, run. The stand-in for Codex takes its time over the second block. The tiles show where the check is, and the panel what a block answered.
      await button('Проверить').click();
      await page.locator('.workflow-tile[data-state=running]').getByText('Проверка', { exact: true }).waitFor({ timeout: 60_000 });
      await button('Опубликовать').waitFor({ timeout: 90_000 });
      assert.equal(await page.locator('.workflow-tile[data-state=completed]').count(), 3);
      const checked = page.getByRole('region', { name: 'Ответ в проверке' });
      await checked.getByText(/^Разобрано\./).waitFor();
      await button('Опубликовать').click();
      await page.getByRole('article', { name: 'Публикация · Разбор недели' }).getByRole('button', { name: 'Опубликовать' }).click();
      await page.getByText(/Решение принято/).waitFor();
      await page.evaluate(key => { window.location.hash = '#/processes?workflow=' + key; }, id);
      await button('Запустить').click({ timeout: 60_000 });
      await page.locator('.workflow-tile[data-state=completed]').nth(2).waitFor({ timeout: 60_000 });
      await tile(page, 'Проверка').click();
      const answer = page.getByRole('region', { name: 'Ответ в этом прогоне' }).locator('.step-answer');
      await until(page, () => document.querySelector('.step-answer')?.textContent.length > 900);
      assert.match(await answer.textContent(), /Писем: 0\.$/);
      assert.equal(await field('Инструкция').getAttribute('readonly'), '');

      // The page of the process keeps the last answer beside the settings.
      await page.getByRole('link', { name: 'К процессу' }).click();
      await tile(page, 'Агент').click();
      await until(page, () => document.querySelector('.step-answer')?.textContent.length > 900);
      await page.getByRole('region', { name: 'Последний прогон' }).getByText(/^Готово/).waitFor();
      assert.deepEqual(errors, []);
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
      // The built-in summary shows what it does and why it does not change, and leads to a copy that does.
      await page.evaluate(graph => window.flow.workflows.saveDraft({ graph, expected: null }), dailyMailGraph('okno'));
      await page.evaluate(() => { window.location.hash = '#/processes?workflow=daily-mail'; });
      await page.locator('.workflow-tile button').nth(1).click();
      await page.getByText(/Этот процесс встроенный/).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Добавить блок' }).count(), 0);
      await page.getByRole('button', { name: 'Скопировать и изменить' }).click();
      await tile(page, 'Письма').click();
      await page.getByRole('combobox', { name: 'Почта' }).getByText('Exchange через okno').waitFor();
      await tile(page, 'Сводка').click();
      await page.getByText(/поэтому агент закрыт/).waitFor();
      const copy = await page.evaluate(async () => (await window.flow.workflows.get(new URLSearchParams(window.location.hash.split('?')[1]).get('workflow'))).draft);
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

test('S8-11: a window closed right after typing gives the text back, also a text that cannot be saved',
  { timeout: 240_000, skip: process.platform !== 'darwin' && 'The pilot platform is macOS' }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-unsaved-'));
    let desktop, page;
    try {
      ({ desktop, page } = await open(home));
      await page.evaluate(() => window.flow.settings.set('general', { tray: true }));
      const { graph } = await page.evaluate(() => window.flow.workflows.create({ kind: 'template', template: 'day' }));
      const field = name => page.getByRole('textbox', { name, exact: true });
      const show = async () => {
        await page.evaluate(id => { window.location.hash = '#/processes?workflow=' + id; }, graph.id);
        await tile(page, graph.nodes[0].name).click();
        await field('Инструкция').waitFor();
      };
      const reopen = async () => {
        await page.close();
        assert.equal(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0);
        const opened = desktop.waitForEvent('window');
        await desktop.evaluate(({ app }) => { app.emit('activate'); });
        page = await opened;
        page.setDefaultTimeout(30_000);
        await page.getByRole('heading', { level: 1 }).first().waitFor();
        await show();
      };
      const stored = () => page.evaluate(async id => (await window.flow.workflows.get(id)).draft.graph.nodes[0].parameters.prompt, graph.id);
      await show();
      await field('Инструкция').fill('Составь план и не торопись.');
      await reopen();
      assert.equal(await field('Инструкция').inputValue(), 'Составь план и не торопись.');
      await saved(page);
      assert.equal(await stored(), 'Составь план и не торопись.');

      // A text that cannot be saved is there again with its reason, and nothing of it reached the disk.
      await field('Инструкция').fill('Невидимое\u200b слово');
      await page.getByText('После «Невидимое» есть невидимый символ. Сотрите его.').first().waitFor();
      await reopen();
      assert.equal(await field('Инструкция').inputValue(), 'Невидимое\u200b слово');
      await page.getByText('После «Невидимое» есть невидимый символ. Сотрите его.').first().waitFor();
      assert.equal(await stored(), 'Составь план и не торопись.');
      assert.equal((await readFile(join(home, 'workflows', graph.id + '.draft.json'), 'utf8')).includes('Невидимое'), false);
      await field('Инструкция').fill('');
      await reopen();
      assert.equal(await field('Инструкция').inputValue(), '');
      await field('Инструкция').fill('Готово');
      await saved(page);
      await reopen();
      assert.equal(await field('Инструкция').inputValue(), 'Готово');
      assert.equal(await page.evaluate(async id => (await window.flow.workflows.get(id)).unfinished, graph.id), undefined);
    } finally {
      await desktop?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });

test('S8-10, S8-11: «Ожидание» is put into a process, asks for what is missing, and the run waits for the page it names',
  { timeout: 300_000, skip: process.platform !== 'darwin' && 'The pilot platform is macOS' }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-wait-')), errors = [];
    let build = 'Сборка идёт', desktop, page;
    const site = createServer((_, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>Сборка магазина</title><h1>' + build + '</h1>');
    }).listen(0, '127.0.0.1');
    await once(site, 'listening');
    const url = 'http://127.0.0.1:' + site.address().port + '/build';
    try {
      ({ desktop, page } = await open(home));
      page.on('pageerror', error => errors.push(error.message));
      const { graph } = await page.evaluate(async () => {
        const { graph, revision, digest } = await window.flow.workflows.create({ kind: 'template', template: 'day' });
        return window.flow.workflows.saveDraft({ graph: { ...graph, trigger: { kind: 'manual' } }, expected: { revision, digest } });
      });
      const parameters = () => page.evaluate(async id => (await window.flow.workflows.get(id)).draft.graph.nodes.find(node => node.type === 'wait')?.parameters, graph.id);
      const list = name => page.getByRole('combobox', { name, exact: true });
      await page.evaluate(id => { window.location.hash = '#/processes?workflow=' + id; }, graph.id);
      await page.getByRole('button', { name: 'Добавить блок', exact: true }).click();
      await page.locator('[data-step=wait]').click();
      // It takes its place by itself, and nothing of it is saved until it says what to wait for.
      await page.locator('.workflow-tile[data-problem]').getByText('Нужен адрес целиком').waitFor();
      assert.equal(await parameters(), undefined);

      const link = page.getByRole('textbox', { name: 'Ссылка' });
      await link.fill(url);
      await page.keyboard.press('Enter');
      await page.getByText('Сборка магазина', { exact: true }).waitFor();
      await choose(list('Когда продолжить'), { label: 'Появится текст' });
      await page.locator('.workflow-tile[data-problem]').getByText('Допишите условие.').waitFor();
      await page.getByRole('textbox', { name: 'Текст', exact: true }).fill('Готово');
      await choose(list('Как часто проверять'), { label: 'Раз в 5 минут' });
      await choose(list('Сколько ждать'), { label: '4 часа' });
      await saved(page);
      const expected = { subject: { kind: 'page', url, login: false }, rule: { kind: 'contains', text: 'Готово' }, everyMinutes: 5, timeoutMinutes: 240 };
      assert.deepEqual(await parameters(), expected);
      if (process.env.FLOW_E2E_SHOTS) for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({ path: join(process.env.FLOW_E2E_SHOTS, 'wait-' + colorScheme + '.png') });
      }
      // An undo shows in the fields too, and the same settings are there after the window is opened again.
      await page.getByRole('button', { name: 'Отменить', exact: true }).click();
      await until(page, () => document.querySelector('[aria-label="Сколько ждать"]')?.textContent.includes('1 день'));
      await page.getByRole('button', { name: 'Вернуть', exact: true }).click();
      await saved(page);
      await page.reload();
      await tile(page, 'Ожидание').click();
      await page.getByRole('textbox', { name: 'Текст', exact: true }).waitFor();
      assert.equal(await page.getByRole('textbox', { name: 'Текст', exact: true }).inputValue(), 'Готово');
      assert.equal(await link.inputValue(), url);
      assert.deepEqual(await parameters(), expected);

      const { content, version } = await publish(page, graph.id);
      assert.match(content.changes.join('\n'), new RegExp('Ожидание следит: ' + url.replaceAll('.', '\\.')));
      await until(page, async id => (await window.flow.workflows.get(id)).deployment === 'ready', graph.id, 60_000);
      const { runId } = await page.evaluate(input => window.flow.runs.start(input), { workflowId: graph.id, version });
      const waits = await until(page, async () => {
        const { generation } = await window.flow.chat.state('main');
        const item = (await window.flow.watches.list({ generation })).find(({ creator }) => creator === 'process');
        return item?.checkedAt && { generation, id: item.id };
      }, undefined, 60_000);
      assert.equal((await page.evaluate(id => window.flow.runs.get(id), runId)).finishedAt ?? null, null);
      build = 'Готово';
      assert.equal((await page.evaluate(input => window.flow.watches.check(input), waits)).ok, true);
      await until(page, async id => (await window.flow.runs.get(id)).status === 'completed', runId, 90_000);
      assert.deepEqual(errors, []);
    } finally {
      await desktop?.close();
      site.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
