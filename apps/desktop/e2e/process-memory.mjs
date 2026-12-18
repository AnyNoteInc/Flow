import assert from 'node:assert/strict';
import { access, appendFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

test('memory decisions bind a reviewed version across edits, retries and manual conflicts', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-memory-review-'));
  const file = join(home, 'memory/user.md');
  let app;
  try {
    app = await launch(home);
    const page = await app.firstWindow();
    page.setDefaultTimeout(10_000);
    const session = await until(page, async () => {
      const chat = await window.flow.chat.state('main');
      return chat.route && { generation: chat.generation };
    });
    const suggest = text => page.evaluate(input => window.flow.memory.suggest(input),
      { ...session, text, origin: { kind: 'manual', scope: { kind: 'user' } } });
    const cards = () => page.evaluate(s => window.flow.inbox.memory(s), session);
    await page.evaluate(() => { location.hash = '#/inbox'; });
    assert.equal(await suggest('Сначала показать сроки.'), 'pending');
    const card = page.getByRole('article', { name: 'Предложение памяти' });
    await card.getByText('Запомнить?').waitFor();
    await assert.rejects(access(file), { code: 'ENOENT' });
    const [{ id, version, digest }] = await cards();
    const old = { ...session, input: { id, version, digest, decision: 'approve' } };
    await card.getByRole('button', { name: 'Исправить' }).click();
    await card.getByLabel('Текст заметки').fill('Сначала показать срок и ответственного.');
    await card.getByRole('button', { name: 'Обновить предложение' }).click();
    await card.getByText('Версия 2').waitFor();
    await assert.rejects(page.evaluate(command => window.flow.inbox.decideMemory(command), old));
    await writeFile(file, '---\nscope: user\n---\n\nРучная запись.\n');
    await card.getByRole('button', { name: 'Принять заметку' }).click();
    await card.getByText('Версия 3').waitFor();
    assert.doesNotMatch(await readFile(file, 'utf8'), /ответственного/);
    const [next] = await cards();
    const reply = await page.evaluate(async command => {
      const pending = await Promise.allSettled([window.flow.inbox.decideMemory(command), window.flow.inbox.decideMemory(command)]);
      return pending.map(value => value.status).sort();
    }, { ...old, input: { ...old.input, version: next.version, digest: next.digest } });
    assert.deepEqual(reply, ['fulfilled', 'rejected']);
    await card.waitFor({ state: 'detached' });
    const text = await readFile(file, 'utf8');
    assert.match(text, /Ручная запись/);
    assert.equal(text.split('Сначала показать срок и ответственного.').length, 2);
    await appendFile(file, '\nВторая ручная запись.\n');
    assert.equal(await suggest('Не сохранять это предложение.'), 'pending');
    await card.getByRole('button', { name: 'Исправить' }).click();
    await card.getByLabel('Текст заметки').fill('Изменённая формулировка.');
    await card.getByRole('button', { name: 'Обновить предложение' }).click();
    await card.getByText('Версия 2').waitFor();
    await card.getByRole('button', { name: 'Отклонить' }).click();
    await card.waitFor({ state: 'detached' });
    assert.equal(await suggest('Не сохранять это предложение.'), 'duplicate');
    assert.equal(await suggest('Изменённая формулировка.'), 'duplicate');
    assert.doesNotMatch(await readFile(file, 'utf8'), /Не сохранять|Изменённая/);
    await page.evaluate(s => window.flow.memory.suggest({
      ...s, origin: { kind: 'manual', scope: { kind: 'team', key: 'billing-api' } }, text: 'Тест команды.',
    }), session);
    await card.getByRole('button', { name: 'Подготовить MR' }).click();
    await card.waitFor({ state: 'detached' });
    await page.getByRole('link', { name: 'Сообщения', exact: true }).click();
    await page.getByText('Черновик MR · billing-api').waitFor();
    await assert.rejects(access(join(home, 'workspace/repos/billing-api/.flow/memory.md')), { code: 'ENOENT' });
    await assert.rejects(page.evaluate(s => window.flow.inbox.memory({ ...s, owner: 'a'.repeat(64) }), session));
    await assert.rejects(page.evaluate(s => window.flow.inbox.memory({ generation: s.generation + 1 }), session));
  } finally {
    try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); }
  }
});
