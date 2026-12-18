import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { _electron as electron } from 'playwright';

test('updates the isolated Codex profile, keeps memory per chat and guards reset', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-memory-'));
  const codex = join(home, 'state/codex');
  const profile = () => readFile(join(codex, 'config.toml'), 'utf8');
  let desktop;
  try {
    desktop = await electron.launch({
      args: ['.'], chromiumSandbox: true, env: { ...process.env, FLOW_HOME: home, FLOW_CODEX_MODE: 'replay' },
    });
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(8000);
    await page.getByRole('link', { name: 'Настройки' }).click();
    await page.getByRole('button', { name: 'Память', exact: true }).click();
    const enabled = page.getByRole('switch', { name: 'Память Codex' });
    const generated = await profile();
    assert.match(generated, /\[mcp_servers\.flow\]/);
    assert.match(generated, /bearer_token_env_var = "FLOW_GATEWAY_TOKEN"/);
    assert.doesNotMatch(generated, /[a-f0-9]{64}/);
    await assert.rejects(page.evaluate(() => window.flow.settings.set('memory', { memoryMinRemaining: 101 })), /INVALID_REQUEST/);
    await assert.rejects(page.evaluate(() => window.flow.settings.set('memory', { memoryDisableOnExternalContext: false })), /INVALID_REQUEST/);
    await page.locator('[aria-label="Память Codex"]:enabled').waitFor();
    assert.equal(await enabled.isChecked(), true);
    await enabled.click();
    await page.locator('[aria-label="Память Codex"]:not(:checked):enabled').waitFor();
    assert.match(await profile(), /generate_memories = false/);
    await enabled.click();
    await page.locator('[aria-label="Память Codex"]:checked:enabled').waitFor();
    await page.getByLabel('Запас лимита').selectOption('50');
    await page.getByText('Сохранено на этом устройстве').waitFor();
    const configured = await profile();
    assert.match(configured, /memories = true/);
    assert.match(configured, /disable_on_external_context = true/);
    assert.match(configured, /min_rate_limit_remaining_percent = 50/);
    await writeFile(join(home, 'AGENTS.md'), 'Инструкции для проверки');
    await mkdir(join(home, 'skills', 'example'), { recursive: true });
    await writeFile(join(home, 'skills', 'example', 'SKILL.md'), '---\nname: example\ndescription: Example\n---\nTest.');
    const skill = join(codex, 'skills/flow-managed/example/SKILL.md');
    for (let index = 0; index < 100; index++) {
      if ((await readFile(skill, 'utf8').catch(() => '')).includes('Test.')) break;
      await wait(50);
    }
    assert.match(await readFile(skill, 'utf8'), /Test\./);
    assert.match(await readFile(join(codex, 'AGENTS.md'), 'utf8'), /Инструкции для проверки/);
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    const toggle = page.getByRole('switch', { name: 'Память этого чата' });
    await page.locator('[aria-label="Память этого чата"]:enabled').waitFor();
    assert.equal(await toggle.isChecked(), true);
    await page.getByRole('button', { name: 'Проверка связи' }).click();
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    await page.getByText('Связь с тестовым тредом установлена.').waitFor();
    await toggle.click();
    await page.locator('[aria-label="Память этого чата"]:not(:checked):enabled').waitFor();
    assert.equal(await page.evaluate(async () => (await window.flow.memory.codex.status()).enabled), false);
    assert.equal(await page.evaluate(async () => (await window.flow.settings.get('memory')).memoryEnabled), true);
    await desktop.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
    await page.evaluate(() => window.flow.memory.codex.reset());
    assert.equal(await page.evaluate(async () => (await window.flow.chat.state('main')).messages.length), 2);
    await page.getByRole('button', { name: 'Новый чат' }).click();
    await page.getByRole('button', { name: 'Проверка связи' }).waitFor();
    await page.locator('[aria-label="Память этого чата"]:enabled').waitFor();
    assert.equal(await toggle.isChecked(), true);
    await page.evaluate(() => window.flow.settings.set('memory', { memoryEnabled: false }));
    assert.match(await profile(), /use_memories = false/);
    await page.locator('[aria-label="Память этого чата"]:disabled').waitFor();
    assert.equal(await toggle.isDisabled(), true);
    await assert.rejects(page.evaluate(() => window.flow.memory.codex.setForThread('main', true)));
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
