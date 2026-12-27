import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { choose, chosen } from './support/select.mjs';

async function persisted(home, folder, id) {
  const text = await readFile(join(home, 'logs', folder, id + '.jsonl'), 'utf8');
  assert.ok(!/Bearer |"signature"|resumeToken|preventDuplicateCharge|data:image|iVBORw0KGgo|"\[скрыто\]"(?=,"event")/i.test(text));
  return text.trimEnd().split('\n').map(line => JSON.parse(line));
}

test('run journal follows approval and links every step, real thread ID and session without leaking the evidence', {
  timeout: 135_000,
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-journal-'));
  let desktop;
  try {
    desktop = await launch(home, { engine: true, sentry: true });
    const page = await desktop.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    page.setDefaultTimeout(12_000);
    const card = page.getByRole('article', { name: 'Повторная оплата' });
    await card.waitFor({ timeout: 60_000 });
    const [{ runId, id, version, digest }] = await page.evaluate(() => window.flow.inbox.list({ status: 'pending' }));
    await card.getByRole('link', { name: 'Журнал' }).click();
    const book = page.getByRole('region', { name: 'Журнал прогона' });
    await book.getByText('core · inbox.new', { exact: true }).waitFor({ state: 'attached' });
    await book.getByText('engine · step.develop.completed', { exact: true }).first().waitFor({ state: 'attached' });
    await book.getByText('В реальном времени').waitFor();
    assert.equal(await book.getByText('Прогон завершён', { exact: true }).count(), 0);
    await page.evaluate(command => window.flow.inbox.decide(command), { id, version, digest, decision: 'approve' });
    await book.getByText('engine · run.completed', { exact: true }).waitFor({ state: 'attached', timeout: 45_000 });
    const detail = await page.evaluate(key => window.flow.runs.get(key), runId);
    assert.equal(detail.status, 'completed');
    const events = await page.evaluate(run => window.flow.logs.query({ kind: 'run', source: run, run }), runId);
    const lines = await persisted(home, 'runs', runId);
    assert.equal(events.length, lines.length);
    assert.equal(events.length, await book.locator('li').count());
    assert.ok(events.every(line => line.run === runId && line.thread !== '[скрыто]'));
    assert.ok(lines.some(line => !Object.hasOwn(line, 'thread')));
    for (const step of detail.steps) {
      assert.ok(events.some(line => line.data?.stepId === step.id && line.event === 'step.' + step.kind + '.' + step.status),
        'Missing final event for ' + step.kind);
      if (!['develop', 'review'].includes(step.kind)) continue;
      assert.ok(step.threadId);
      const thread = await persisted(home, 'codex', step.threadId);
      assert.ok(thread.every(line => line.thread === step.threadId && line.run === runId));
      assert.ok(thread.some(line => line.event === 'codex.turn.completed'));
      assert.ok(thread.some(line => line.data?.stepId === step.id));
    }

    await book.getByRole('button', { name: 'Фильтры' }).click();
    await choose(book.getByLabel('Источник события'), 'codex-host');
    await book.getByLabel('Репозиторий').fill(detail.event.project);
    await book.getByRole('searchbox').fill('turn.completed');
    await book.getByText('codex-host · codex.turn.completed').first().waitFor({ state: 'attached' });
    assert.equal(await book.locator('li').count(), events.filter(line => line.event === 'codex.turn.completed').length);
    await choose(book.getByLabel('Уровень события'), 'fatal');
    await book.getByText('Нет событий по выбранным фильтрам.').waitFor();
    await book.getByRole('button', { name: 'Сбросить' }).click();
    const row = book.locator('li').filter({ hasText: 'engine · step.review.completed' }).first();
    await row.getByRole('link', { name: /Тред Codex/ }).click();
    const select = page.getByRole('combobox', { name: 'Журнал' });
    await page.getByRole('heading', { name: 'Тред Codex', exact: true }).waitFor();
    await page.getByText('engine · step.review.completed').first().waitFor({ state: 'attached' });
    const last = detail.steps.filter(step => step.kind === 'review').at(-1);
    assert.equal(await chosen(select), 'thread:' + last.threadId);
    await choose(select, 'run:' + runId);
    await page.getByText('engine · run.completed').waitFor({ state: 'attached' });
    await page.locator('.log-book li').filter({ hasText: 'engine · step.review.completed' })
      .first().locator('.log-event').click();
    await page.locator('.run-steps li[aria-current=step]').getByText('Ревью', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, '#/processes?run=' + runId + '&step=' + last.id);
    await page.getByRole('navigation', { name: 'Прогон' }).getByRole('link', { name: 'Журнал' }).click();
    await book.getByText('engine · run.completed').waitFor({ state: 'attached' });
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(860, 600));
    await page.waitForFunction(() => window.innerWidth <= 860);
    assert.ok(await book.evaluate(element => element.scrollWidth <= element.clientWidth));
    await book.locator('li').filter({ hasText: 'core · inbox.approve' }).getByRole('link', { name: 'Решение во «Входящих»' }).click();
    await page.getByRole('article', { name: 'Повторная оплата' }).waitFor();
    assert.equal(new URL(page.url()).hash, '#/inbox?item=' + id);
    assert.deepEqual(errors, []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('rebuilds old sessions and exports only one selected journal with its service copies', { timeout: 55_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-logsearch-'));
  const { gunzipSync } = await import('node:zlib');
  let desktop;
  try {
    desktop = await launch(home);
    let page = await desktop.firstWindow();
    await page.locator('h1').waitFor();
    await page.evaluate(() => window.flow.settings.set('data', { logLevel: 'debug' }));
    const id = await page.evaluate(async () => (await window.flow.logs.list())[0].id);
    await desktop.close();
    desktop = undefined;
    await rm(join(home, 'state/runtime.db'));
    desktop = await launch(home);
    page = await desktop.firstWindow();
    page.setDefaultTimeout(9_000);
    await page.getByRole('link', { name: 'Журналы', exact: true }).click();
    const select = page.getByRole('combobox', { name: 'Журнал' });
    await choose(select, 'all');
    const search = page.getByRole('searchbox', { name: 'Поиск по журналу' });
    await search.fill('потока» запущено');
    await page.locator('.log-book li').nth(1).waitFor();
    assert.equal(await page.locator('.log-book li').count(), 2);
    await search.fill('');
    await choose(select, 'process:mcp-gateway');
    await page.getByText('mcp-gateway · gateway.ready').first().waitFor({ state: 'attached' });
    assert.equal(await page.getByText('core · core.start').count(), 0);
    await choose(select, 'session:' + id);
    await page.getByText('core · core.stop').waitFor({ state: 'attached' });
    await page.getByRole('button', { name: 'Сохранить для поддержки' }).click();
    const path = await page.locator('.log-export code').innerText();
    assert.ok(path.startsWith('logs/support/' + id + '-'));
    const archive = gunzipSync(await readFile(join(home, path))).toString();
    assert.match(archive, /processes\/mcp-gateway\.jsonl/);
    assert.ok(archive.includes(id));
    const current = await page.evaluate(async () => (await window.flow.logs.list())[0].id);
    assert.ok(!archive.includes(current));
    await assert.rejects(page.evaluate(() => window.flow.logs.exportForSupport('all')), /INVALID_REQUEST/);
    await assert.rejects(page.evaluate(() => window.flow.logs.exportForSupport('../state')), /INVALID_REQUEST/);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
