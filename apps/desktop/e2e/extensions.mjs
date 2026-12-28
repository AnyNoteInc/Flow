import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summaryGraph } from '@flow/shared';
import { programFile } from './support/mcp-server.mjs';
import { testProfiles } from './support/stage-three.mjs';
import { openTab } from './support/navigate.mjs';
import { until } from './support/workflow.mjs';

const profile = '---\nname: reviewer\ntitle: Проверка оплат\nmodel: detailed\nskills: [checklist]\nmcp: [docs]\nsandbox: read-only\ncomputer_use: false\n---\nСверяй состав заказа и оплаты.\n';
const skill = '---\nname: checklist\ndescription: Проверка результата\n---\nПроверь источник каждого вывода.\n';
const server = programFile('docs') + 'enabled_tools=["search"]\n[mcp_servers.docs.flow]\nagents=["reviewer"]\n';

// S7-12: «Агенты», «MCP-серверы» and «Скиллы» are a list and the details of the chosen item: its state, rights and
// users. A workflow with a reviewer agent shows up at the role, at the skill of the reviewer profile and at the server
// given to reviewers. «Codex» holds the sign-in and Computer Use only (S8-05).
testProfiles('«Расширения» show the state, rights and users of roles, skills and servers, and the sign-in to Codex', { timeout: 120_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-extensions-'));
  let desktop;
  try {
    desktop = await launch(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(20_000);
    await page.setViewportSize({ width: 1440, height: 960 });
    await until(page, async () => !!(await window.flow.chat.state('main')).route);
    // Zod probes for eval once on its own and works without it (select.mjs); any other violation counts.
    await page.evaluate(() => document.addEventListener('securitypolicyviolation', event => {
      if (event.blockedURI !== 'eval') window.cspViolations = [...window.cspViolations ?? [], event.violatedDirective + ' ' + event.blockedURI];
    }));
    await Promise.all(['agents', 'skills/checklist', 'mcp'].map(folder => mkdir(join(home, folder), { recursive: true })));
    await writeFile(join(home, 'agents/reviewer.md'), profile);
    await writeFile(join(home, 'skills/checklist/SKILL.md'), skill);
    await writeFile(join(home, 'mcp/docs.toml'), server);
    const graph = summaryGraph('order-review', 'billing-api', 'billing');
    await page.evaluate(graph => window.flow.workflows.saveDraft({ expected: null, graph: { ...graph, name: 'Проверка заказов',
      nodes: graph.nodes.map(node => node.type === 'agent' ? { ...node, parameters: { ...node.parameters, role: 'reviewer' } } : node) } }), graph);
    const detail = page.getByRole('region', { name: 'Сведения' });
    const block = name => detail.getByRole('region', { name, exact: true });
    const users = () => block('Кто пользуется');
    const blocks = async () => { for (const name of ['Состояние', 'Права', 'Кто пользуется']) await block(name).waitFor(); };
    const workflowLink = () => users().getByRole('link', { name: 'Проверка заказов', exact: true });

    // «Агенты»: the three roles of every build and, in the training build, the reviewer profile.
    await page.getByRole('navigation', { name: 'Основная навигация' }).getByRole('link', { name: 'Расширения', exact: true }).click();
    const roles = page.getByRole('listbox', { name: 'Роли и профили' });
    await roles.locator('[data-item="profile/reviewer"]').waitFor();
    assert.deepEqual((await roles.getByRole('option').evaluateAll(items => items.map(item => item.dataset.item))).slice(0, 3),
      ['role:analyst', 'role:developer', 'role:reviewer']);
    await roles.locator('[data-item="role:reviewer"]').click();
    await detail.getByRole('heading', { name: 'Ревьюер', level: 3 }).waitFor();
    await blocks();
    await block('Состояние').getByText('Усилие рассуждения').waitFor();
    await block('Права').getByRole('link', { name: 'Права и безопасность' }).waitFor();
    await workflowLink().waitFor();
    assert.equal(await workflowLink().getAttribute('href'), '#/processes?workflow=order-review');
    await users().getByRole('link', { name: 'reviewer', exact: true }).waitFor();
    assert.match(page.url(), /[?&]id=role%3Areviewer/);
    // The role of the summary moved to the reviewer, so the analyst has no workflow left.
    await roles.locator('[data-item="role:analyst"]').focus();
    await page.keyboard.press('Home');
    await detail.getByRole('heading', { name: 'Аналитик', level: 3 }).waitFor();
    assert.equal(await workflowLink().count(), 0);
    await roles.locator('[data-item="profile/reviewer"]').click();
    await detail.getByRole('article', { name: 'Профиль reviewer' }).waitFor();
    await blocks();
    await workflowLink().waitFor();
    await roles.locator('[data-item="role:reviewer"]').click();
    await page.getByRole('combobox', { name: 'Инструкция роли' }).waitFor();

    // «Скиллы»: the skill reaches the workflow through the profile that names it.
    await openTab(page, 'Расширения', 'Скиллы');
    const skills = page.getByRole('listbox', { name: 'Скиллы' });
    await skills.locator('[data-item="skill/checklist"]').click();
    await detail.getByRole('article', { name: 'Скилл checklist' }).waitFor();
    await blocks();
    await block('Права').getByText('Без скриптов').waitFor();
    await users().getByRole('link', { name: 'reviewer', exact: true }).waitFor();
    await workflowLink().waitFor();
    // A new skill that sorts after the others stays chosen once saved, while the list is still the old one.
    await page.getByRole('button', { name: 'Новый скилл', exact: true }).click();
    await page.getByRole('textbox', { name: 'Имя файла без расширения' }).fill('zeta-notes');
    await page.getByRole('button', { name: 'Сохранить файл', exact: true }).click();
    await detail.getByRole('article', { name: 'Скилл zeta-notes' }).waitFor();
    await skills.locator('[data-item="skill/zeta-notes"][aria-selected="true"]').waitFor();
    assert.match(new URL(page.url()).hash, /[?&]id=skill%2Fzeta-notes/);

    // «MCP-серверы»: the server given to reviewers. It is not on yet.
    await openTab(page, 'Расширения', 'MCP-серверы');
    const servers = page.getByRole('region', { name: 'Внешние MCP-серверы' });
    await servers.getByRole('listbox', { name: 'Серверы' }).locator('[data-item="mcp/docs.toml"]').click();
    const card = detail.getByRole('article', { name: 'Сервер docs' });
    await card.getByRole('button', { name: 'Включить', exact: true }).waitFor();
    await card.getByText('Подробности', { exact: true }).click();
    await card.getByText('Ревьюер', { exact: true }).waitFor();
    await users().getByRole('link', { name: 'reviewer', exact: true }).waitFor();
    // The step gets the server only through a confirmed profile of its role: not while the profile waits.
    assert.equal(await workflowLink().count(), 0);
    await openTab(page, 'Расширения', 'Агенты');
    await roles.locator('[data-item="profile/reviewer"]').click();
    const reviewer = detail.getByRole('article', { name: 'Профиль reviewer' });
    await reviewer.getByRole('button', { name: 'Подтвердить версию' }).click();
    await reviewer.getByText('Подтверждён', { exact: true }).waitFor();
    await openTab(page, 'Расширения', 'MCP-серверы');
    await servers.getByRole('listbox', { name: 'Серверы' }).locator('[data-item="mcp/docs.toml"]').click();
    await card.getByText('Подробности', { exact: true }).click();
    await workflowLink().waitFor();

    // «Codex»: the sign-in and Computer Use, nothing else.
    await openTab(page, 'Расширения', 'Codex');
    await page.getByRole('heading', { name: 'Computer Use', level: 2 }).waitFor();
    assert.deepEqual(await page.locator('.page').getByRole('heading', { level: 2 }).allTextContents(), ['Codex', 'Computer Use']);

    // No horizontal scroll on any tab, wide and narrow.
    for (const [width, height] of [[1440, 960], [860, 600]]) {
      await page.setViewportSize({ width, height });
      for (const tab of ['Агенты', 'Codex', 'MCP-серверы', 'Скиллы']) {
        await openTab(page, 'Расширения', tab);
        if (tab === 'Codex') await page.locator('.computer-card .account-status').waitFor();
        else {
          await page.locator('.extension-layout, .flow-list-detail').first().waitFor();
          if (tab === 'MCP-серверы') await detail.getByText('Подробности', { exact: true }).click();
          await block('Кто пользуется').waitFor();
        }
        assert.ok(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1), tab + ' at ' + width);
      }
    }
    assert.deepEqual(await page.evaluate(() => window.cspViolations ?? []), []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
}, [0]);
