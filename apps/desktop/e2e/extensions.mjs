import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summaryGraph } from '@flow/shared';
import { testProfiles } from './support/stage-three.mjs';
import { openTab } from './support/navigate.mjs';
import { until } from './support/workflow.mjs';

const profile = '---\nname: reviewer\ntitle: Проверка оплат\nmodel: detailed\nskills: [checklist]\nmcp: [docs]\nsandbox: read-only\ncomputer_use: false\n---\nСверяй состав заказа и оплаты.\n';
const skill = '---\nname: checklist\ndescription: Проверка результата\n---\nПроверь источник каждого вывода.\n';
const server = '[mcp_servers.docs]\ncommand="flow-search"\nenabled_tools=["search"]\n[mcp_servers.docs.flow]\nagents=["reviewer"]\n';

/** A GitLab answering on loopback over HTTPS, with a certificate authority made for this run. */
async function companyGitLab(folder) {
  const run = (...args) => execFileSync('openssl', args, { cwd: folder, stdio: 'ignore' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Company Test CA');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=127.0.0.1');
  await writeFile(join(folder, 'san.ext'), 'subjectAltName=IP:127.0.0.1\n');
  run('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-extfile', 'san.ext');
  const seen = [];
  const gitlab = createServer({ key: await readFile(join(folder, 'server.key')), cert: await readFile(join(folder, 'server.pem')) }, (request, response) => {
    seen.push(request.url);
    response.writeHead(200, { 'content-type': 'application/json', date: new Date().toUTCString() });
    response.end(JSON.stringify(request.url === '/gitlab/api/v4/version' ? { version: '17.5.0' } :
      request.url?.startsWith('/gitlab/api/v4/projects/') ? { id: 7, path_with_namespace: 'payments/billing-api', default_branch: 'main',
        archived: false, permissions: { project_access: { access_level: 30 } } } : []));
  });
  await new Promise(resolve => gitlab.listen(0, '127.0.0.1', resolve));
  return { server: gitlab, seen, ca: await readFile(join(folder, 'ca.pem'), 'utf8'), origin: `https://127.0.0.1:${gitlab.address().port}/gitlab/` };
}

// S7-12: every tab of «Расширения» is a list and the details of the chosen item: its state, rights and users.
// A workflow with a reviewer agent shows up at the role, at the skill of the reviewer profile and at the server
// given to reviewers. A connection check is kept by the core, only in memory, and survives leaving the tab.
testProfiles('«Расширения» show the state, rights and users of roles, skills, servers and connections', { timeout: 120_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-extensions-'));
  const certificates = await mkdtemp(join(await realpath(tmpdir()), 'flow-extensions-ca-'));
  const gitlab = await companyGitLab(certificates);
  const token = 'glpat-e2eExtensionToken4Vb8';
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
    const save = connection => page.evaluate(input => window.flow.company.connections.save(input), connection);
    assert.equal((await save({ expected: null, secrets: { token }, connection: { kind: 'gitlab', name: 'gitlab-main', origin: gitlab.origin,
      ca: gitlab.ca, projects: ['payments/billing-api'], token: '${secret:company.gitlab-main.token}' } })).ok, true);
    // The summary reads Sentry through the connection named «sentry»; its company host is outside loopback.
    assert.equal((await save({ expected: null, secrets: { token: 'sntrys_e2eExtensions' }, connection: { kind: 'sentry', name: 'sentry',
      origin: 'https://sentry.company.test/', organization: 'company', projects: ['billing-api'], token: '${secret:company.sentry.token}' } })).ok, true);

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
    await page.getByRole('tablist', { name: 'Роль' }).waitFor();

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

    // «MCP-серверы»: the server given to reviewers. The training build knows its tools already and asks for the version.
    await openTab(page, 'Расширения', 'MCP-серверы');
    const servers = page.getByRole('region', { name: 'Внешние MCP-серверы' });
    await servers.getByRole('listbox', { name: 'Серверы' }).locator('[data-item="docs"]').click();
    const card = detail.getByRole('article', { name: 'Сервер docs' });
    await card.getByRole('button', { name: 'Подтвердить версию' }).waitFor();
    await blocks();
    await block('Права').getByText('Ревьюер', { exact: true }).waitFor();
    await users().getByRole('link', { name: 'reviewer', exact: true }).waitFor();
    // The step gets the server only through a confirmed profile of its role: not while the profile waits.
    assert.equal(await workflowLink().count(), 0);
    await openTab(page, 'Расширения', 'Агенты');
    await roles.locator('[data-item="profile/reviewer"]').click();
    const reviewer = detail.getByRole('article', { name: 'Профиль reviewer' });
    await reviewer.getByRole('button', { name: 'Подтвердить версию' }).click();
    await reviewer.getByText('Подтверждён', { exact: true }).waitFor();
    await openTab(page, 'Расширения', 'MCP-серверы');
    await servers.getByRole('listbox', { name: 'Серверы' }).locator('[data-item="docs"]').click();
    await workflowLink().waitFor();
    await page.locator('.settings-policies').waitFor();

    // «Подключения»: nothing is checked before the person asks; the core keeps the last check while the app runs.
    await openTab(page, 'Расширения', 'Подключения');
    const panel = page.getByRole('region', { name: 'Подключения компании' });
    const connections = panel.getByRole('listbox', { name: 'Подключения' });
    await connections.locator('[data-item="gitlab-main"]').click();
    const repository = detail.getByRole('article', { name: 'gitlab-main', exact: true });
    await repository.getByText('Не проверялось', { exact: true }).waitFor();
    assert.equal(gitlab.seen.length, 0);
    await blocks();
    await block('Права').getByText('payments/billing-api').waitFor();
    await block('Права').getByText('Только после решения во «Входящих»').waitFor();
    await users().getByText('Подключение не названо ни в одном процессе и канале «Связи».').waitFor();
    await repository.getByRole('button', { name: 'Проверить подключение' }).click();
    await repository.getByText('Подключено', { exact: true }).waitFor();
    assert.ok(gitlab.seen.length >= 2);
    await openTab(page, 'Расширения', 'Агенты');
    await roles.waitFor();
    await openTab(page, 'Расширения', 'Подключения');
    await connections.locator('[data-item="gitlab-main"]').click();
    const kept = repository.locator('[data-result=ok]');
    await kept.getByText('Подключено', { exact: true }).waitFor();
    assert.match(await kept.textContent(), /^Проверено .+ · Подключено/);
    await connections.locator('[data-item="gitlab-main"]').getByText('Подключено').waitFor();
    // A company host outside loopback is never reached from the test profile.
    const requests = gitlab.seen.length;
    await connections.locator('[data-item="sentry"]').click();
    const sentry = detail.getByRole('article', { name: 'sentry', exact: true });
    await sentry.getByRole('button', { name: 'Проверить подключение' }).click();
    await sentry.getByText('Сервер недоступен', { exact: true }).waitFor();
    assert.equal(gitlab.seen.length, requests);
    await workflowLink().waitFor();
    const rights = await block('Права').textContent();
    assert.ok(!rights.includes('://') && !rights.includes('sntrys_'), rights);

    // No horizontal scroll on any tab, wide and narrow.
    for (const [width, height] of [[1440, 960], [860, 600]]) {
      await page.setViewportSize({ width, height });
      for (const tab of ['Агенты', 'Подключения', 'MCP-серверы', 'Скиллы']) {
        await openTab(page, 'Расширения', tab);
        await page.locator('.extension-layout').first().waitFor();
        await block('Кто пользуется').waitFor();
        assert.ok(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1), tab + ' at ' + width);
      }
    }
    assert.deepEqual(await page.evaluate(() => window.cspViolations ?? []), []);
    assert.ok(!(await page.content()).includes(token));
    // The last check lives in the core's memory only: after a restart the connection is not checked again.
    await desktop.close();
    desktop = await launch(home);
    const again = await desktop.firstWindow();
    again.setDefaultTimeout(20_000);
    await again.evaluate(() => { location.hash = '#/extensions/connections?id=gitlab-main'; });
    await again.getByRole('region', { name: 'Сведения' }).getByRole('article', { name: 'gitlab-main', exact: true })
      .getByText('Не проверялось', { exact: true }).waitFor();
    assert.equal(gitlab.seen.length, requests);
    await desktop.close();
    desktop = undefined;
    for (const file of ['flow.db', 'state/runtime.db']) assert.ok(!(await readFile(join(home, file))).includes(token), file);
  } finally {
    await desktop?.close();
    gitlab.server.close();
    await rm(home, { recursive: true, force: true });
    await rm(certificates, { recursive: true, force: true });
  }
}, [0]);
