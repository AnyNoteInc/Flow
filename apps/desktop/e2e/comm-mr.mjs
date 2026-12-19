import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { exerciseComm } from './support/comm.mjs';
import { until } from './support/workflow.mjs';

for (const [sender, decision] of [['user','approve'], ['bot','reject'], ['bot','approve']]) {
  test('PAY-241 binds a second inbox decision to the MR and ' + sender + ' · ' + decision, { timeout: 130000 },
    () => exerciseComm(async ({ open, home }) => {
      const { page, session, detail, configure, refresh, list, decide } = await open();
      const issue = page.getByRole('article', { name: 'Повторная оплата' });
      await issue.waitFor({ timeout: 70000 });
      const marker = 'Отдельный текст первого профиля.';
      await issue.getByRole('button', { name: 'Править' }).click();
      await issue.getByRole('textbox', { name: 'Черновик ответа в Mattermost' }).fill(marker);
      await issue.getByRole('button', { name: 'Сохранить черновик' }).click();
      await issue.getByText(marker,{ exact: true }).waitFor();
      await issue.getByRole('button', { name: 'Принять' }).click();
      await page.locator('.run-detail > header [data-run=completed]').waitFor({ timeout: 60000 });
      const [draft] = await page.evaluate(() => window.flow.inbox.drafts());
      assert.equal(draft.result.stage, 'draft');
      assert.equal((await list()).rows.length, 0);
      await page.getByRole('link', { name: 'Входящие', exact: true }).click();
      await page.getByRole('link', { name: 'Сообщения', exact: true }).click();
      const name = sender === 'bot' ? 'Включить бота и подготовить уведомление' : 'Подключить Mattermost и подготовить ответ';
      await page.getByRole('button', { name, exact: true }).click();
      const thread = page.getByRole('article', { name: 'Беседа' });
      const id = await thread.getAttribute('data-message');
      const message = await detail(id);
      assert.equal(message.runId, draft.runId);
      assert.equal(message.target.sender,sender);
      assert.equal(message.target.room,'pay-dev');
      if (sender === 'bot') {
        await assert.rejects(refresh());
        assert.equal(message.target.connection,'mm-notices');
        assert.notEqual(message.draft,draft.result.text);
      } else assert.equal(message.draft, draft.result.text);
      assert.ok(message.draft.endsWith(draft.result.mr.url));
      await assert.rejects(decide(message, 'edit', { text: 'Иная ссылка https://elsewhere.invalid/test' }));
      const other = sender === 'bot' ? 'user' : 'bot';
      await configure('mattermost', true, true, other === 'bot' ? 'notices' : 'personal');
      await assert.rejects(page.evaluate(s => window.flow.comms.compose(s), { ...session, runId: draft.runId, sender: other }));
      const count = async () => (await readdir(join(home,'state/comm-receipts')).catch(e => {
        if (e.code === 'ENOENT') return []; throw e;
      })).length;
      assert.equal(await count(),0);
      const approve = decision === 'approve';
      await thread.getByRole('button', { name: approve ? 'Одобрить и отправить в учебный канал' : 'Отклонить', exact: true }).click();
      await until(page,async ({ generation,id,expected }) => (await window.flow.comms.get({ generation,id })).status === expected,
        { ...session,id,expected: approve ? 'sent' : 'rejected' });
      assert.equal(await count(), +approve);
      if (approve) {
        const own = (await detail(id)).posts.filter(p => p.self);
        assert.deepEqual(own.map(p => [p.actor,p.text]), [[sender === 'bot' ? 'flow-bot' : 'me',message.draft]]);
      }
      assert.equal((await list()).rows.length,1);
      assert.equal((await list()).pending,0);
      assert.deepEqual(await page.evaluate(() => window.flow.inbox.drafts()),[draft]);
      assert.deepEqual((await page.evaluate(id => window.flow.runs.get(id),draft.runId)).delivery,draft.result);
      await page.evaluate(async () => {
        await window.flow.auth.signOut({ pendingOnly: false });
        await window.flow.auth.signIn({ method: 'chatgpt' });
      });
      await assert.rejects(detail(id));
      for (const filter of [{}, { runId: draft.runId }]) {
        const cards = await page.evaluate(f => window.flow.inbox.list(f),filter);
        assert.ok(!JSON.stringify(cards).includes(marker));
      }
      await page.getByText(marker,{ exact: false }).first().waitFor({ state: 'hidden', timeout: 4000 }).catch(async error => {
        const result = await page.evaluate(async () => {
          const chat = await window.flow.chat.state('main');
          return { generation: chat.generation, active: !!chat.route,
            rendered: document.querySelectorAll('.comm-thread').length,
            rows: (await window.flow.comms.list({generation: chat.generation})).rows.length,
            drafts: (await window.flow.inbox.drafts()).length };
        });
        throw new Error('Stale message display ' + JSON.stringify(result), { cause: error });
      });
      await page.locator('.comm-thread').waitFor({ state: 'detached' });
      assert.deepEqual(await page.evaluate(() => window.flow.inbox.drafts()),[]);
      assert.equal((await page.evaluate(id => window.flow.runs.get(id),draft.runId)).delivery.stage,'mr');
    }, { engine: true, sentry: true }));
}
