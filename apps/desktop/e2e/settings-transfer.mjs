import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { regressionProfiles, verifyRun } from './support/stage-four.mjs';
import { proposeNote } from './support/memory.mjs';
import { until } from './support/workflow.mjs';

regressionProfiles('exports only a stable root snapshot from the active training account', { timeout: 45_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-export-'));
  let desktop;
  try {
    desktop = await launch(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    const file = join(home, 'flow.export.toml');
    await until(page, async () => (await window.flow.chat.state('main')).generation);
    assert.equal(await proposeNote(page, home, 'Текст кандидата не переносится.'), 'pending');
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Данные и журналы' }).click();
    await page.getByRole('button', { name: 'Экспорт всех настроек' }).click();
    await page.getByText('Сохранено в папке «Потока» · flow.export.toml').waitFor();
    const first = await readFile(file, 'utf8');
    assert.doesNotMatch(first, /Текст кандидата|workspace|approval|digest|threadId/);
    assert.match(first, /\[repos\.billing-api\]/);
    await assert.rejects(page.evaluate(() => window.flow.settings.export('somewhere')));
    assert.equal(await page.evaluate(() => window.flow.settings.export()), 'flow.export.toml');
    assert.equal(await readFile(file, 'utf8'), first);
    await desktop.close(); desktop = undefined;
    await verifyRun(home);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});

regressionProfiles('imports the reviewed file on another profile with native confirmation and a verified backup', { timeout: 135_000 }, async launch => {
  const base = await realpath(tmpdir());
  const [source, destination] = await Promise.all(['one', 'two'].map(key => mkdtemp(join(base, 'flow-' + key + '-'))));
  let desktop;
  try {
    desktop = await launch(source);
    let page = await desktop.firstWindow();
    const session = () => until(page, async () => {
      const chat = await window.flow.chat.state('main');
      return chat.route && { generation: chat.generation };
    });
    await page.evaluate(async owner => {
      const { settings, repos, memory, comms } = window.flow;
      for (const {channel,connection,revision,purpose} of await comms.accounts(owner)) {
        await comms.configure({ ...owner,access:{ channel,connection,revision,enabled:true,allowReply:true } });
        if (purpose==='personal') await comms.refresh({ ...owner,channel });
      }
      if ((await comms.list(owner)).rows.length!==9) throw new Error('Missing training messages');
      await settings.set('general', { theme: 'dark', layout: 'compact' });
      await settings.set('codex', { slots: 2 });
      await settings.set('memory', { memoryMinRemaining: 55, memoryEnabled: false });
      const snapshot = await memory.settings(owner);
      await memory.configure({ ...owner, revision: snapshot.revision, value: { ...snapshot.value, budget: 2300 } });
      const { epoch, targets } = await repos.list(owner);
      const { id, links, remote } = targets.find(item => item.id === 'catalog-api');
      await repos.add({ ...owner, epoch, expected: null, item: { id, remote, links, defaultBranch: 'main', enabled: true,
        perimeter: false, agents: ['reviewer'], workflows: [], source: 'clone', setup: 'pnpm install', test: 'pnpm test' } });
      await settings.editAccess({ epoch: (await settings.access()).epoch, kind: 'tool', role: 'chat', name: 'watch_create', policy: 'deny' });
      const policies = (await settings.access()).tools.filter(row => row.selected !== 'deny' && row.choices.includes('deny')).slice(0, 10);
      for (const { name, role } of policies)
        await settings.editAccess({ epoch: (await settings.access()).epoch, kind: 'tool', role, name, policy: 'deny' });
      await settings.export();
    }, await session());
    await desktop.close();
    const file = join(destination, 'flow.export.toml');
    await copyFile(join(source, 'flow.export.toml'), file);
    const exported = await readFile(file,'utf8');
    for (const channel of ['mattermost','mail','telegram','notices']) assert.ok(exported.includes(channel));
    for (const text of ['tg-personal','mm-personal','mm-notices','training-mail','Мария','9101','7864320','Когда выйдет',
      'Олег','Вера','support@example.invalid','allowReply','comm_seen']) assert.ok(!exported.includes(text));
    desktop = await launch(destination, { engine: true });
    page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 80_000 });
    const credentials = await session();
    await assert.rejects(page.evaluate(() => window.flow.settings.import('../flow.export.toml')));
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Данные и журналы' }).click();
    const button = name => page.getByRole('button', { name, exact: true });
    const compare = async () => {
      await button('Сравнить настройки').click();
      await page.getByRole('heading', { name: 'Сравнение настроек' }).waitFor();
      await page.getByText('Периметр', { exact: true }).waitFor();
    };
    await compare();
    await button('Отмена').click();
    await page.getByText('Импорт отменён').waitFor();
    await compare();
    await appendFile(file, '\n# Изменён после проверки\n');
    await button('Подтвердить импорт').click();
    await page.getByText(/изменились после сравнения/).waitFor();
    assert.equal((await page.evaluate(() => window.flow.settings.get('general'))).theme, 'light');
    await desktop.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (_window, options) => {
        (globalThis.asked ??= []).push(options.detail);
        return { response: options.defaultId === 0 && options.cancelId === 0 ? 1 : 0 };
      };
    });
    await compare();
    await button('Подтвердить импорт').click();
    await page.getByText(/Настройки перенесены/).waitFor();
    // S8-06: every row that opens more is named, in as many windows as it takes.
    const asked = (await desktop.evaluate(() => globalThis.asked)).join('\n');
    const [, count] = /Станет доступно больше · (\d+)/.exec(asked);
    assert.equal(asked.split('\n').filter(line => line.includes(' → ')).length, Number(count) + (asked.includes('Срок хранения') ? asked.match(/^Хранение .* → /gm).length : 0));
    assert.match(asked, /Код внутри периметра · Да → Нет|Код внутри периметра · — → Нет/);
    const check = async profile => page.evaluate(async input => {
      const { settings, memory, repos, runs, inbox, engine } = window.flow;
      const access = await settings.access();
      return {
        theme: (await settings.get('general')).theme, slots: (await settings.get('codex')).slots,
        engine: (await engine.status()).slots, budget: (await memory.settings(input)).value.budget,
        personal: (await settings.get('memory')).memoryEnabled, profile: (await memory.codex.status()).enabled,
        project: (await repos.list(input)).projects[0].item.id,
        access: access.tools.find(row => row.role === 'chat' && row.name === 'watch_create').selected,
        active: await runs.list(), decisions: await inbox.publications(),
      };
    }, profile);
    const expected = { theme: 'dark', slots: 2, engine: 2, budget: 2300, personal: false, profile: false,
      project: 'catalog-api', access: 'deny', active: [], decisions: [] };
    assert.deepEqual(await check(credentials), expected);
    const imported = await page.evaluate(async s => {
      const {comms} = window.flow;
      const accounts=await comms.accounts(s);
      return [accounts.length,accounts.every(row=>row.imported && !row.enabled && !row.allowReply && !row.lastSync),
        (await comms.list(s)).rows.length];
    },credentials);
    assert.deepEqual(imported,[4,true,0]);
    assert.deepEqual(await readdir(join(destination,'state','telegram')),[]);
    const backups = (await readdir(join(destination, 'backups'))).filter(name => name.startsWith('before-import-'));
    assert.equal(backups.length, 1);
    assert.deepEqual(await readdir(join(destination, 'workspace/repos')), []);
    await desktop.close();
    desktop = await launch(destination);
    page = await desktop.firstWindow();
    assert.deepEqual(await check(await session()), expected);
    await desktop.close(); desktop = undefined;
    await Promise.all([source, destination].map(verifyRun));
  } finally {
    await desktop?.close();
    await Promise.all([source, destination].map(home => rm(home, { recursive: true, force: true })));
  }
});
