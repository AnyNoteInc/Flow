import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { answerDialogs, httpServer, programFile } from './support/mcp-server.mjs';
import { openTab } from './support/navigate.mjs';

test('outside the training profile a pasted server is added with its key, connected and never shows the key again',
  { timeout: 120_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-mcpservers-'));
    const server = await httpServer({ key: 'demo-value-7391' });
    let app;
    try {
      app = await launchCompany(home, await companyPackage());
      const page = await app.firstWindow();
      page.setDefaultTimeout(25_000);
      await openTab(page, 'Расширения', 'MCP-серверы');
      await answerDialogs(app, 1);
      await page.getByRole('button', { name: 'Добавить сервер' }).click();
      const dialog = page.getByRole('dialog', { name: 'Добавить сервер' });
      const text = dialog.getByRole('textbox', { name: 'Адрес, команда или настройки сервера' });
      await text.fill('http://docs.example.test/mcp');
      await dialog.getByRole('button', { name: 'Далее' }).click();
      await dialog.getByRole('alert').getByText(/нужен https/).waitFor();
      await text.fill(JSON.stringify({ mcpServers: { tracker: { url: server.url, headers: { 'X-Api-Key': 'demo-value-7391' } } } }));
      await dialog.getByRole('button', { name: 'Далее' }).click();
      await dialog.getByText(server.url).waitFor();
      await dialog.getByRole('textbox', { name: 'Имя сервера tracker' }).fill('Задачи');
      await dialog.getByRole('button', { name: 'Добавить', exact: true }).click();
      const card = page.getByRole('article', { name: 'Сервер Задачи' });
      await card.getByText('Включён', { exact: true }).waitFor();
      await card.getByText('Прочитать обращение').waitFor();
      const list = await page.evaluate(async () => window.flow.mcp.list({ generation: (await window.flow.chat.state('main')).generation }));
      assert.equal(list.items.length, 1);
      assert.deepEqual(list.items[0].keys, [{ label: 'X-Api-Key', saved: true }]);
      const [file] = await readdir(join(home, 'mcp'));
      const written = await readFile(join(home, 'mcp', file), 'utf8');
      assert.match(written, /\$\{secret:X-Api-Key\}/);
      const asked = await app.evaluate(() => globalThis.questions);
      assert.equal(asked.length, 1);
      assert.ok(asked[0].includes(server.url));
      for (const place of [JSON.stringify(list), written, JSON.stringify(asked), await page.locator('main').innerText()]) assert.ok(!place.includes('demo-value'));
      assert.ok(server.requests.some(item => item.method === 'tools/list'));
      await server.close();
      await card.getByRole('button', { name: 'Проверить' }).click();
      await card.getByRole('alert').getByText(/Сервер не отвечает/).waitFor();
      await card.getByRole('button', { name: 'Выключить' }).click();
      await card.getByText('Выключен', { exact: true }).waitFor();
    } finally {
      await app?.close();
      await server.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });

test('an ordinary chat reads through a server at once and changes something there only after the decision, exactly once',
  { timeout: 120_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-mcpchat-'));
    const notes = join(home, 'notes.jsonl');
    let app;
    try {
      await mkdir(join(home, 'mcp'));
      app = await launchCompany(home, await companyPackage());
      const page = await app.firstWindow();
      page.setDefaultTimeout(25_000);
      const say = async text => {
        await page.getByRole('textbox', { name: 'Сообщение' }).fill(text);
        await page.getByRole('button', { name: 'Отправить сообщение' }).click();
      };
      const log = page.getByRole('log', { name: 'Сообщения чата' });
      await page.getByRole('link', { name: 'Чат', exact: true }).click();
      await say('Привет');
      await log.getByText('Готово.').waitFor();
      // Switched on in the middle of the session: the next message of the same session has it.
      await answerDialogs(app, 1);
      await writeFile(join(home, 'mcp/docs.toml'), programFile('Задачи', '--notes', notes));
      await openTab(page, 'Расширения', 'MCP-серверы');
      const server = page.getByRole('article', { name: 'Сервер Задачи' });
      await server.getByRole('button', { name: 'Включить', exact: true }).click();
      await server.getByText('Включён', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Чат', exact: true }).click();
      await say('Найди PAY-241 и оставь комментарий');
      await log.getByText('Нашёл PAY-241. Комментарий ждёт вашего решения.').waitFor();
      const card = log.getByRole('article', { name: 'Разрешение инструмента' });
      await card.getByText('Проверить повторное нажатие').waitFor();
      await assert.rejects(readFile(notes), { code: 'ENOENT' });
      await card.getByRole('button', { name: 'Разрешить один раз' }).click();
      await log.getByText('Комментарий к PAY-241 добавлен.').waitFor();
      await log.getByText(/^Выполнено: «add_comment» на сервере «Задачи»/).waitFor();
      assert.equal(await card.count(), 0);
      const made = (await readFile(notes, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.equal(made.length, 1);
      assert.ok(JSON.stringify(made[0]).includes('Проверить повторное нажатие'));
      // The second call is refused: nothing leaves and the agent does not go on by itself.
      await say('Найди PAY-241 ещё раз');
      await card.getByRole('button', { name: 'Отклонить' }).click();
      await log.getByText('Отклонено: «add_comment» на сервере «Задачи».').waitFor();
      assert.equal((await readFile(notes, 'utf8')).trim().split('\n').length, 1);
    } finally {
      await app?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
