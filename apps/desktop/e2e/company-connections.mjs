import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';

async function files(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)]))).flat();
}

// S6-17.1: company connections are saved without reaching the company. The test build keeps
// their secrets in memory; neither flow.db, logs nor the renderer ever see the token again.
testProfiles('company connections keep their token out of the profile and the window', { timeout: 90_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-company-'));
  const token = 'glpat-e2eCompanyToken7Qw3';
  let desktop;
  try {
    desktop = await launch(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Подключения', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Подключения компании' });
    await panel.getByText('Подключений пока нет.').waitFor();
    await panel.getByRole('button', { name: 'Добавить подключение' }).click();
    await panel.getByLabel('Имя подключения').fill('gitlab-main');
    await panel.getByLabel('Адрес').fill('https://gitlab.company.test/');
    await panel.getByLabel('Проекты (группа/проект)').fill('payments/billing-api');
    await panel.getByRole('button', { name: 'Сохранить подключение' }).click();
    await panel.getByText(/Введите секрет/).waitFor();
    await panel.getByLabel('Токен').fill(token);
    await panel.getByRole('button', { name: 'Сохранить подключение' }).click();
    await panel.getByText('Подключение «gitlab-main» сохранено.').waitFor();
    const card = panel.getByRole('article', { name: 'gitlab-main' });
    await card.getByText('https://gitlab.company.test/').waitFor();

    // Projects change without the token; a new address asks for it again.
    await card.getByRole('button', { name: 'Изменить' }).click();
    assert.equal(await panel.getByLabel('Токен').inputValue(), '');
    assert.match(await panel.getByLabel('Токен').getAttribute('placeholder'), /Сохранён/);
    await panel.getByLabel('Проекты (группа/проект)').fill('payments/billing-api\npayments/ledger');
    await panel.getByRole('button', { name: 'Сохранить подключение' }).click();
    await panel.getByText('Подключение «gitlab-main» сохранено.').waitFor();
    await card.getByRole('button', { name: 'Изменить' }).click();
    await panel.getByLabel('Адрес').fill('https://gitlab.elsewhere.test/');
    await panel.getByRole('button', { name: 'Сохранить подключение' }).click();
    await panel.getByText(/Введите секрет/).waitFor();
    await panel.getByRole('button', { name: 'Отмена' }).click();

    const listed = await page.evaluate(() => window.flow.company.connections.list());
    assert.deepEqual(listed.map(item => [item.connection.name, item.revision, item.connection.projects, item.connection.token]),
      [['gitlab-main', 2, ['payments/billing-api', 'payments/ledger'], '${secret:company.gitlab-main.token}']]);
    assert.ok(!JSON.stringify(listed).includes(token));
    // The window cannot point a connection at a secret the core did not give it.
    await assert.rejects(page.evaluate(() => window.flow.company.connections.save({ expected: null, secrets: {},
      connection: { kind: 'sentry', name: 'sentry', origin: 'https://sentry.company.test/', organization: 'company', projects: ['api'],
        token: '${secret:company.gitlab-main.token}' } })));
    assert.ok(!(await page.content()).includes(token));

    await card.getByRole('button', { name: 'Удалить' }).click();
    await card.getByRole('button', { name: 'Удалить' }).click();
    await panel.getByText('Подключение удалено вместе с секретами.').waitFor();
    assert.deepEqual(await page.evaluate(() => window.flow.company.connections.list()), []);
    await desktop.close();
    desktop = undefined;
    for (const file of await files(home)) assert.ok(!(await readFile(file)).includes(token), file);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});
