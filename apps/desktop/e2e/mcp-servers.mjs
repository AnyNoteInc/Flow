import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { answerDialogs, httpServer } from './support/mcp-server.mjs';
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
