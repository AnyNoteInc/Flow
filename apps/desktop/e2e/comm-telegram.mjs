import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { readdir, writeFile } from 'node:fs/promises';
import { exerciseComm } from './support/comm.mjs';
import { until } from './support/workflow.mjs';

export async function telegramReady({page,session}) {
  return until(page, async s => {
    const data = await window.flow.comms.list({ ...s, channel: 'telegram' });
    return data.rows.length === 3 && data.rows.every(r => r.status !== 'analyzing') && data;
  }, session);
}
test('a Telegram recording is isolated across suspend, restart, disconnect and a damaged test store', {timeout: 60000},
  () => exerciseComm(async ({open,home}) => {
    const app = await open();
    await app.configure('telegram',false);
    await app.configure('telegram');
    await app.refresh('telegram');
    const first = await telegramReady(app);
    assert.deepEqual(first.rows.map(row => row.status).sort(),['draft','info','manual']);
    const draft = first.rows.find(row => row.status === 'draft');
    assert.equal((await app.detail(draft.id)).posts[0].revision,2);
    await app.desktop.evaluate(({powerMonitor}) => { powerMonitor.emit('suspend'); powerMonitor.emit('resume'); });
    await app.refresh('telegram');
    assert.deepEqual(await telegramReady(app),first);
    const restarted = await open();
    assert.deepEqual(await telegramReady(restarted),first);
    await restarted.configure('telegram',false);
    await assert.rejects(restarted.detail(draft.id));
    await assert.rejects(restarted.refresh('telegram'));
    await restarted.configure('telegram');
    await restarted.page.getByRole('link',{name:'Сообщения',exact:true}).click();
    const conversation = restarted.page.getByRole('article',{name:'Беседа'});
    await conversation.waitFor();
    const folder = join(home,'state/telegram');
    const files = await readdir(folder);
    assert.equal(files.length,1);
    await writeFile(join(folder,files[0]),'corrupted');
    await restarted.page.getByRole('button',{name:'Обновить Telegram'}).click();
    await conversation.waitFor({ state: 'detached' });
    await assert.rejects(restarted.refresh('telegram'));
    assert.equal((await restarted.list()).counts.telegram,0);
    await restarted.configure('mattermost');
    await restarted.refresh();
    assert.equal((await restarted.list()).counts.mattermost,3);
  }));
