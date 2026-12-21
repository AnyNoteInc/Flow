import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companyPackage } from './support/company-package.mjs';
import { companyServer } from './support/company-server.mjs';
import { launchCompany } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

const project = 'shop/checkout';
const tokens = { sentry: 'sntrys_e2eRehearsal4Tq8', gitlab: 'glpat-e2eRehearsal9Wm2' };
const source = `export const total = items => items.reduce((sum, item) => sum + item.price);\n`;
const files = {
  'package.json': JSON.stringify({ name: 'checkout', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
  'src/total.mjs': source,
};
async function stored(folder) {
  const entries = await readdir(folder, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory() ? stored(join(folder, entry.name)) :
    entry.isFile() ? [join(folder, entry.name)] : []))).flat();
}

// S6-17.7: the way of a company error, outside the replay mode. Only the systems at the far ends are
// played: Sentry, GitLab and git answer on loopback over HTTPS with the company's own certificate
// authority, and a script answers for Codex. n8n, polling, worktrees, the Inbox and delivery are real.
test('a new Sentry error becomes a merge request in the company GitLab only after a person approved the change',
  { timeout: 300_000, skip: process.platform !== 'darwin' && 'The pilot platform is macOS' }, async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-rehearsal-'));
    const [app, company] = await Promise.all([companyPackage(),
      companyServer({ files, project, sentryProject: 'checkout', organization: 'acme', tokens })]);
    let desktop;
    try {
      desktop = await launchCompany(home, app);
      const page = await desktop.firstWindow();
      page.setDefaultTimeout(30_000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await until(page, async () => (await window.flow.engine.status()).state === 'ready', undefined, 90_000);

      // Connections: the address, the authority and the projects; the token goes to the vault.
      const polling = { pageSize: 50, maxPages: 5, settleSeconds: 0 };
      for (const connection of [
        { kind: 'sentry', name: 'sentry', origin: company.origins.sentry, ca: company.ca, organization: 'acme', projects: ['checkout'], token: '${secret:company.sentry.token}', polling },
        { kind: 'gitlab', name: 'gitlab', origin: company.origins.gitlab, ca: company.ca, projects: [project], token: '${secret:company.gitlab.token}', polling },
      ]) {
        const saved = await page.evaluate(input => window.flow.company.connections.save(input), { expected: null, secrets: { token: tokens[connection.kind] }, connection });
        assert.equal(saved.ok, true);
        const check = await page.evaluate(name => window.flow.company.connections.check(name), connection.name);
        assert.equal(check.result, 'ok', connection.name);
      }
      // The repository, the rule and the access: what the person sets up once.
      const { generation } = await until(page, async () => { const { generation, route } = await window.flow.chat.state('main'); return route && { generation }; });
      await page.evaluate(async generation => {
        const { epoch, targets } = await window.flow.repos.list({ generation });
        const { id, remote } = targets[0];
        await window.flow.repos.add({ generation, epoch, expected: null, item: { id, remote, source: 'clone', perimeter: false, enabled: true, defaultBranch: 'main',
          setup: '', test: 'npm test', links: { sentryProject: 'checkout' }, agents: ['developer', 'reviewer'], workflows: ['sentry-fix'] } });
        await window.flow.rules.save({ id: 'company-errors', revision: 0, source: 'sentry', project: 'checkout', eventType: 'issue.created', state: 'unresolved',
          workflowId: 'sentry-fix', priority: 5, windowMinutes: 60, inbox: 'direct', enabled: true });
        for (const source of ['gitlab', 'sentry']) {
          const { epoch } = await window.flow.settings.access();
          await window.flow.settings.editAccess({ kind: 'domain', epoch, source, enabled: true });
        }
      }, generation);
      // The first poll only learns the server's clock. An error after it is new.
      await until(page, async () => (await window.flow.settings.access()).connections.find(item => item.source === 'sentry').online);
      const issue = company.fail('TypeError: Reduce of empty array with no initial value');

      const card = page.getByRole('article', { name: /Reduce of empty array/ });
      await page.getByRole('link', { name: 'Входящие', exact: true }).click();
      await card.waitFor({ timeout: 120_000 });
      const [item] = await page.evaluate(() => window.flow.inbox.list({ status: 'pending' }));
      const { runId, content } = item, branch = 'flow/fix-' + runId;
      assert.deepEqual([content.issue, content.round, content.target], [issue.shortId, 1, { repository: project, branch, base: 'main' }]);
      assert.match(content.diff, /^\+.*sum \+ item\.price, 0\)/m);
      assert.match(content.tests[0], /^npm test · пройдены/);
      // Until the person decides, GitLab has been read and never written to.
      assert.deepEqual(company.writes(), []);
      assert.equal(company.branchOf(branch), undefined);
      await card.getByRole('button', { name: 'Принять' }).click();
      await until(page, async id => (await window.flow.runs.get(id)).status === 'completed', runId, 60_000);

      const [opened, ...others] = company.mergeRequests;
      assert.deepEqual(others, []);
      assert.deepEqual([opened.source_branch, opened.target_branch, opened.sha], [branch, 'main', company.branchOf(branch)]);
      assert.match(opened.title, /^Исправление CHECKOUT-7: TypeError/);
      assert.ok(opened.description.includes(company.origins.sentry + 'organizations/acme/issues/' + issue.id + '/'));
      assert.ok(!opened.description.includes('elsewhere.invalid'));
      assert.deepEqual(company.files('main', branch), ['src/total.mjs', 'test/empty.test.mjs']);
      assert.equal(company.show(branch, 'src/total.mjs'), source.replace('item.price)', 'item.price, 0)'));
      assert.equal(company.show('main', 'src/total.mjs'), source);
      assert.equal(company.log(branch).length, 2);
      assert.deepEqual(company.writes().map(({ method, path }) => method + ' ' + path.split('/').slice(5).join('/')), ['POST repository/commits', 'POST merge_requests']);
      const run = await page.evaluate(id => window.flow.runs.get(id), runId);
      assert.deepEqual([run.delivery.mode, run.delivery.stage, run.delivery.commit, run.delivery.mr.url],
        ['live', 'draft', opened.sha, company.origins.gitlab + project + '/-/merge_requests/18']);
      assert.equal(existsSync(join(home, 'workspace/worktrees', runId)), false);
      await page.evaluate(id => { location.hash = '#/processes?run=' + id; }, runId);
      await page.getByRole('heading', { name: 'MR !18', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Открыть в GitLab' }).waitFor();
      assert.ok(!Object.values(tokens).some(token => JSON.stringify(run).includes(token)));
      assert.deepEqual(errors, []);
      await desktop.close();
      desktop = undefined;

      // Codex saw the error and the change; the tests ran in its sandbox.
      const codex = (await readFile(join(home, 'state/rehearsal.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(codex.map(item => item.outcome ?? item.command?.join(' ') ?? item), ['fix', 'npm test', 'accept']);
      assert.ok(codex[0].prompt.includes(issue.shortId));
      if (!codex[1].sandbox) console.log('Pinned Codex is not downloaded: the repository tests ran without its sandbox');
      // Neither token is written anywhere, in clear or as git sends it.
      const secrets = [...Object.values(tokens), Buffer.from('oauth2:' + tokens.gitlab).toString('base64')].map(value => Buffer.from(value));
      for (const file of await stored(home)) {
        const data = await readFile(file);
        assert.ok(!secrets.some(secret => data.includes(secret)), file);
      }
      const journal = (await Promise.all((await stored(join(home, 'logs'))).map(file => readFile(file, 'utf8')))).join('\n');
      assert.ok(journal.includes('delivery.opened') && !journal.includes('network.blocked'));
    } finally {
      await desktop?.close();
      await company.close();
      await rm(home, { recursive: true, force: true });
    }
  });
