import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { prepareSummary, until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';

test('watch a Jira transition through chat and edit the same watch in the Material UI', { timeout: 80_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-observe-'));
  let app;
  try {
    app = await launch(home);
    const page = await app.firstWindow();
    page.setDefaultTimeout(10_000);
    const nav = name => page.getByRole('link', { name, exact: true }).click();
    const click = name => page.getByRole('button', { name, exact: true }).click();
    const ask = () => click('Следи за PAY-241 до Done');
    await nav('Обзор');
    await ask();
    await click('Отправить сообщение');
    await nav('Открыть наблюдение');
    await page.getByText('Ждёт', { exact: true }).waitFor();
    const session = await page.evaluate(async () => ({ generation: (await window.flow.chat.state('main')).generation }));
    const watches = () => page.evaluate(input => window.flow.watches.list(input), session);
    const [item] = await watches();
    assert.equal(item.creator, 'agent');
    assert.equal(item.target, 'PAY-241');
    await choose(page.getByLabel('Источник наблюдения'), 'gitlab');
    await page.getByText('Ничего не найдено').waitFor();
    await click('Сбросить фильтры');
    await choose(page.getByLabel('Кто поставил'), 'agent');
    await click('Изменить');
    const date = new Date(Date.now() + 3 * 86400_000);
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    await page.getByLabel('Срок наблюдения').fill(local);
    await click('Сохранить изменения');
    await page.getByText('Изменения сохранены.').waitFor();
    const [edited] = await watches();
    assert.equal(edited.id, item.id);
    assert.equal(edited.revision, 2);
    assert.notEqual(edited.expiresAt, item.expiresAt);
    await click('Перевести в Done');
    await nav('Открыть карточку');
    const card = page.getByRole('article', { name: 'Наблюдение · PAY-241' });
    await card.getByText('Статус задачи · Done').waitFor();
    await page.evaluate(() => window.flow.connectors.sample({ source: 'jira', action: 'done' }));
    assert.equal((await page.evaluate(input => window.flow.inbox.watches(input), session)).length, 1);
    await click('Прочитано');
    await nav('Наблюдения');
    await click('Новое наблюдение');
    await click('Начать наблюдение');
    await click('Снять');
    await page.getByText('Наблюдение снято.').waitFor();
    await nav('Обзор');
    await click('Новая сессия');
    await ask();
    await click('Отправить сообщение');
    await page.getByRole('link', { name: 'Открыть наблюдение' }).waitFor();
    await click('Сними наблюдение за PAY-241');
    await click('Отправить сообщение');
    await page.getByText('Наблюдение за PAY-241 снято.').waitFor();
    await nav('Наблюдения');
    assert.equal((await page.evaluate(async () => {
      const { generation } = await window.flow.chat.state('main');
      return window.flow.watches.list({ generation });
    })).filter(row => row.status === 'waiting').length, 0);
    const check = await page.evaluate(async () => {
      const api = window.flow;
      const { generation } = await api.chat.state('main');
      const message = { threadId: 'main', generation, requestId: crypto.randomUUID(), text: 'Следи за PAY-241 до Done' };
      await api.chat.send(message);
      return message;
    });
    await until(page, async () => !(await window.flow.chat.state('main')).busy);
    await page.evaluate(args => window.flow.chat.send(args), check);
    await until(page, async () => !(await window.flow.chat.state('main')).busy);
    const active = await page.evaluate(async generation => (await window.flow.watches.list({ generation }))
      .filter(item => item.status === 'waiting'), check.generation);
    assert.equal(active.length, 1);
    const owned = await page.evaluate(async generation => {
      const { generation: fresh } = await window.flow.chat.route({ threadId: 'main', generation, route: { kind: 'design' } });
      await window.flow.chat.send({ threadId: 'main', generation: fresh, text: 'Сними наблюдение за PAY-241' });
      return fresh;
    }, check.generation);
    await until(page, async () => !(await window.flow.chat.state('main')).busy);
    assert.equal((await page.evaluate(async generation => (await window.flow.watches.list({ generation }))
      .filter(item => item.status === 'waiting'), owned)).length, 1);
    for (const width of [1360, 860]) {
      await page.setViewportSize({ width, height: 720 });
      assert.equal(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    }
  } finally { await app?.close(); await rm(home, { recursive: true, force: true, maxRetries: 4 }); }
});

test('a watch can only start the chosen workflow once through an owner decision', { timeout: 170_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-watchrun-'));
  let app;
  try {
    app = await launch(home, { engine: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(12_000);
    const target = await prepareSummary(page);
    const session = await page.evaluate(async () => ({ generation: (await window.flow.chat.state('main')).generation }));
    const args = { ...session, input: {
      project: 'billing', target: 'mr-17', source: 'gitlab', condition: { event: 'mr.comment' },
      repeat: false, onExpiry: 'notify', action: { kind: 'run', ...target },
    } };
    await page.evaluate(arg => window.flow.watches.create(arg), args);
    await page.evaluate(() => window.flow.connectors.sample({ source: 'gitlab', action: 'reply' }));
    const [card] = await page.evaluate(arg => window.flow.inbox.watches(arg), session);
    assert.equal(card.status, 'pending');
    assert.deepEqual(await page.evaluate(() => window.flow.runs.list()), []);
    const input = { id: card.id, version: card.version, digest: card.digest, decision: 'approve' };
    await assert.rejects(page.evaluate(arg => window.flow.inbox.decideWatch(arg),
      { ...session, input: { ...input, digest: '1'.repeat(64) } }));
    await page.getByRole('link', { name: 'Входящие', exact: true }).click();
    await page.getByRole('button', { name: 'Разрешить запуск' }).click();
    const run = await until(page, async id => {
      const r = (await window.flow.runs.list()).find(row => row.id === id);
      return r?.finishedAt && r;
    }, card.launch.runId);
    assert.equal(run.status, 'completed');
    assert.equal(run.event.source, 'watch');
    assert.equal(run.event.key, card.launch.runId);
    assert.ok(!JSON.stringify(run).includes(card.hit.id));
    assert.ok(!JSON.stringify(run).includes(card.hit.target));
    assert.ok(!JSON.stringify(run).includes('Кэш сброшен'));
    await assert.rejects(page.evaluate(arg => window.flow.inbox.decideWatch(arg), { ...session, input }));
    assert.equal((await page.evaluate(() => window.flow.runs.list())).length, 1);
    await page.evaluate(arg => window.flow.watches.create(arg), args);
    await page.evaluate(() => window.flow.connectors.sample({ source: 'gitlab', action: 'reply' }));
    const revoked = await page.evaluate(async session => {
      const api = window.flow;
      const { id, version, digest, launch } = (await api.inbox.watches(session))[0];
      await api.inbox.decideWatch({ ...session, input: { id, version, digest, decision: 'approve' } });
      await api.auth.signOut({ pendingOnly: false });
      await api.auth.signIn({ method: 'chatgpt' });
      const { generation } = await api.chat.state('main');
      return { run: await api.runs.get(launch.runId), notices: await api.inbox.watches({ generation }) };
    }, session);
    assert.equal(revoked.run.status, 'cancelled');
    assert.deepEqual(revoked.notices, []);
    assert.ok(!JSON.stringify(revoked.run).includes('mr-17'));
  } finally { await app?.close(); await rm(home, { recursive: true, force: true, maxRetries: 4 }); }
});

test('a draft on expiry needs a separate decision, and editing the deadline preserves an author filter', { timeout: 55_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-follow-'));
  let app;
  try {
    app = await launch(home);
    const page = await app.firstWindow();
    page.setDefaultTimeout(9000);
    const nav = name => page.getByRole('link', { name, exact: true }).click();
    const click = name => page.getByRole('button', { name, exact: true }).click();
    await nav('Обзор');
    await choose(page.getByLabel('Маршрут чата'), 'watch');
    await click('Подготовь напоминание по PAY-241');
    await click('Отправить сообщение');
    await nav('Решение во «Входящих»');
    const session = await page.evaluate(async () => ({ generation: (await window.flow.chat.state('main')).generation }));
    const all = () => page.evaluate(session => window.flow.watches.list(session), session);
    assert.deepEqual(await all(), []);
    await click('Подтвердить действие');
    await page.getByText('Наблюдение обновлено.').waitFor();
    const [created] = await all();
    assert.equal(created.onExpiry, 'draft');
    await page.evaluate(({ session, item }) => window.flow.watches.update({ ...session, id: item.id,
      patch: { revision: item.revision, condition: { ...item.condition, author: 'anna', contains: 'задачи' } },
    }), { session, item: created });
    await nav('Наблюдения');
    await click('Изменить');
    const date = new Date(Date.now() + 2 * 86400_000);
    await page.getByLabel('Срок наблюдения').fill(new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16));
    await click('Сохранить изменения');
    await page.getByText('Изменения сохранены.').waitFor();
    assert.deepEqual((await all())[0].condition, { ...created.condition, author: 'anna', contains: 'задачи' });
    await click('Перевести в Done');
    await page.getByText(/Событие получено/).waitFor();
    assert.equal((await all())[0].status, 'waiting');
  } finally { await app?.close(); await rm(home, { recursive: true, force: true, maxRetries: 4 }); }
});
