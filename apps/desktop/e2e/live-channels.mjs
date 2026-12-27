import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { companyPackage } from './support/company-package.mjs';
import { launchCompany } from './support/launch.mjs';

// S8-13: what only the training profile answers. None of its screens is shown in the released application: the second half
// of the test opens every screen and finds no question without an answer. A new name here needs a reason.
const training = new Set([
  // The team stand (stage 5) and its packages; the released build is always on its own.
  'team.enroll', 'team.mode', 'team.forget', 'team.relayEvents', 'team.decide', 'packages.list', 'packages.decide', 'packages.draft',
  // The editor of agent profiles.
  'profiles.list', 'profiles.get', 'profiles.save', 'profiles.review',
  // Buttons that only recorded conversations and results carry.
  'comms.sampleReply', 'comms.verifyCode', 'comms.compose',
  // The recorded mailbox.
  'mail.status', 'mail.start', 'inbox.decideMail',
]);

test('the released wiring answers every question its screens ask', { timeout: 200_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-livewires-'));
  const source = await readFile('src/channels.ts', 'utf8');
  const channels = [...source.slice(0, source.indexOf('eventChannels')).matchAll(/^  '([a-zA-Z.]+)',$/gm)].map(match => match[1]);
  const routes = await readFile('../ui/src/routes.ts', 'utf8');
  const pages = [...routes.matchAll(/\{ id: '([a-z/]+)'/g)].map(match => match[1]);
  let desktop;
  /** Requests the core turned down since the start, from its own log. */
  const rejected = async () => {
    const folder = join(home, 'logs/sessions'), found = [];
    for (const name of await readdir(folder)) for (const line of (await readFile(join(folder, name), 'utf8')).split('\n')) {
      if (!line.includes('"ipc.rejected"')) continue;
      const { data } = JSON.parse(line);
      found.push(data.channel + ' ' + data.code);
    }
    return found;
  };
  try {
    desktop = await launchCompany(home, await companyPackage());
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(20_000);
    await page.getByRole('link', { name: 'Входящие' }).first().waitFor();
    assert.ok(pages.length > 12 && channels.length > 150);
    const go = async address => {
      await page.evaluate(hash => { location.hash = hash; }, address);
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(400);
    };
    for (const id of pages) await go('#/' + id);
    for (const address of ['#/processes?workflow=sentry-fix', '#/processes?workflow=mail-digest&template=1', '#/memory?tab=processes']) await go(address);
    await go('#/settings');
    const groups = page.getByRole('navigation', { name: 'Группы настроек' }).getByRole('button');
    for (let index = 0; index < await groups.count(); index++) {
      await groups.nth(index).click();
      await page.waitForTimeout(400);
    }
    assert.deepEqual(await rejected(), []);

    // Then every channel by itself. No request takes these arguments, so a handler that exists never runs.
    const answers = await page.evaluate(async names => {
      const out = {};
      for (const name of names) {
        const call = name.split('.').reduce((group, key) => group[key], window.flow);
        out[name] = await call(...Array(9).fill('?')).then(() => 'ran', error => error.message.split(' ')[0]);
      }
      return out;
    }, channels);
    const missing = channels.filter(name => answers[name] === 'NOT_IMPLEMENTED');
    assert.deepEqual(missing.filter(name => !training.has(name)), []);
    assert.deepEqual([...training].filter(name => channels.includes(name) && !missing.includes(name)), []);
    assert.deepEqual(channels.filter(name => !['NOT_IMPLEMENTED', 'INVALID_REQUEST'].includes(answers[name])), []);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
