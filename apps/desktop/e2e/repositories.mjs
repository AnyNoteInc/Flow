import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testProfiles } from './support/stage-three.mjs';
import { until } from './support/workflow.mjs';

testProfiles('repository settings are closed by default, versioned and bound to local targets', { timeout: 70_000 }, async launch => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-repos-'));
  let app, page;
  const open = async () => {
    app = await launch(home);
    page = await app.firstWindow();
    page.setDefaultTimeout(9_000);
    return until(page, async () => {
      const { generation, route } = await window.flow.chat.state('main');
      return route && { generation };
    });
  };
  try {
    const session = await open();
    const list = () => page.evaluate(input => window.flow.repos.list(input), session);
    const original = await readdir(join(home, 'workspace/repos'));
    const { epoch, targets } = await list();
    // S8-05: these records have no screen. The core still keeps them for the recorded processes and the team stand.
    const save = async (method, item, expected) => {
      const command = { ...session, epoch: (await list()).epoch, expected, item };
      const { projects } = await page.evaluate(([method, command]) => window.flow.repos[method](command), [method, command]);
      return projects.find(project => project.item.id === item.id);
    };
    const ids = ['catalog-api', 'shipping-api'];
    assert.deepEqual(targets.map(target => target.id), ids);
    for (const { id, remote, links } of targets) {
      const draft = { id, remote, links, defaultBranch: 'main', source: 'clone', enabled: true, agents: ['developer', 'reviewer'],
        workflows: ['sentry-fix'], test: 'pnpm test --check', setup: 'pnpm install --frozen-lockfile' };
      const added = await save('add', draft, null);
      assert.deepEqual([added.item.perimeter, added.availability], [true, 'internal']);
      const { revision, ...item } = added.item;
      const changed = await save('update', { ...item, defaultBranch: 'develop', ...(id === ids[0] && { source: 'local' }) }, revision);
      assert.equal(changed.item.defaultBranch, 'develop');
      const { revision: next, ...latest } = changed.item;
      assert.equal((await save('update', { ...latest, enabled: false }, next)).availability, 'disabled');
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
