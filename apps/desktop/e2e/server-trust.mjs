import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

test('an MCP file is inert until approval and editing a valid declaration revokes the exact grant',
  { timeout: 60_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-trust-'));
    const file = join(home, 'mcp/docs.toml');
    const source = '[mcp_servers.docs]\ncommand = "flow-search"\nenabled_tools = ["search"]\n[mcp_servers.docs.flow]\nagents = ["chat"]\n';
    let app;
    try {
      app = await launch(home);
      const page = await app.firstWindow();
      page.setDefaultTimeout(10_000);
      const session = await until(page, async () => {
        const chat = await window.flow.chat.state('main');
        return chat.route && { generation: chat.generation };
      });
      await page.getByRole('link', { name: 'Настройки', exact: true }).click();
      await page.getByRole('button', { name: 'MCP-серверы', exact: true }).click();
      await writeFile(file, source);
      const card = page.getByRole('article', { name: 'Сервер docs' });
      const accept = card.getByRole('button', { name: 'Подтвердить версию' });
      await accept.waitFor();
      const previous = await page.evaluate(async s => (await window.flow.mcp.list(s)).items[0], session);
      await accept.click();
      await card.getByRole('button', { name: 'Отозвать доступ' }).waitFor();
      const report = await page.evaluate(() => window.flow.config.report());
      assert.ok(report.loaded.includes('mcp/docs.toml'));
      assert.ok(!report.pending.includes('mcp/docs.toml'));
      await writeFile(file, source.replace('["search"]', '["search", "add_comment"]'));
      await accept.waitFor();
      await card.getByText(/search, add_comment/).waitFor();
      await assert.rejects(page.evaluate(input => window.flow.mcp.review(input), {
        ...session, action: 'approve', path: previous.path, revision: previous.revision, digest: previous.digest,
      }));
      await writeFile(file, '[mcp_servers.docs]\ncommand="');
      await page.getByText(/Сохранён отпечаток последней корректной версии/).waitFor();
      assert.equal(await card.count(), 0);
      await writeFile(file, source.replace('enabled_tools = ["search"]', 'env = { FLOW_DEMO_KEY = "${secret:flow-demo}" }'));
      await card.getByRole('button', { name: 'Запросить список' }).click();
      await card.getByText(/search, add_comment/).waitFor();
      await accept.click();
      await card.getByRole('button', { name: 'Отозвать доступ' }).waitFor();
    } finally { try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); } }
  });
