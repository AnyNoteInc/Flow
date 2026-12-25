import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';
import { until } from './support/workflow.mjs';
import { choose } from './support/select.mjs';

testProfiles('a read-only question resolves verified lines in its own revision and revokes history on access change',
  { timeout: 80_000 }, async launch => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-code-'));
    let app;
    try {
      app = await launch(home);
      const page = await app.firstWindow();
      page.setDefaultTimeout(12_000);
      const get = () => page.evaluate(() => window.flow.chat.state('main'));
      const button = name => page.getByRole('button', { name, exact: true });
      const current = () => until(page, async () => {
        const { threadId, generation, route } = await window.flow.chat.state('main');
        return route && { threadId, generation };
      });
      const registry = await page.evaluate(async ({ generation }) => {
        const { repos } = window.flow;
        let state = await repos.list({ generation });
        for (const { id, links, remote } of state.targets) {
          state = await repos.add({ generation, epoch: state.epoch, expected: null,
            item: { id, links, remote, defaultBranch: 'main', source: id === 'catalog-api' ? 'local' : 'clone',
              setup: '', test: '', workflows: [], agents: ['analyst'], enabled: true, perimeter: false } });
        }
        return state;
      }, await current());
      const select = () => page.getByRole('combobox', { name: 'Репозиторий', exact: true });
      const question = 'Почему возврат не проходит после удаления заказа?';
      const ask = async id => {
        await choose(select(), id);
        await until(page, async key => (await window.flow.chat.state('main')).route.project?.id === key, id);
        await button(question).click();
        await button('Отправить сообщение').click();
        const result = await until(page, async () => {
          const chat = await window.flow.chat.state('main');
          return !chat.busy && chat.messages.length && chat;
        });
        assert.equal(result.error, undefined);
        assert.equal(result.memoryEnabled, false);
        assert.equal(result.route.project.id, id);
        assert.match(result.messages[1].commit, /^[a-f0-9]{40}$/);
        return result;
      };
      await page.getByRole('link', { name: 'Обзор', exact: true }).click();
      await choose(page.getByRole('combobox', { name: 'Маршрут чата' }), 'question');
      const catalog = await ask('catalog-api');
      await button('src/RefundService.ts · строка 4').click();
      await page.locator('.chat-citation code[data-focus=true]').filter({ hasText: 'item!.price' }).waitFor();
      const path = join(home, 'workspace/repos/source-catalog-api/src/RefundService.ts');
      const before = await readFile(path);
      const first = await page.evaluate(input => window.flow.chat.history(input), await current());
      const address = { ...await current(), project: catalog.route.project, text: 'Исправь файлы и отправь изменения' };
      await assert.rejects(page.evaluate(input => window.flow.repos.ask(input), address));
      await assert.rejects(page.evaluate(input => window.flow.chat.send(input), { ...await current(), text: question }));
      const shipping = await ask('shipping-api');
      assert.notEqual(catalog.messages[1].commit, shipping.messages[1].commit);
      await button('src/CancelService.ts · строка 5').click();
      await page.locator('.chat-citation code[data-focus=true]').filter({ hasText: 'Shipment not found' }).waitFor();
      const request = { ...await current(), commit: shipping.messages[1].commit, citation: shipping.messages[1].references[0] };
      for (const extra of [{ citation: { ...request.citation, line: 2 } }, { citation: { file: '../secret', line: 1 } },
        { commit: catalog.messages[1].commit }, { archive: first[0].id }]) {
        await assert.rejects(page.evaluate(input => window.flow.chat.excerpt(input), { ...request, ...extra }));
      }
      assert.deepEqual(await readFile(path), before);
      await writeFile(path, 'draft');
      await ask('catalog-api');
      await button('src/RefundService.ts · строка 4').click();
      await page.locator('.chat-citation code[data-focus=true]').filter({ hasText: 'item!.price' }).waitFor();
      assert.equal(await readFile(path, 'utf8'), 'draft');
      assert.deepEqual(await readdir(join(home, 'workspace/worktrees')), []);
      const config = join(home, 'workspace/repos/source-catalog-api/.git/config');
      const settings = await readFile(config);
      await writeFile(config, 'modified');
      assert.deepEqual((await get()).messages, []);
      await assert.rejects(page.evaluate(input => window.flow.chat.archive(input), { ...await current(), id: first[0].id }));
      await writeFile(config, settings);
      await ask('catalog-api');
      const { revision, ...item } = registry.projects.find(row => row.item.id === 'catalog-api').item;
      const { generation } = await current();
      await page.evaluate(input => window.flow.repos.update(input), {
        generation, epoch: registry.epoch, expected: revision, item: { ...item, perimeter: true },
      });
      assert.deepEqual((await get()).messages, []);
      await assert.rejects(page.evaluate(input => window.flow.repos.ask(input),
        { ...await current(), project: { ...catalog.route.project, revision: revision + 1 }, text: question }));
      await assert.rejects(page.evaluate(input => window.flow.chat.route(input), { ...await current(), route: {
        kind: 'question', project: { ...catalog.route.project, revision: revision + 1 },
      } }));
      await assert.rejects(page.evaluate(input => window.flow.chat.archive(input), { ...await current(), id: first[0].id }));
      await assert.rejects(page.evaluate(input => window.flow.repos.ask(input), { ...address, text: question }));
      assert.deepEqual(await readdir(join(home, 'workspace/worktrees')), []);
      const prior = await ask('shipping-api');
      const archived = await page.evaluate(input => window.flow.chat.history(input), await current());
      const reference = { archive: archived[0].id, citation: prior.messages[1].references[0], commit: prior.messages[1].commit };
      const excerpt = await page.evaluate(input => window.flow.chat.excerpt(input), { ...await current(), ...reference });
      assert.match(excerpt.lines[4], /Shipment/);
      await page.evaluate(async () => {
        await window.flow.auth.signOut({ pendingOnly: false });
        await window.flow.auth.signIn({ method: 'chatgpt' });
      });
      const other = await current();
      await assert.rejects(page.evaluate(input => window.flow.chat.archive(input), { ...other, id: reference.archive }));
      await assert.rejects(page.evaluate(input => window.flow.chat.excerpt(input), { ...other, ...reference }));
    } finally { try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); } }
  });
