import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';

test('the engine follows the Electron lifecycle in an isolated replay profile', {
  timeout: 125_000, skip: process.env.FLOW_QA_ENGINE !== '1',
}, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-engine-'));
  let desktop;
  try {
    desktop = await launch(home, { engine: true });
    const page = await desktop.firstWindow();
    await page.getByRole('link', { name: 'Процессы', exact: true }).click();
    await page.locator('.engine-panel [data-state=ready]').waitFor({ timeout: 90_000 });
    const status = await page.evaluate(() => window.flow.engine.status());
    assert.equal(status.state, 'ready');
    assert.equal(status.slots, 1);
    assert.deepEqual(Object.keys(status).sort(), ['slots', 'state', 'version']);
    const path = join(home, 'state/n8n');
    assert.ok((await readdir(path)).some(name => name.startsWith('replay-')));
    await desktop.close();
    desktop = undefined;
    assert.deepEqual(await readdir(path), []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});
