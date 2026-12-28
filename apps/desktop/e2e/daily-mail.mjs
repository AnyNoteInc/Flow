import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { graphFiles } from '@flow/config';
import { dailyMailGraph } from '@flow/shared';
import { companyPackage } from './support/company-package.mjs';
import { launch, launchCompany } from './support/launch.mjs';
import { openTab } from './support/navigate.mjs';
import { choose } from './support/select.mjs';
import { proposeNote } from './support/memory.mjs';
import { tile, until } from './support/workflow.mjs';

// The rehearsal account has no Computer Use plugin. The test only publishes a
// schedule in a temporary profile. No turn, company connection or real mailbox.
test('Apple Mail rehearsal uses n8n without opening Mail and schedules only after approval',
  { timeout: 180_000, skip: process.platform !== 'darwin' && 'Apple Mail requires macOS' }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-dailymail-'));
    let app;
    try {
      const graph = dailyMailGraph();
      const build = await companyPackage();
      const errors = [];
      async function open() {
        app = await launchCompany(home, build);
        const page = await app.firstWindow();
        page.setDefaultTimeout(16_000);
        page.on('pageerror', error => errors.push(error.message));
        await until(page, async () => (await window.flow.engine.status()).state === 'ready', undefined, 75_000);
        return page;
      }
      let page = await open();
      const button = name => page.getByRole('button', { name, exact: true });
      const link = name => page.getByRole('link', { name, exact: true });
      const schedules = () => page.evaluate(() => window.flow.schedules.list());
      await link('Процессы').click();
      await button('Создать процесс').click();
      await page.getByRole('button', { name: /Встроенная сводка почты/ }).click();
      await button('Проверить').waitFor();
      assert.deepEqual(graphFiles(home).read(graph.id).graph, graph);
      await link('Все процессы').click();
      await link('Открыть схему «' + graph.name + '»').click();
      await tile(page, 'Запуск').getByText('Ежедневно в 09:00').waitFor();
      assert.equal(await button('Опубликовать').count(), 0);
      assert.equal(await button('Добавить блок').count(), 0);
      await tile(page, graph.nodes[0].name).click();
      await page.getByText(/Этот процесс встроенный/).waitFor();
      assert.equal(await page.getByLabel('Инструкция').count(), 0);
      await button('Проверить').click();
      await page.getByText('Проверка пройдена.', { exact: false }).waitFor({ timeout: 75_000 });
      await page.getByRole('region', { name: 'Ответ в проверке' }).getByText(/Проверка не открывала почту/).waitFor();
      await button('Опубликовать').click();
      const card = page.getByRole('article', { name: 'Публикация · ' + graph.name });
      await card.getByText(/при ручном запуске.*видимый список.*Apple Mail.*Exchange/).waitFor();
      await card.getByText(/Модель получит тему и видимый фрагмент/).waitFor();
      await card.getByText(/до 50 видимых писем/).waitFor();
      await card.getByText(/отдельное подтверждение/).waitFor();
      assert.deepEqual(await schedules(), []);
      assert.equal(graphFiles(home).read(graph.id, false), undefined);
      await app.close();
      app = undefined;
      page = await open();
      await link('Входящие').click();
      await button('Опубликовать').click();
      await page.getByText(/Решение принято/).waitFor();
      await openTab(page, 'Процессы', 'Расписание');
      await button('Пауза').waitFor();
      const [plan] = await schedules();
      assert.equal(plan.workflowId, graph.id);
      assert.equal(plan.available && plan.enabled, true);
      assert.deepEqual(plan.trigger, graph.trigger);
      assert.match(plan.next[0], /T06:00:00\.000Z$/);
      assert.deepEqual(graphFiles(home).read(graph.id, false).graph, graph);
      await button('Пауза').click();
      await button('Возобновить').waitFor();
      assert.equal((await schedules())[0].enabled, false);
      // Changing the source saves only a new draft. The plan still uses the
      // reviewed Apple Mail revision and cannot inherit approval for okno.
      await link('Открыть схему · Версия ' + plan.version.revision).click();
      await tile(page, graph.nodes[0].name).click();
      await button('Перейти на Exchange через okno').click();
      await button('Перейти на Apple Mail').waitFor();
      await button('Проверить').waitFor();
      assert.deepEqual(graphFiles(home).read(graph.id).graph, dailyMailGraph('okno'));
      assert.deepEqual(graphFiles(home).read(graph.id, false).graph, graph);
      assert.equal(await button('Опубликовать').count(), 0);
      await openTab(page, 'Процессы', 'Расписание');
      await page.getByText(/В Apple Mail выберите/).waitFor();
      assert.deepEqual((await schedules())[0].version, plan.version);
      assert.equal((await schedules())[0].enabled, false);
      assert.deepEqual(errors, []);
      const recorded = await readFile(join(home, 'state/rehearsal.jsonl'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      // The check of Computer Use opens a thread of its own and says nothing in it (S8-08).
      assert.doesNotMatch(recorded, /"prompt"|"failed"/);
    } finally {
      await app?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });

test('a mail summary is searchable in its workflow only after review and survives restart',
  { timeout: 80_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-mailnote-'));
    const scope = 'daily-mail-2026-12-14';
    const note = '2026-12-18 10:15 МСК · Вера Летова · Сверка PAY-123 — До пятницы проверить расчёты.';
    const file = join(home, 'memory/workflows', scope + '.md');
    let app;
    async function openMemory() {
      app = await launch(home);
      const page = await app.firstWindow();
      page.setDefaultTimeout(12_000);
      await until(page, async () => (await window.flow.chat.state('main')).route);
      await page.getByRole('link', { name: 'Память', exact: true }).click();
      await page.getByLabel('Поиск в памяти').waitFor();
      return page;
    }
    try {
      let page = await openMemory();
      await proposeNote(page, home, note, { kind: 'workflow', key: scope });
      await page.reload();
      await page.getByLabel('Поиск в памяти').fill('PAY-123');
      await page.getByText('Среди заметок этого нет.').waitFor();
      await assert.rejects(readFile(file), { code: 'ENOENT' });
      // The cards wait on the same screen.
      await page.getByText('Ждут решения · 1').waitFor();
      await page.getByRole('button', { name: 'Показать', exact: true }).click();
      const card = page.getByRole('article', { name: 'Предложение памяти' });
      await card.getByText(note).waitFor();
      await card.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await page.getByText('Заметка сохранена.').waitFor();
      assert.ok((await readFile(file, 'utf8')).includes(note));
      await app.close();
      app = undefined;
      page = await openMemory();
      await page.getByLabel('Поиск в памяти').fill('нетсовпадений');
      await page.getByText('Среди заметок этого нет.').waitFor();
      await page.getByLabel('Поиск в памяти').fill('2026-12-18 Летова PAY-123 пятниц');
      const found = page.getByRole('article', { name: 'Процесс «Почта, неделя с 14.12.2026»' });
      await found.getByText(note, { exact: true }).waitFor();
      assert.equal(await found.count(), 1);
      await found.getByRole('link', { name: 'Процесс «Почта, неделя с 14.12.2026»' }).click();
      await page.getByRole('tab', { name: 'Процессы', selected: true }).waitFor();
      await page.getByRole('option', { name: /Почта, неделя с 14\.12\.2026/, selected: true }).waitFor();
    } finally {
      await app?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
