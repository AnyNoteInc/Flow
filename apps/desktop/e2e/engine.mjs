import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';

test('the engine follows the Electron lifecycle in the test profile, which outlasts the app with its secrets sealed', {
  timeout: 125_000,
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
    await page.evaluate(() => {
      window.receivedSteps = [];
      window.runLogs = [];
      window.statusById = {};
      window.flow.on('runs.changed', run => { window.statusById[run.id] = run.status; });
      window.flow.on('run.step', step => window.receivedSteps.push(step));
      window.flow.on('run.log', line => window.runLogs.push(line));
    });
    const ids = await page.evaluate(async () => {
      const one = await window.flow.runs.start({ workflowId: 'engine-check' });
      const two = await window.flow.runs.start({ workflowId: 'engine-check' });
      return [one.runId, two.runId];
    });
    await page.waitForFunction(keys => keys.every(id =>
      ['failed', 'interrupted', 'completed'].includes(window.statusById[id])), ids, { timeout: 30_000 });
    const result = await page.evaluate(async keys => Promise.all(keys.map(id => window.flow.runs.get(id))), ids);
    assert.deepEqual(result.map(r => r.status), ['completed', 'completed']);
    assert.ok(result[1].startedAt >= result[0].finishedAt);
    assert.ok(result.every(r => r.steps.some(s => s.kind === 'dispatch' && s.status === 'completed')));
    await page.waitForFunction(keys => keys.every(id =>
      window.receivedSteps.some(s => s.runId === id && s.status === 'completed') &&
      window.runLogs.some(l => l.run === id && l.event === 'run.completed')), ids);
    await page.getByRole('button', { name: 'Запустить проверку' }).click();
    await page.waitForFunction(() => location.hash === '#/processes/runs');
    await page.locator('.run-list button').nth(2).waitFor();
    await page.locator('.run-detail header [data-run=completed]').waitFor();
    assert.equal((await page.evaluate(() => window.flow.runs.list())).length, 3);
    await page.setViewportSize({ width: 860, height: 600 });
    assert.equal(await page.locator('main').evaluate(main => main.scrollWidth <= main.clientWidth), true);
    // S7-09: the test build keeps its n8n profile in FLOW_HOME, as the real one does, and n8n's secrets as safeStorage
    // ciphers in the test vault: none of them in plain text.
    const path = join(home, 'state/n8n');
    assert.ok((await readdir(path)).includes('.n8n'));
    assert.ok(!(await readdir(path)).some(name => name.startsWith('replay-')));
    const sealed = join(home, 'state/test-vault.json');
    assert.equal((await stat(sealed)).mode & 0o777, 0o600);
    const ciphers = JSON.parse(await readFile(sealed, 'utf8'));
    assert.ok(Object.keys(ciphers).some(name => name.startsWith('n8n.')));
    const stopped = once(desktop.process(), 'exit');
    await desktop.evaluate(({ app }) => {
      setImmediate(() => { app.quit(); app.quit(); });
    });
    const [code] = await stopped;
    desktop = undefined;
    assert.equal(code, 0);
    assert.ok((await readdir(path)).includes('.n8n'));
    const sessions = join(home, 'logs/sessions');
    const [file] = await readdir(sessions);
    const lines = (await readFile(join(sessions, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.filter(line => line.event === 'core.stop').length, 1);
    assert.equal(lines.at(-1).event, 'core.stop');
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});
