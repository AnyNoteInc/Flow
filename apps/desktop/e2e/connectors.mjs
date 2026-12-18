import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { launch } from './support/launch.mjs';

test('one connector worker handles independent source pages, including after a restart', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-feeds-'));
  let desktop;
  try {
    for (const action of ['done', 'reopen']) {
      desktop = await launch(home);
      const page = await desktop.firstWindow();
      await page.locator('h1').waitFor();
      const delivered = await page.evaluate(value => Promise.all([
        window.flow.connectors.sample({ source: 'jira', action: value }),
        window.flow.connectors.sample({ source: 'gitlab', action: 'reply' }),
        window.flow.connectors.sample({ source: 'gitlab', action: 'failed' }),
      ]), action);
      assert.equal(new Set(delivered.flat()).size, 3);
      await assert.rejects(page.evaluate(() => window.flow.connectors.sample({ source: 'gitlab', action: 'done' })));
      await assert.rejects(page.evaluate(() => window.flow.connectors.sample({ source: 'jira', action: 'done', id: 'other' })));
      assert.deepEqual(await page.evaluate(() => window.flow.runs.list()), []);
      await desktop.close();
      desktop = undefined;
    }
    const db = new Database(join(home, 'state/runtime.db'), { readonly: true });
    try {
      const events = db.prepare('SELECT payload FROM events WHERE origin_id IS NULL ORDER BY rowid').pluck().all().map(value => JSON.parse(value));
      assert.equal(events.filter(item => item.change?.baseline).length, 5);
      assert.deepEqual(events.filter(item => item.eventType === 'issue.status').map(item => item.state), ['Open', 'Done', 'Open']);
      assert.equal(events.filter(item => item.eventType === 'mr.comment' && !item.change.baseline).length, 2);
      const cursors = db.prepare('SELECT cursor FROM connector_cursors ORDER BY source').pluck().all();
      assert.deepEqual(cursors, ['sample:245', 'sample:243']);
    } finally { db.close(); }
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
