import assert from 'node:assert/strict';
import { until } from './workflow.mjs';

// What the person sets up once before the pilot, in the rehearsal profile (S6-17.7, S6-16).
export const project = 'shop/checkout';
export const tokens = { sentry: 'sntrys_e2eRehearsal4Tq8', gitlab: 'glpat-e2eRehearsal9Wm2', jira: 'jira-e2eRehearsal6Kd3' };
export const source = `export const total = items => items.reduce((sum, item) => sum + item.price);\n`;
export const files = {
  'package.json': JSON.stringify({ name: 'checkout', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
  'src/total.mjs': source,
};
export const systems = { files, project, sentryProject: 'checkout', organization: 'acme', tokens };

export async function connectCompany(page, company, { jira = false } = {}) {
  await until(page, async () => (await window.flow.engine.status()).state === 'ready', undefined, 90_000);
  // Connections: the address, the authority and the projects; the token goes to the vault.
  const polling = { pageSize: 50, maxPages: 5, settleSeconds: 0 };
  for (const connection of [
    { kind: 'sentry', name: 'sentry', origin: company.origins.sentry, ca: company.ca, organization: 'acme', projects: ['checkout'], token: '${secret:company.sentry.token}', polling },
    { kind: 'gitlab', name: 'gitlab', origin: company.origins.gitlab, ca: company.ca, projects: [project], token: '${secret:company.gitlab.token}', polling },
    ...jira ? [{ kind: 'jira', name: 'jira', origin: company.origins.jira, ca: company.ca, projects: ['PAY'],
      auth: { scheme: 'bearer', token: '${secret:company.jira.token}' }, polling }] : [],
  ]) {
    const saved = await page.evaluate(input => window.flow.company.connections.save(input), { expected: null, secrets: { token: tokens[connection.kind] }, connection });
    assert.equal(saved.ok, true);
    const check = await page.evaluate(name => window.flow.company.connections.check(name), connection.name);
    assert.equal(check.result, 'ok', connection.name);
  }
  // The repository, the rule and the access.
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
}
