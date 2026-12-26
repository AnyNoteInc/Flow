import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summaryGraph } from '@flow/shared';
import { answerDialogs, programFile } from './support/mcp-server.mjs';
import { testProfiles } from './support/stage-three.mjs';
import { until } from './support/workflow.mjs';

testProfiles('a team package can be previewed, declined, updated and rolled back without granting its server or publishing its workflow',
  { timeout: 80_000 }, async launch => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-package-'));
    const base = join(home, 'packages/payments');
    const file = join(base, 'agents/reviewer.md');
    const role = text => '---\nname: reviewer\nmodel: default\n---\n' + text;
    const graph = summaryGraph('team-summary', 'billing-api', 'billing');
    let app, page, auth;
    const open = async () => {
      app = await launch(home);
      page = await app.firstWindow();
      page.setDefaultTimeout(12_000);
      auth = await until(page, async () => {
        const state = await window.flow.chat.state('main');
        return state.route && { generation: state.generation };
      });
    };
    // S8-05: the packages have no screen; the team stand reads and decides them through these channels.
    const list = () => page.evaluate(input => window.flow.packages.list(input), auth);
    const team = async () => (await list()).teams.find(row => row.name === 'payments');
    const decide = async decision => {
      const { name, revision, digest } = await team();
      await page.evaluate(raw => window.flow.packages.decide(raw), { ...auth, name, revision, digest, decision });
      return team();
    };
    const peers = () => page.evaluate(input => window.flow.mcp.list(input), auth);
    const read = () => page.evaluate(id => window.flow.workflows.get(id), graph.id);
    try {
      await open();
      for (const name of ['mcp', 'agents', 'workflows']) await mkdir(join(base, name), { recursive: true });
      await writeFile(file, role('Проверяй оплаты.'));
      await writeFile(join(base, 'workflows/team-summary.json'), JSON.stringify(graph));
      await writeFile(join(base, 'mcp/docs.toml'), programFile('docs') + 'enabled_tools=["search"]\n[mcp_servers.docs.flow]\nagents=["chat"]\n');
      const original = await team();
      assert.equal(original.state, 'pending');
      assert.ok(original.differences.some(row => row.path === 'mcp/docs.toml' && row.change === 'added'));
      assert.deepEqual((await peers()).items, []);
      assert.equal((await decide('approve')).state, 'approved');
      assert.equal((await read()).applied, null);
      assert.equal((await read()).draft.revision, 1);
      assert.equal((await list()).selected.find(row => row.name === graph.id).origin.kind, 'user');
      const server = (await peers()).items[0];
      assert.equal(server.status, 'new');
      assert.deepEqual(server.origin, { kind: 'team', key: 'payments' });
      const { path, revision, digest } = server;
      await answerDialogs(app, 1);
      assert.equal((await page.evaluate(raw => window.flow.mcp.connect(raw), { ...auth, path, revision, digest })).ok, true);
      await writeFile(join(home, 'mcp/unrelated.toml'), '[invalid');
      assert.equal((await peers()).items[0].status, 'on');
      await rm(join(home, 'mcp/unrelated.toml'));
      const admin = { ...auth, name: 'payments', digest: original.digest, revision: original.revision, decision: 'approve' };
      await assert.rejects(page.evaluate(raw => window.flow.packages.decide(raw), admin));
      await writeFile(file, role('Сначала проверь повторное списание.'));
      const changed = await team();
      assert.equal(changed.state, 'pending');
      assert.deepEqual(changed.differences, [{ path: 'agents/reviewer.md', change: 'changed' }]);
      assert.equal(changed.active, original.digest);
      assert.equal((await decide('reject')).state, 'rejected');
      assert.equal((await peers()).items[0].status, 'on');
      assert.equal((await decide('approve')).previous, original.digest);
      // Its command may start other files of the package now, so the person agrees again.
      assert.equal((await peers()).items[0].status, 'changed');
      await writeFile(file, '---\nname: bad\n---\n');
      const invalid = await list();
      assert.equal(invalid.teams[0].damaged, true);
      assert.equal(invalid.teams[0].active, changed.digest);
      assert.equal(invalid.teams[0].previous, original.digest);
      assert.equal(invalid.errors[0].retained, true);
      await writeFile(file, role('Сначала проверь повторное списание.'));
      const mended = await team();
      assert.deepEqual([mended.damaged, mended.state], [false, 'approved']);
      assert.equal((await decide('rollback')).state, 'rejected');
      await app.close();
      await open();
      assert.equal((await list()).teams[0].active, original.digest);
      await rename(base, join(home, 'state/saved-package'));
      await symlink(join(home, 'state/saved-package'), base);
      assert.deepEqual((await peers()).items, []);
      await rm(base);
      assert.deepEqual((await list()).teams, []);
      assert.equal((await read()).applied, null);
      assert.equal((await read()).draft.revision, 1);
      assert.deepEqual(JSON.parse(await readFile(join(home, 'workflows/team-summary.draft.json'), 'utf8')), graph);
    } finally { try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); } }
  });
