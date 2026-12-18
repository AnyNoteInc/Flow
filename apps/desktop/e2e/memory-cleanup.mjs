import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

async function wake(desktop, now) {
  await desktop.evaluate(async ({ powerMonitor }, time) => {
    await new Promise(resolve => setImmediate(resolve));
    powerMonitor.emit('suspend');
    const clock = Date.now;
    try {
      Date.now = () => { Date.now = clock; return time; };
      powerMonitor.emit('resume');
    } finally { Date.now = clock; }
  }, now);
}

const file = '---\nscope: workflow\nworkflow: weekly\n---\n\n' +
  '- В отчёте указать срок. <!-- id:m-first src:file/a by:user ok:file 2026-11-01 pin:1 -->\n' +
  '- В отчёте указать срок. <!-- id:m-second src:file/b by:user ok:file 2026-11-02 -->\n';
test('weekly maintenance survives sleep and restart and only a reviewed duplicate disappears', { timeout: 70_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-weekly-'));
  const path = join(home, 'memory/workflows/weekly.md');
  let desktop;
  try {
    const open = async () => {
      desktop = await launch(home);
      const page = await desktop.firstWindow();
      page.setDefaultTimeout(16_000);
      const generation = await until(page, async () => (await window.flow.chat.state('main')).generation);
      await page.evaluate(generation => window.flow.memory.settings({ generation }), generation);
      return { page, generation };
    };
    let { page, generation } = await open();
    await writeFile(path, file);
    const time = Date.now() + 8 * 86_400_000;
    await wake(desktop, time);
    await wake(desktop, time);
    const first = await until(page, async generation => (await window.flow.inbox.memory({ generation }))[0], generation);
    assert.equal(first.target.id, 'm-second');
    assert.equal(first.target.keep.id, 'm-first');
    assert.equal(await readFile(path, 'utf8'), file);
    await desktop.close();
    ({ page, generation } = await open());
    await wake(desktop, time);
    const cards = () => page.evaluate(generation => window.flow.inbox.memory({ generation }), generation);
    assert.deepEqual((await cards()).map(item => item.id), [first.id]);
    await page.evaluate(() => { location.hash = '#/inbox'; });
    const article = page.getByRole('article', { name: 'Предложение памяти' });
    await article.getByText('Оставить одну запись?').waitFor();
    await article.getByRole('button', { name: 'Забыть', exact: true }).click();
    await article.waitFor({ state: 'detached' });
    const remaining = await readFile(path, 'utf8');
    assert.match(remaining, /id:m-first.*pin:1/);
    assert.doesNotMatch(remaining, /id:m-second/);
    await wake(desktop, time);
    assert.deepEqual(await cards(), []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});
