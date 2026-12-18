import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

test('a scoped reply is checked in one isolated Codex thread and can only produce its saved action', { timeout: 75_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-observers-'));
  let app;
  try {
    app = await launch(home);
    const page = await app.firstWindow();
    await page.locator('h1').waitFor();
    const auth = await page.evaluate(() => window.flow.auth.status());
    assert.equal(auth.available, true);
    const session = await page.evaluate(async () => ({ generation: (await window.flow.chat.state('main')).generation }));
    const list = () => page.evaluate(input => window.flow.watches.list(input), session);
    const hits = () => page.evaluate(input => window.flow.watches.hits(input), session);
    const sample = action => page.evaluate(action => window.flow.connectors.sample({ source: 'gitlab', action }), action);
    const create = input => page.evaluate(args => window.flow.watches.create(args), { ...session, input });
    const input = {
      source: 'gitlab', target: 'mr-17', project: 'billing', repeat: false, onExpiry: 'notify',
      action: { kind: 'suggest' }, condition: { event: 'mr.comment', meaning: 'Ответили про кэш' },
    };
    await sample('reply');
    const item = await create(input);
    assert.equal(item.status, 'waiting');
    assert.equal(item.error, null);
    assert.equal((await create({ ...input, target: 'mr-55' })).error, 'denied');
    await assert.rejects(create({ ...input, creator: 'user' }));
    await assert.rejects(create({ ...input, condition: { event: 'mr.comment', meaning: 'token=synthetic' } }));
    await sample('ownComment');
    await sample('failed');
    assert.deepEqual(await hits(), []);
    await sample('reply');
    const notice = await until(page, async arg => (await window.flow.watches.hits(arg))[0], session);
    assert.equal(notice.watchId, item.id);
    assert.equal(notice.action.kind, 'suggest');
    assert.match(notice.summary, /кэш сброшен/);
    await sample('reply');
    assert.equal((await hits()).length, 1);
    assert.equal((await list()).find(value => value.id === item.id).status, 'triggered');
    assert.deepEqual(await page.evaluate(() => window.flow.runs.list()), []);
    await page.evaluate(async () => {
      await window.flow.auth.signOut({ pendingOnly: false });
      await window.flow.auth.signIn({ method: 'chatgpt' });
    });
    await assert.rejects(list());
    await assert.rejects(hits());
    assert.deepEqual(await page.evaluate(async () => {
      const { generation } = await window.flow.chat.state('main');
      return window.flow.watches.list({ generation });
    }), []);
  } finally {
    await app?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
  }
});
