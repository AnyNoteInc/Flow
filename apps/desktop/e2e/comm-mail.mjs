import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { exerciseComm } from './support/comm.mjs';
import { until } from './support/workflow.mjs';

test('mail backfill preserves three separate chains and quarantines attachment content', { timeout: 60000 },
  () => exerciseComm(async ({ open }) => {
    const { page, session, configure, refresh, detail, list } = await open();
    await configure('mail');
    await refresh('mail');
    const state = await until(page, async s => {
      const current = await window.flow.comms.list(s);
      return current.rows.length === 3 && !current.rows.some(r => r.status === 'analyzing') && current;
    }, session);
    assert.deepEqual(state.rows.map(row => row.status).sort(), ['draft','info','manual']);
    assert.deepEqual(state.counts, { mattermost: 0, telegram: 0, mail: 3 });
    const row = state.rows.find(row => row.status === 'draft');
    const thread = await detail(row.id);
    assert.deepEqual(thread.posts.map(p => p.externalId), ['thread-1@example.invalid', 'thread-2@example.invalid']);
    assert.equal(thread.target.recipient,'support@example.invalid');
    assert.equal(thread.target.from,'vera@example.invalid');
    const manual = await detail(state.rows.find(r => r.status === 'manual').id);
    assert.equal(manual.analysis,undefined);
    assert.ok(!JSON.stringify(manual).includes('Учебное вложение'));
    await refresh('mail');
    assert.deepEqual(await list(),state);
  }));

test('mail shows Reply-To, writes a single EML and leaves previous mail and memory untouched', { timeout: 60000 },
  () => exerciseComm(async ({ open, home }) => {
    const { page, detail, decide, configure, refresh, session } = await open();
    await page.getByRole('link', { name: 'Сообщения', exact: true }).click();
    await page.getByRole('button', { name: 'Подключить почту', exact: true }).click();
    const thread = page.getByRole('article', { name: 'Беседа' });
    const send = thread.getByRole('button', { name: 'Одобрить и отправить в учебный канал' });
    await send.waitFor();
    await thread.getByText('Адрес ответа отличается от автора письма').waitFor();
    const item = await detail(await thread.getAttribute('data-message'));
    assert.equal(item.target.recipient,'support@example.invalid');
    await assert.rejects(decide(item,'edit',{ text: 'Письмо\nBcc: another@example.invalid' }));
    const incoming = join(home,'state/comm-mail-inbox');
    const mail = join(home,'state/comm-mail-outbox');
    async function snapshot(folder, extension) {
      const files = await readdir(folder,{recursive:true});
      return Promise.all(files.filter(file => file.endsWith(extension)).sort().map(async file => [file,await readFile(join(folder,file),'utf8')]));
    }
    const before = await snapshot(incoming,'.eml');
    const memory = await snapshot(join(home,'memory'),'.md');
    assert.equal(before.length,4);
    // A later analysis in another channel must not steal the active editor or its receipt.
    await thread.getByRole('textbox', { name: 'Текст ответа' }).focus();
    await configure('mattermost');
    await refresh('mattermost');
    await until(page, async s => (await window.flow.comms.list(s)).rows.some(row => row.status === 'draft' && row.channel === 'mattermost'),session);
    assert.equal(await thread.getAttribute('data-message'),item.id);
    await send.click();
    await thread.getByRole('region', { name: 'Квитанция' }).waitFor({timeout: 4000}).catch(async error => {
      const selected = await thread.getAttribute('data-message');
      const {status} = await detail(item.id);
      throw new Error(JSON.stringify({status, switched: selected !== item.id}), {cause:error});
    });
    const after = await detail(item.id);
    assert.equal(after.receipt.digest,item.digest);
    assert.deepEqual(await readdir(mail),[after.operation + '.eml']);
    const raw = await readFile(join(mail,after.operation+'.eml'),'utf8');
    assert.ok(raw.includes('To: support@example.invalid\r\n'));
    assert.ok(raw.endsWith('\r\n\r\n'+item.draft.replaceAll('\n','\r\n')+'\r\n'));
    assert.deepEqual(await snapshot(incoming,'.eml'),before);
    assert.deepEqual(await snapshot(join(home,'memory'),'.md'),memory);
  }));
