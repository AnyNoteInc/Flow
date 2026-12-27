import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { launch as launchDesktop } from './support/launch.mjs';
import { choose } from './support/select.mjs';

test('updates the isolated Codex profile, keeps memory per chat and guards reset', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-memory-'));
  const codex = join(home, 'state/codex');
  const profile = () => readFile(join(codex, 'config.toml'), 'utf8');
  let desktop;
  try {
    desktop = await launchDesktop(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(8000);
    await page.getByRole('link', { name: 'Настройки' }).click();
    await page.getByRole('button', { name: 'Память', exact: true }).click();
    const enabled = page.getByRole('switch', { name: 'Запоминать разговоры' });
    const generated = await profile();
    assert.match(generated, /\[mcp_servers\.flow\]/);
    assert.match(generated, /bearer_token_env_var = "FLOW_GATEWAY_TOKEN"/);
    assert.doesNotMatch(generated, /[a-f0-9]{64}/);
    await assert.rejects(page.evaluate(() => window.flow.settings.set('memory', { memoryMinRemaining: 101 })), /INVALID_REQUEST/);
    await assert.rejects(page.evaluate(() => window.flow.settings.set('memory', { memoryDisableOnExternalContext: false })), /INVALID_REQUEST/);
    await page.locator('[aria-label="Запоминать разговоры"]:enabled').waitFor();
    assert.equal(await enabled.isChecked(), true);
    await enabled.click();
    await page.locator('[aria-label="Запоминать разговоры"]:not(:checked):enabled').waitFor();
    assert.match(await profile(), /generate_memories = false/);
    await enabled.click();
    await page.locator('[aria-label="Запоминать разговоры"]:checked:enabled').waitFor();
    await choose(page.getByLabel('Запас лимита'), '50');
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
    await page.getByRole('button', { name: 'Проверка связи', exact: true }).click();
    await page.getByRole('button', { name: 'Отправить сообщение' }).click();
    await page.getByText('Связь с тестовым тредом установлена.').waitFor();
    await toggle.click();
    await page.locator('[aria-label="Память этого чата"]:not(:checked):enabled').waitFor();
    assert.equal(await page.evaluate(async () => (await window.flow.memory.codex.status()).enabled), false);
    assert.equal(await page.evaluate(async () => (await window.flow.settings.get('memory')).memoryEnabled), true);
    await desktop.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
    await page.evaluate(() => window.flow.memory.codex.reset());
    assert.equal(await page.evaluate(async () => (await window.flow.chat.state('main')).messages.length), 2);
    await page.getByRole('button', { name: 'Новая сессия' }).click();
    await page.getByRole('button', { name: 'Проверка связи', exact: true }).waitFor();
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

test('a recorded preference crosses personal threads only, with a confirmed reset and scoped archives', { timeout: 65_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-preference-'));
  let desktop;
  try {
    desktop = await launchDesktop(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(8000);
    const click = name => page.getByRole('button', { name, exact: true }).click();
    const ask = async (prompt, answer) => {
      await click(prompt);
      await click('Отправить сообщение');
      await page.locator('.chat-content article[data-role=assistant]').last().getByText(answer, { exact: true }).waitFor();
    };
    const learn = () => ask('Показывай суммы в рублях', 'Буду показывать суммы в рублях.');
    const check = saved => ask('В какой валюте показать расходы?', saved ? 'В рублях, как мы договорились.' : 'Валюта пока не выбрана.');
    const next = () => click('Новая сессия');
    const state = () => page.evaluate(() => window.flow.chat.state('main'));
    const history = () => page.evaluate(async () => {
      const { threadId, generation } = await window.flow.chat.state('main');
      return window.flow.chat.history({ threadId, generation });
    });
    await page.getByRole('link', { name: 'Чат', exact: true }).click();
    await learn();
    await next();
    await check(true);
    await next();
    await page.getByRole('switch', { name: 'Память этого чата' }).click();
    await check(false);
    await next();
    await check(true);
    await desktop.evaluate(({ dialog, shell }) => {
      dialog.showMessageBox = async () => ({ response: 1 });
      shell.openPath = async path => { globalThis.fixtureFolder = path; return ''; };
    });
    const openFolder = () => page.evaluate(async () => {
      const { generation } = await window.flow.chat.state('main');
      return window.flow.memory.openFolder({ generation, place: 'chat' });
    });
    await openFolder();
    const folder = await desktop.evaluate(() => globalThis.fixtureFolder);
    assert.ok(folder.startsWith(join(home, 'state', 'codex-profile', 'memory-fixtures') + (process.platform === 'win32' ? '\\' : '/')));
    const marker = join(folder, 'example.md');
    await writeFile(marker, 'Read-only example', { mode: 0o400 });
    const prior = await state();
    await page.evaluate(() => window.flow.memory.codex.reset());
    assert.equal((await state()).messages.length, 0);
    assert.notEqual((await state()).generation, prior.generation);
    await assert.rejects(page.evaluate(generation => window.flow.chat.send({ threadId: 'main', generation, text: 'Проверка связи' }), prior.generation));
    await check(false);
    assert.equal((await history()).length, 5);
    await next();
    const toggle = page.getByRole('switch', { name: 'Память этого чата' });
    await toggle.click();
    await ask('Проверка связи', 'Связь с тестовым тредом установлена.');
    await toggle.click();
    await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Показывай суммы в рублях');
    await click('Отправить сообщение');
    await page.getByText('Буду показывать суммы в рублях.', { exact: true }).waitFor();
    await next();
    await check(true);
    await page.evaluate(() => window.flow.memory.codex.reset());
    await learn();
    await click('Проверить исключение внешних данных');
    await click('Отправить сообщение');
    await page.getByText(/В записи использован внешний источник/).waitFor();
    await next();
    await check(false);
    await page.evaluate(() => window.flow.settings.set('memory', { memoryMinRemaining: 75 }));
    await next();
    await learn();
    await next();
    await check(false);
    assert.equal(await readFile(marker, 'utf8'), 'Read-only example');
    await page.evaluate(async () => {
      await window.flow.auth.signOut({ pendingOnly: false });
      await window.flow.auth.signIn({ method: 'chatgpt' });
    });
    await openFolder();
    assert.notEqual(await desktop.evaluate(() => globalThis.fixtureFolder), folder);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
