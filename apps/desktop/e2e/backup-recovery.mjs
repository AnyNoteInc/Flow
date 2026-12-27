import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';
import { proposeNote } from './support/memory.mjs';
import { until } from './support/workflow.mjs';
import { chosen } from './support/select.mjs';

testProfiles('recovery only after a verified close, then state reset retains Markdown but no candidate or historical usage', { timeout: 125_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-restore-'));
  const file = join(home, 'memory/user.md');
  let desktop, page;
  const button = name => page.getByRole('button', { name, exact: true });
  async function open() {
    desktop = await launch(home);
    page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    const user = await until(page, async () => {
      const data = await window.flow.chat.state('main');
      return data.route && { generation: data.generation };
    });
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await button('Данные и журналы').click();
    return user;
  }
  async function approve(action) {
    await desktop.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
    const closed = desktop.waitForEvent('close', { timeout: 35_000 });
    await button(action).click();
    await closed;
    desktop = undefined;
  }
  try {
    let user = await open();
    const saved = await page.evaluate(async who => {
      const { settings, memory } = window.flow;
      await settings.set('general', { theme: 'dark' });
      return memory.add({ ...who, target: { kind: 'user' }, text: 'Сначала показывать ответственного.' });
    }, user);
    assert.equal(saved.ok, true);
    await proposeNote(page, home, 'Это ещё не подтверждено.');
    const checked = await page.evaluate(who => window.flow.memory.list(who), user);
    assert.equal(checked.items.length, 1);
    assert.equal(checked.pending, 1);
    const original = await readFile(file);
    const bad = await page.evaluate(() => window.flow.settings.backup());
    const [unverified] = await page.evaluate(async who => (await window.flow.settings.backups(who)).entries, user);
    await writeFile(join(home, bad), 'broken');
    await assert.rejects(page.evaluate(input => window.flow.settings.restore(input), {
      ...user, ref: { path: unverified.path, digest: unverified.digest },
    }));
    await button('Создать копию').click();
    await page.getByText(/Копия проверена/).waitFor();
    const choice = page.getByLabel('Копия настроек', { exact: true });
    await choice.waitFor();
    assert.notEqual(await chosen(choice), bad);
    await page.evaluate(async () => {
      const { settings } = window.flow;
      await settings.set('general', { theme: 'light' });
      await settings.set('memory', { memoryEnabled: false });
      await settings.editAccess({ kind: 'application', epoch: (await settings.access()).epoch, enabled: false });
    });
    await desktop.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
    await button('Восстановить из копии').click();
    await page.getByText('Восстановление отменено').waitFor();
    assert.equal((await page.evaluate(() => window.flow.settings.get('general'))).theme, 'light');
    await approve('Восстановить из копии');
    assert.ok((await readdir(join(home, 'backups'))).some(name => name.startsWith('before-restore-')));
    assert.deepEqual(await readFile(file), original);
    user = await open();
    const restored = await page.evaluate(async who => ({
      theme: (await window.flow.settings.get('general')).theme,
      memory: (await window.flow.settings.get('memory')).memoryEnabled,
      application: (await window.flow.settings.access()).application,
      pending: (await window.flow.inbox.memory(who)).length,
    }), user);
    assert.deepEqual(restored, { theme: 'dark', memory: false, application: false, pending: 1 });
    await approve('Сбросить состояние');
    assert.ok(!(await readdir(join(home, 'state'))).includes('runtime.db'));
    assert.deepEqual(await readFile(file), original);
    user = await open();
    const after = await page.evaluate(s => window.flow.memory.search({ ...s, text: 'ответственного' }), user);
    assert.equal(after.pending, 0);
    assert.equal(after.items.length, 1);
    assert.equal(after.items[0].entry.id, checked.items[0].entry.id);
    assert.equal(after.items[0].lastUsed, null);
    assert.equal(after.items[0].lastRun, null);
    await page.evaluate(() => { location.hash = '#/memory'; });
    const note = page.getByRole('article', { name: 'Предпочтения' });
    await note.getByText('Сначала показывать ответственного.').waitFor();
    assert.equal(await note.getByText(/Пригодилась/).count(), 0);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});
