import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { continueBranch, editInCopy, fitsNarrow, openRepository, personRepository, readRepository, runInCopy, showsReturned, snapshot } from './support/person-repository.mjs';
import { until } from './support/workflow.mjs';

const shots = process.env.FLOW_E2E_SHOTS;

// S8-12: a repository is a workplace: what it is, its code on disk and in any branch or commit, its branches and history,
// and a terminal in Flow's copy of a branch. The person's folder and its Git stay as they were.
test('a repository opens as a workplace the person reads and works in', { timeout: 180_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-workplace-'));
  const base = await mkdtemp(join(await realpath(tmpdir()), 'flow-code-'));
  const { code, shop } = await personRepository(base);
  const before = await snapshot(shop);
  let app;
  try {
    app = await launch(home);
    const page = await app.firstWindow();
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('console', message => { if (/Content Security Policy/i.test(message.text())) errors.push(message.text()); });
    await until(page, async () => !!(await window.flow.chat.state('main')).route);
    const shot = async name => { if (shots) await page.screenshot({ path: join(shots, name + '.png'), scale: 'css' }); };
    await openRepository(app, page, code, 'shop');
    await readRepository(page, shot);
    await editInCopy(page, 'fix/half');
    const { generation } = await page.evaluate(() => window.flow.chat.state('main'));
    const [folder] = (await page.evaluate(generation => window.flow.repos.folders({ generation }), generation)).folders;
    const [branch] = (await page.evaluate(ref => window.flow.repos.branches(ref), { generation, folder: folder.id, node: folder.nodes.find(node => node.name === 'shop').id })).branches;
    const copy = join(home, 'workspace', 'worktrees', branch.id);
    assert.equal(await readFile(join(copy, 'total.ts'), 'utf8'), 'export const total = 1;\nexport const half = total / 2;\n');
    await runInCopy(page, copy, shot);
    await continueBranch(page);
    await fitsNarrow(page, 'shop', shot);
    assert.deepEqual(await snapshot(shop), before);
    await showsReturned(page, () => writeFile(join(shop, 'total.ts'), 'export const total = 3;\n'));
    assert.deepEqual(errors, []);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
    await rm(base, { recursive: true, force: true });
  }
});
