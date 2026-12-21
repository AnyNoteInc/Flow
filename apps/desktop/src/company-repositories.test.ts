import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openStorage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { repositoryConfig, type ServiceConnection } from '@flow/shared';
import { gitAuthorization } from './company-sources';
import { companyTargets, examples, processScope, repositoryHandlers, validTarget } from './repositories';

const gitlab: ServiceConnection = { kind: 'gitlab', name: 'gitlab', origin: 'https://git.corp.example:8443/',
  projects: ['shop/checkout', 'shop/sub/Checkout', 'platform/billing_api'], token: '${secret:company.gitlab.token}' };
const sentry: ServiceConnection = { kind: 'sentry', name: 'sentry', origin: 'https://sentry.corp.example/', organization: 'acme',
  projects: ['checkout'], token: '${secret:company.sentry.token}' };
const item = repositoryConfig.parse({ id: 'checkout', remote: 'https://git.corp.example:8443/shop/checkout.git', source: 'clone',
  perimeter: false, enabled: true, defaultBranch: 'release/2026', setup: 'pnpm install --frozen-lockfile', test: 'pnpm run test:unit',
  links: { sentryProject: 'checkout' }, agents: ['developer', 'reviewer'], workflows: ['sentry-fix'] });

it('offers the projects of the company GitLab connection with links from the other connections', () => {
  const targets = companyTargets([gitlab, sentry]);
  expect(targets.map(t => [t.id, t.remote])).toEqual([
    ['checkout', 'https://git.corp.example:8443/shop/checkout.git'],
    ['billing-api', 'https://git.corp.example:8443/platform/billing_api.git'],
  ]);
  expect(targets[0]!.company).toEqual({ sentryProject: ['checkout'], jiraProject: [] });
  expect(companyTargets([sentry])).toEqual([]);
  expect(validTarget(item, targets)).toBe(true);
  expect(validTarget(item, examples)).toBe(false);
  for (const change of [{ test: 'bash test.sh' }, { setup: 'curl example' }, { source: 'local' as const },
    { links: { sentryProject: 'other' } }, { links: { mattermostChannel: 'dev' } }, { remote: 'https://git.corp.example:8443/shop/other.git' },
    { setup: 'npx create-app' }, { setup: 'npm --yes exec tool' }, { launch: 'pnpm dlx serve', address: 'http://127.0.0.1:3000/' },
    { launch: 'pnpm dev' }, { address: 'http://127.0.0.1:3000/' }, { launch: 'bash run.sh', address: 'http://127.0.0.1:3000/' }])
    expect(validTarget({ ...item, ...change }, targets)).toBe(false);
  expect(validTarget({ ...item, launch: 'pnpm dev', address: 'http://localhost:3000/' }, targets)).toBe(true);
  expect(repositoryConfig.safeParse({ ...item, launch: 'pnpm dev', address: 'http://example.com:3000/' }).success).toBe(false);
  expect(repositoryConfig.safeParse({ ...item, test: 'pnpm test; rm -rf /' }).success).toBe(false);
  expect(repositoryConfig.safeParse({ ...item, test: './gradlew test' }).success).toBe(false);
});

it('keeps company projects in the settings outside the test profile and gives their code to the process', async () => {
  const home = mkdtempSync(join(tmpdir(), 'flow-company-projects-'));
  for (const folder of ['state', 'backups']) mkdirSync(join(home, folder));
  const db = await openStorage(home, { mode: 'live', migrationsFolder: join(import.meta.dirname, '../../../packages/db/migrations') });
  try {
    const handlers = repositoryHandlers(db, id => id === 1 ? 'owner' : undefined, createRedactor(), () => ['sentry-fix'], () => {});
    const command = { generation: 1, epoch: db.access.epoch(), expected: null, item };
    expect(() => handlers['repos.add']!(command)).toThrow('Invalid repository');
    db.companyConnections.save(gitlab, null);
    db.companyConnections.save(sentry, null);
    const added = await handlers['repos.add']!(command);
    expect(added.projects.map(p => [p.item.id, p.availability])).toEqual([['checkout', 'available']]);
    expect(added.targets.map(t => t.id)).toEqual(['checkout', 'billing-api']);
    expect(processScope(db, 'sentry-fix')).toMatchObject({ code: true });
    db.companyConnections.remove('gitlab', 1);
    expect((await handlers['repos.list']!({ generation: 1 })).projects).toEqual([]);
    expect(processScope(db, 'sentry-fix')).toMatchObject({ code: false });
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

it('passes the GitLab token to git as the password of a Basic header', async () => {
  const vault = { resolve: async (ref: unknown) => ref === '${secret:company.gitlab.token}' ? 'glpat-abc' : undefined };
  expect(await gitAuthorization(gitlab, vault)).toBe('Basic ' + Buffer.from('oauth2:glpat-abc').toString('base64'));
  await expect(gitAuthorization(sentry, vault)).rejects.toThrow('Not a GitLab');
});
