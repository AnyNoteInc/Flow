import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { headerSecret } from '@flow/config';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';
import { openTab } from './support/navigate.mjs';

test('live inventory reads local MCP files without sending arguments or secrets to the renderer',
  { timeout: 100_000 }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-mcpimports-'));
    const dir = join(home, 'mcp');
    let app;
    try {
      await mkdir(dir);
      await writeFile(join(dir, 'Local_App.toml'),
        '[mcp_servers.Local_App]\ncommand="/private/tool"\nargs=["private-value"]\nenabled=false\n');
      app = await launchCompany(home, await companyPackage());
      const page = await app.firstWindow();
      page.setDefaultTimeout(25_000);
      const inventory = page.getByRole('region', { name: 'MCP-серверы из Codex' });
      await openTab(page, 'Расширения', 'MCP-серверы');
      await inventory.getByText(/^Local_App/).waitFor();
      await inventory.getByText('Выключен', { exact: true }).waitFor();
      const url = 'https://proxy.example/private/mcp';
      const ref = headerSecret('remote', url, 'raw');
      await writeFile(join(dir, 'remote.toml'), `[mcp_servers.remote]\nurl="${url}"\n` +
        `flow={token="${ref}", header="x-litellm-api-key", header_scheme="raw"}\n`);
      await inventory.getByText('Нужен секрет', { exact: true }).waitFor();
      const result = await page.evaluate(async () => {
        const { generation } = await window.flow.chat.state('main');
        return window.flow.mcp.imports({ generation });
      });
      assert.equal(result.items.length, 2);
      assert.deepEqual(result.errors, []);
      assert.doesNotMatch(JSON.stringify(result), /secret:|private|header_scheme/);
      assert.doesNotMatch(await inventory.innerText(), /secret:|private|header_scheme/);
      assert.equal(await inventory.getByRole('button').count(), 0);
    } finally {
      await app?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  });
