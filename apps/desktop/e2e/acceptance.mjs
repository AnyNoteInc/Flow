import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { copyStageOne } from './support/stage-one.mjs';
import { saved, tile, until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';
import { openTab } from './support/navigate.mjs';

// Limit the simulated wake-up to a single, synchronous clock sample in
// this disposable Electron process. Do not change macOS or the renderer.
async function wake(app, at) {
  const sampled = await app.evaluate(async ({ powerMonitor }, time) => {
    // CDP can interrupt synchronous code (including a SQLite row callback).
    // Dispatch on a fresh event-loop turn just like an OS wake-up.
    await new Promise(resolve => setImmediate(resolve));
    powerMonitor.emit('suspend');
    const original = Date.now;
    let used = false;
    try {
      Date.now = () => { Date.now = original; used = true; return time; };
      powerMonitor.emit('resume');
      return used;
    } finally { Date.now = original; }
  }, at);
  assert.equal(sampled, true);
}

async function checkMigration(page, home, old) {
  const restored = await page.evaluate(async ({ runId, itemId, session }) => {
    const { runs, inbox, logs, settings } = window.flow;
    const [run, decisions, events, general, codex] = await Promise.all([
      runs.get(runId), inbox.list({ status: 'rejected' }), logs.query({ source: session, text: 'первого этапа' }),
      settings.get('general'), settings.get('codex'),
    ]);
    return [run.status, decisions.some(item => item.id === itemId && item.runId === runId),
      events.some(event => event.run === runId && event.event === 'run.completed'), general.theme, codex.slots];
  }, old);
  assert.deepEqual(restored, ['completed', true, true, 'dark', 2]);
  assert.ok((await readdir(join(home, 'backups'))).some(name => name.startsWith('before-migration-')));
  assert.match(await readFile(join(home, '.gitignore'), 'utf8'), /workspace-alt\//);
  assert.equal(await readFile(join(home, 'AGENTS.md'), 'utf8'), 'Учебный профиль первого этапа.\n');
}

async function prepareAccount(page, migrated) {
  const press = name => page.getByRole('button', { name, exact: true }).click();
  await page.getByRole('link', { name: 'Настройки', exact: true }).click();
  await page.getByRole('button', { name: 'Светлая', exact: true }).waitFor();
  if (!migrated) await press('Светлая');
  await page.locator('html[data-theme=' + (migrated ? 'dark' : 'light') + ']').waitFor();
  const groups = page.getByRole('navigation', { name: 'Группы настроек' }).getByRole('button');
  assert.equal(await groups.count(), 8);
  for (const group of await groups.all()) {
    await group.click();
    assert.equal(await group.getAttribute('aria-current'), 'true');
    assert.equal(await page.locator('.preferences-form header h2').textContent(), (await group.textContent()).trim());
    assert.ok(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1), await group.innerText());
  }
  await press('Codex и модели');
  await choose(page.getByRole('combobox', { name: 'Число слотов' }), '2');
  await until(page, async () => (await window.flow.engine.status()).slots === 2);
  await page.getByRole('link', { name: 'Чат', exact: true }).click();
  async function ask(prompt, answer) {
    await press(prompt);
    await press('Отправить сообщение');
    await page.locator('.chat-content article[data-role=assistant]').last().getByText(answer, { exact: true }).waitFor();
    await press('Новая сессия');
  }
  await ask('Показывай суммы в рублях', 'Буду показывать суммы в рублях.');
  await ask('В какой валюте показать расходы?', 'В рублях, как мы договорились.');
  await page.getByRole('switch', { name: 'Память этого чата' }).click();
  await ask('В какой валюте показать расходы?', 'Валюта пока не выбрана.');
}

async function verifyParallelWake(app, page, plan) {
  await wake(app, plan.nextAt - 1);
  const issue = await page.evaluate(async () => {
    const { runs, inbox } = window.flow;
    if ((await runs.list()).some(row => row.event.source === 'schedule')) throw new Error('Early delivery');
    const [card] = await inbox.list({ status: 'pending' });
    await inbox.decide({ id: card.id, version: card.version, digest: card.digest,
      decision: 'return', patch: 'Проверь повторную оплату ещё раз.' });
    return card.runId;
  });
  await wake(app, plan.nextAt);
  await wake(app, plan.nextAt);
  const { third, overview } = await page.evaluate(async () => {
    const { runs } = window.flow;
    const { runId } = await runs.start({ workflowId: 'engine-check' });
    return { third: runId, overview: await runs.overview() };
  });
  assert.equal(overview.totals.running, 2);
  assert.equal(overview.totals.queued, 1);
  assert.equal(overview.runs.find(row => row.id === third).status, 'queued');
  assert.equal(overview.runs.find(row => row.id === issue).status, 'running');
  const scheduled = await until(page, async ({ issue, third }) => {
    const { runs } = window.flow;
    const [all, pay, last] = await Promise.all([runs.list(), runs.get(issue), runs.get(third)]);
    const matches = all.filter(row => row.event.source === 'schedule');
    if (matches.length !== 1) throw new Error('Expected exactly one scheduled run');
    return matches[0].status === 'completed' && pay.status === 'waiting' && last.status === 'completed'
      ? runs.get(matches[0].id) : null;
  }, { issue, third }, 45_000);
  assert.equal(scheduled.workflowId, plan.workflowId);
  assert.deepEqual(scheduled.version, plan.version);
  assert.equal(scheduled.event.time, new Date(plan.nextAt).toISOString());
  assert.equal(scheduled.event.key, 'schedule.' + plan.activation + '.' + plan.nextAt);
  assert.match(scheduled.steps.find(step => step.kind === 'agent').summary, /3 ошибки/);
  await until(page, async run => (await window.flow.logs.query({ kind: 'run', source: run, text: 'run.completed' }))
    .some(line => line.run === run && line.event === 'run.completed'), scheduled.id);
  await page.evaluate(async runId => {
    const { inbox } = window.flow;
    const [card] = await inbox.list({ status: 'pending', runId });
    await inbox.decide({ id: card.id, version: card.version, digest: card.digest, decision: 'reject' });
  }, issue);
  await until(page, async id => (await window.flow.runs.get(id)).status === 'completed', issue);
  const fact = await until(page, async ({ id, finishedAt }) => {
    const date = new Date(finishedAt).toLocaleDateString('sv-SE');
    const { items } = await window.flow.activity.day({ date, who: 'agents' });
    return items.find(item => item.runId === id && item.kind === 'completed' && item.log);
  }, { id: scheduled.id, finishedAt: scheduled.finishedAt });
  assert.equal(fact.workflowId, plan.workflowId);
  assert.equal(fact.channel, 'schedule');
  const entry = await page.evaluate(async ({ session, seq }) => {
    const lines = await window.flow.logs.query({ source: session, seq });
    return lines.find(line => line.seq === seq)?.data?.fact?.key;
  }, fact.log);
  assert.equal(entry, fact.key);
  return scheduled.id;
}

for (const migrated of [false, true]) test('local acceptance on ' + (migrated ? 'a copy of a stage 1 profile' : 'a fresh profile') +
  ' — chat, protected trigger, stale approval, 09:00, two slots and rollback', { timeout: 260_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-accept-'));
  let app;
  try {
    const old = migrated && await copyStageOne(home);
    app = await launch(home, { engine: true, sentry: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(16_000);
    await page.setViewportSize(migrated ? { width: 860, height: 600 } : { width: 1440, height: 960 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    const button = name => page.getByRole('button', { name, exact: true });
    const link = name => page.getByRole('link', { name, exact: true });
    const plans = () => page.evaluate(() => window.flow.schedules.list());
    const request = async revision => {
      await button('Проверить').click();
      await button('Опубликовать').waitFor({ timeout: 75_000 });
      const { draft, report } = await page.evaluate(async id => {
        const { draft } = await window.flow.workflows.get(id);
        return { draft, report: await window.flow.workflows.lastTest({ id, version: { revision: draft.revision, digest: draft.digest } }) };
      }, id);
      assert.deepEqual([draft.revision, report.events, report.channel, report.sent], [revision, 3, 'billing', 0]);
      await button('Опубликовать').click();
      await page.locator('.publication').getByText('#billing', { exact: true }).waitFor();
    };
    const publish = async () => {
      await button('Опубликовать').click();
      await page.getByText(/Решение принято/).waitFor();
    };
    await button('Принять').first().waitFor({ timeout: 80_000 });
    if (old) await checkMigration(page, home, old);
    await prepareAccount(page, migrated);
    await button('Сводка по будням в 09:00').click();
    await button('Отправить сообщение').click();
    const review = link('Решение во «Входящих»');
    await review.waitFor({ timeout: 90_000 });
    const links = await page.evaluate(async () => (await window.flow.chat.state('main')).messages.at(-1).links);
    assert.deepEqual(links.map(link => link.kind), ['draft', 'decision']);
    const id = links[0].id;
    const read = () => page.evaluate(id => window.flow.workflows.get(id), id);
    const initial = (await read()).draft;
    assert.equal(initial.revision, 1);
    assert.equal(initial.graph.trigger.kind, 'manual');
    await review.click();
    await page.getByText(/Новый способ запуска · По будням в 09:00 · Europe\/Moscow/).waitFor();
    assert.deepEqual(await plans(), []);
    await button('Принять правку').click();
    await page.getByText('Принято.', { exact: true }).waitFor();
    await link('К процессу').click();
    await tile(page, 'Запуск').getByText('По будням в 09:00').waitFor();
    await page.getByRole('heading', { name: 'Утренняя сводка', level: 1 }).waitFor();
    // At both breakpoints and a laptop size, no scrolling or zoom action
    // should be required to see the start, all three blocks and their handles.
    const initialSize = page.viewportSize();
    for (const size of [initialSize, { width: 1280, height: 800 }, initialSize]) {
      await page.setViewportSize(size);
      await until(page, () => {
        const main = document.querySelector('main');
        const canvas = document.querySelector('.workflow-canvas');
        const tiles = document.querySelectorAll('.workflow-tile');
        if (!main || !canvas || main.scrollWidth > main.clientWidth + 1 || main.scrollTop > 1 || tiles.length !== 4) return false;
        const frame = canvas.getBoundingClientRect();
        const visible = main.getBoundingClientRect();
        return [...tiles].every(tile => {
          const { top, bottom, width, left, right } = tile.getBoundingClientRect();
          return width >= 150 && top >= visible.top && bottom <= visible.bottom &&
            left >= frame.left + 12 && right <= frame.right - 12;
        });
      }, null, 5000);
    }
    await request(2);
    const stale = await page.evaluate(async () => {
      const { id, version, digest } = (await window.flow.inbox.publications()).find(item => item.status === 'pending');
      return { id, version, digest, decision: 'approve' };
    });
    await link('Открыть процесс').click();
    await tile(page, 'Сводка Codex').click();
    await page.getByRole('textbox', { name: 'Инструкция' }).fill('Собери ночные ошибки в одну короткую сводку.');
    await saved(page);
    assert.equal((await read()).draft.revision, 3);
    const denied = await page.evaluate(async cmd => {
      const api = window.flow.inbox;
      await api.decidePublication(cmd).catch(() => {});
      return (await api.publications()).find(item => item.id === cmd.id).status;
    }, stale);
    assert.equal(denied, 'expired');
    assert.equal((await read()).applied, null);
    assert.equal(await button('Опубликовать').count(), 0);
    await request(3);
    assert.deepEqual(await plans(), []);
    await publish();
    const plan = await until(page, async id => (await window.flow.schedules.list())
      .find(item => item.workflowId === id && item.available), id);
    assert.equal(plan.version.revision, 3);
    const due = new Date(plan.nextAt);
    assert.match(due.toISOString(), /T06:00:00\.000Z$/);
    assert.ok(due.getUTCDay() >= 1 && due.getUTCDay() <= 5);
    await openTab(page, 'Процессы', 'Прогоны');
    const runId = await verifyParallelWake(app, page, plan);
    await openTab(page, 'Процессы', 'Расписание');
    await link('Открыть схему · Версия 3').click();
    await page.getByRole('tab', { name: 'Версии' }).click();
    await page.getByRole('option', { name: /^Версия 1/ }).click();
    await page.getByText('Что с тех пор изменилось').waitFor();
    await button('Вернуть эту версию').click();
    const rollback = await until(page, async id => {
      const record = await window.flow.workflows.get(id);
      return record.draft?.revision === 4 && record;
    }, id);
    assert.equal(rollback.draft.digest, initial.digest);
    assert.equal(rollback.applied.revision, 3);
    assert.equal((await plans())[0].version.revision, 3);
    await request(4);
    await publish();
    await until(page, async () => (await window.flow.schedules.list()).length === 0);
    const final = await read();
    assert.equal(final.applied.revision, 4);
    assert.equal(final.published.digest, initial.digest);
    assert.equal(final.published.graph.trigger.kind, 'manual');
    await assert.rejects(page.evaluate(input => window.flow.runs.start(input), { workflowId: id, version: plan.version }));
    assert.deepEqual(await page.evaluate(async run => (await window.flow.runs.get(run)).version, runId), plan.version);
    await app.close();
    app = undefined;
    app = await launch(home, { engine: true, sentry: true });
    const reopened = await app.firstWindow();
    reopened.on('pageerror', error => errors.push(error.name));
    await reopened.getByRole('link', { name: 'Процессы', exact: true }).click();
    await reopened.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 75_000 });
    if (old) await checkMigration(reopened, home, old);
    const recovered = await until(reopened, async id => {
      const { workflows, settings, schedules, runs } = window.flow;
      const state = await workflows.get(id);
      if (state.deployment !== 'ready') return;
      const scheduled = (await runs.list()).filter(item => item.event.source === 'schedule');
      return [state.applied.revision, state.published.digest, await schedules.list(),
        scheduled.map(item => item.id), (await settings.get('codex')).slots, (await settings.get('general')).theme];
    }, id);
    assert.deepEqual(recovered, [4, initial.digest, [], [runId], 2, migrated ? 'dark' : 'light']);
    assert.deepEqual(errors, []);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
