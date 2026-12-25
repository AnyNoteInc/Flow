import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';
import { until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';

testProfiles('profiles detect conflicts, recover checked instructions and require review of nested skill changes',
  { timeout: 95_000 }, async launch => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-profile-'));
    const file = join(home, 'agents/reviewer.md');
    const text = '---\nname: reviewer\ntitle: Проверка оплат\nmodel: detailed\nskills: [checklist]\nmcp: [docs]\nsandbox: read-only\ncomputer_use: false\n---\nСверяй состав заказа и оплаты.\n';
    let app;
    try {
      app = await launch(home);
      const page = await app.firstWindow();
      page.setDefaultTimeout(12_000);
      const session = await until(page, async () => {
        const { generation, route } = await window.flow.chat.state('main');
        return route && { generation };
      });
      const rows = () => page.evaluate(async s => (await window.flow.profiles.list(s)).rows, session);
      const button = name => page.getByRole('button', { name, exact: true });
      const select = page.getByRole('combobox', { name: 'Профиль или скилл' });
      const markdown = page.getByRole('textbox', { name: 'Текст Markdown' });
      const profile = page.getByRole('article', { name: 'Профиль reviewer' });
      // S7-12: «Расширения» list the roles and profiles; the skills have their own tab.
      await page.evaluate(() => { location.hash = '#/extensions'; });
      await page.getByRole('listbox', { name: 'Роли и профили' }).locator('[data-item="profile/reviewer"]').click();
      await profile.getByText('Встроен', { exact: true }).waitFor();
      await button('Создать свою копию').click();
      await markdown.fill(text);
      await button('Сохранить файл').click();
      await profile.getByText('Нужно подтверждение').waitFor();
      assert.equal(await readFile(file, 'utf8'), text);
      const old = (await rows()).find(row => row.name === 'reviewer');
      await button('Подтвердить версию').click();
      await profile.getByText('Подтверждён', { exact: true }).waitFor();
      await button('Редактировать файл').click();
      await markdown.fill(text + 'Проверить сумму.');
      await writeFile(file, text.replace('detailed', 'unknown model'));
      await page.getByText(/Ваш текст сохранён в форме/).waitFor();
      assert.equal(await markdown.inputValue(), text + 'Проверить сумму.');
      assert.equal(await button('Сохранить файл').isDisabled(), true);
      await assert.rejects(page.evaluate(raw => window.flow.profiles.save(raw), { ...session, name: 'reviewer', kind: 'profile',
        expected: { path: old.path, revision: old.revision, digest: old.digest }, markdown: text }));
      await button('Отменить правку').click();
      await profile.getByText('Ошибка файла').waitFor();
      await button('Вернуть рабочую версию').click();
      await profile.getByText('Нужно подтверждение').waitFor();
      assert.equal(await readFile(file, 'utf8'), text);
      assert.equal(await button('Вернуть рабочую версию').count(), 0);
      await button('Подтвердить версию').click();
      await profile.getByText('Подтверждён', { exact: true }).waitFor();
      await writeFile(file, text + 'Проверь сроки.');
      await profile.getByText(/Проверь сроки/).waitFor();
      await button('Отклонить версию').click();
      await profile.getByText('Отключён').waitFor();
      await page.evaluate(() => { location.hash = '#/extensions/skills'; });
      await button('Новый скилл').click();
      await button('Сохранить файл').click();
      const skill = page.getByRole('article', { name: 'Скилл checklist' });
      await skill.getByText('Без скриптов').waitFor();
      await button('Редактировать файл').click();
      await markdown.fill((await markdown.inputValue()) + 'Проверь повтор.');
      await button('Сохранить файл').click();
      await skill.getByText(/Проверь повтор/).waitFor();
      const dir = join(home, 'skills/checklist');
      await mkdir(join(dir, 'Scripts'));
      await skill.getByText('Нужно подтверждение').waitFor();
      for (const path of ['Scripts/review.sh', 'references/guide.md', 'assets/detail.md']) {
        await button('Подтвердить версию').click();
        await skill.getByText('Подтверждён', { exact: true }).waitFor();
        await mkdir(join(dir, path.split('/')[0]), { recursive: true });
        await writeFile(join(dir, path), 'Только пример. Без исполнения.');
        await skill.getByText('Нужно подтверждение').waitFor();
        await skill.getByText('skills/checklist/' + path, { exact: true }).waitFor();
      }
      await button('Подтвердить версию').click();
      await skill.getByText('Подтверждён', { exact: true }).waitFor();
      await writeFile(join(home, 'state/replacement.sh'), 'Только пример. Без исполнения.');
      await rename(join(home, 'state/replacement.sh'), join(dir, 'Scripts/review.sh'));
      await skill.getByText('Нужно подтверждение').waitFor();
      await button('Подтвердить версию').click();
      await skill.getByText('Подтверждён', { exact: true }).waitFor();
      await writeFile(join(dir, 'references/guide.md'), 'Другая версия.');
      await skill.getByText('Нужно подтверждение').waitFor();
      await page.getByRole('link', { name: 'Настройки', exact: true }).click();
      await button('Агенты и скиллы').click();
      await choose(select, 'skill/checklist');
      await button('Отклонить версию').click();
      await skill.getByText('Отключён').waitFor();
      assert.equal((await rows()).find(row => row.name === 'checklist').status, 'revoked');
    } finally { try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); } }
  });
