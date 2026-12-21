import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';
import { until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';

testProfiles('repository settings are closed by default, versioned and bound to local targets', { timeout: 70_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-repos-'));
  let app, page;
  const button = (name, root = page) => root.getByRole('button', { name, exact: true });
  const row = id => page.getByRole('article', { name: id });
  const open = async () => {
    app = await launch(home);
    page = await app.firstWindow();
    page.setDefaultTimeout(9_000);
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await button('Репозитории').click();
    return until(page, async () => {
      const { generation, route } = await window.flow.chat.state('main');
      return route && { generation };
    });
  };
  try {
    const session = await open();
    const list = () => page.evaluate(input => window.flow.repos.list(input), session);
    const original = await readdir(join(home, 'workspace/repos'));
    const { epoch } = await list();
    const ids = ['catalog-api', 'shipping-api'];
    for (const id of ids) {
      await button('Добавить репозиторий').click();
      assert.equal(await page.getByRole('switch', { name: 'Код не покидает периметр' }).isChecked(), true);
      await button('Разбор ошибок').click();
      await page.getByLabel('Команда тестов').fill('pnpm test --check');
      await button('Сохранить проект').click();
      await row(id).getByText('Без кода и снимков').waitFor();
      await row(id).getByText(/Codex получает только текст события, без файлов, изменений и снимков экрана/).waitFor();
      await button('Изменить проект', row(id)).click();
      await choose(page.getByLabel('Ветка', { exact: true }), 'develop');
      if (id === ids[0]) await choose(page.getByLabel('Рабочая копия', { exact: true }), 'local');
      await button('Сохранить проект').click();
      await row(id).getByText(/develop/).waitFor();
      await button('Отключить', row(id)).click();
      await row(id).getByText('Отключён').waitFor();
    }
    assert.deepEqual(await readdir(join(home, 'workspace/repos')), original);
    const stored = await list();
    assert.equal(stored.projects.length, 2);
    const { revision, ...item } = stored.projects[0].item;
    const update = (values = {}, meta = {}) => page.evaluate(command => window.flow.repos.update(command),
      { ...session, epoch: stored.epoch, expected: revision, ...meta, item: { ...item, ...values } });
    for (const values of [
      { path: '/outside' }, { remote: 'https://me:pass@gitlab.invalid/store/catalog-api.git' },
      { workflows: ['unknown-graph'] }, { links: { jiraProject: 'OTHER' } }, { source: '../local' },
      { remote: stored.projects[1].item.remote }, { setup: 'pnpm install && pnpm test' }, { setup: 'docker login -u demo -p placeholder' },
    ]) await assert.rejects(update(values));
    await assert.rejects(update({}, { epoch }));
    await assert.rejects(update({}, { expected: 1 }));
    await assert.rejects(page.evaluate(command => window.flow.repos.add(command),
      { ...session, item, expected: null, epoch: stored.epoch }));
    assert.deepEqual(await list(), stored);
    await app.close();
    const fresh = await open();
    const restored = await page.evaluate(input => window.flow.repos.list(input), fresh);
    assert.deepEqual(restored.projects, stored.projects);
    for (const { item, location } of restored.projects) {
      assert.equal(item.test, 'pnpm test --check');
      assert.equal(item.enabled, false);
      assert.deepEqual(item.workflows, ['sentry-fix']);
      assert.match(location, /^workspace\/repos\/(source-catalog-api|shipping-api)$/);
      assert.deepEqual(item.links, restored.targets.find(t => t.id === item.id).links);
    }
  } finally { try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); } }
});
