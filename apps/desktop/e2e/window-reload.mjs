import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';

test('a page loaded again while the window opens does not end the application', { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-reload-'));
  let desktop;
  try {
    desktop = await launch(home);
    const page = await desktop.firstWindow();
    // The window is there before its page is: this gives the first load up.
    await page.reload();
    // A broken interface ends the application a second later.
    await page.waitForTimeout(2000);
    await page.getByRole('heading', { name: 'Входящие', level: 1 }).waitFor({ timeout: 10_000 });
    assert.equal(await page.evaluate(async () => (await window.flow.chat.state('main')).messages.length), 0);
  } finally { await desktop?.close().catch(() => {}); await rm(home, { recursive: true, force: true }); }
});
