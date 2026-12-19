import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile,writeFile,readdir } from 'node:fs/promises';
import test from 'node:test';
import { exerciseComm } from './support/comm.mjs';
import { until } from './support/workflow.mjs';

const channels = ['mattermost','mail','telegram'];
const button = (page,name) => page.getByRole('button',{name,exact:true});
const link = (page,name) => page.getByRole('link',{name,exact:true});
const messages = page => link(page,'Сообщения').click();
const submit = page => button(page,'Одобрить и отправить в учебный канал');
async function counts(page,total,decisions) {
  await page.locator('nav.rail a[href="#/inbox"] .flow-badge').filter({ hasText:new RegExp('^'+total+'$') }).waitFor({timeout:4000}).catch(async error => {
    console.error(await page.evaluate(async () => ({ decisions:(await window.flow.inbox.list()).map(r=>r.status),
      runs:(await window.flow.runs.list()).map(r=>r.status), badges:[...document.querySelectorAll('.flow-badge')].map(b=>b.textContent) })));
    throw error;
  });
  const badges = page.locator('.inbox-queue > nav .flow-badge');
  assert.deepEqual(await badges.allTextContents(),[String(total),String(decisions)]);
}
async function fits(page, theme,width,height) {
  await page.setViewportSize({width,height});
  await page.evaluate(theme => window.flow.settings.set('general',{theme}),theme);
  await page.locator('html[data-theme='+theme+']').waitFor();
  assert.deepEqual(await page.evaluate(async () => {
    await document.fonts.ready;
    const edge = document.querySelector('main').getBoundingClientRect();
    return [...document.querySelectorAll('main,.comm-layout,.comm-thread,.comm-sources,.comm-layout button,.comm-layout textarea')]
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.width && (r.left < edge.left - 1 || r.right > edge.right + 1 || el.scrollWidth > el.clientWidth + 1);
      }).map(el => el.tagName + ':' + el.className);
  }),[]);
}

test('nine conversations add six decisions, two receipts and one refusal leave three across restart',
  {timeout:160000}, () => exerciseComm(async ({open,home}) => {
    const app = await open();
    const { page,session } = app;
    const errors = [];
    page.on('pageerror',error => errors.push(error.name));
    await page.getByRole('article',{name:'Повторная оплата'}).waitFor({timeout:80000});
    const initial = Number(await page.locator('nav.rail a[href="#/inbox"] .flow-badge').textContent());
    assert.equal(initial,1);
    await messages(page);
    await page.getByText('Здесь пока нет бесед.').waitFor();
    for (const channel of channels) { await app.configure(channel); await app.refresh(channel); }
    const all = await until(page,async s => {
      const data = await window.flow.comms.list(s);
      return data.pending === 6 && data.rows.length === 9 && data.rows.every(r => r.status !== 'analyzing') && data;
    },session);
    const draft = channel => all.rows.find(item => item.channel === channel && item.status === 'draft');
    await counts(page,initial+6,6);
    await fits(page,'light',1440,960);
    await page.getByText('Черновик готов · 3').waitFor();
    await page.getByText('Нужен ваш ответ · 3').waitFor();
    assert.equal(await page.locator('.comm-digest').evaluate(el=>el.open),false);
    const list = page.getByRole('navigation',{name:'Беседы'});
    const row = item => list.locator('[data-thread="'+item.id+'"]');
    await row(draft('mattermost')).focus();
    await page.keyboard.press('Enter');
    const text = 'Проверили PAY-241. Исправление готово к проверке.';
    const editor = page.getByRole('textbox',{name:'Текст ответа'});
    await page.locator('[data-message="'+draft('mattermost').id+'"] textarea').waitFor();
    await editor.fill(text);
    await page.locator('.comm-digest summary').click();
    await button(page,'Показать ещё · 2').click();
    assert.equal(await list.locator('a').count(),9);
    for (const channel of ['Почта','Telegram','Mattermost']) {
      await button(page,channel+' · 3').click();
      assert.equal(await list.locator('a').count(),3);
      assert.equal(await editor.inputValue(),text);
    }
    await app.configure('telegram',true,false);
    await app.configure('telegram');
    await button(page,'Все · 9').click();
    assert.equal(await editor.inputValue(),text);
    await button(page,'Сохранить правку').click();
    await submit(page).click();
    await page.getByRole('region',{name:'Квитанция'}).waitFor();
    assert.equal((await app.detail(draft('mattermost').id)).posts.at(-1).text,text);
    await row(draft('mail')).click();
    await page.locator('[data-message="'+draft('mail').id+'"] textarea').waitFor();
    await submit(page).click();
    await page.getByRole('region',{name:'Квитанция'}).waitFor();
    await row(draft('telegram')).click();
    await page.locator('[data-message="'+draft('telegram').id+'"] textarea').waitFor();
    await fits(page,'dark',860,600);
    await button(page,'К списку бесед').press('Enter');
    await until(page,id=>document.activeElement?.dataset.thread===id,draft('telegram').id,3000);
    await page.keyboard.press('Enter');
    await button(page,'Отклонить').click();
    await page.getByText('Решение сохранено. Сообщение не отправлено.').waitFor();
    await counts(page,initial+3,3);
    await link(page,'Обзор').click();
    await link(page,'Ждут решения · '+(initial+3)).waitFor();
    assert.deepEqual(errors,[]);
    const reopened = await open();
    for (const channel of channels) await reopened.refresh(channel);
    const final = await reopened.list();
    assert.equal(final.pending,3);
    assert.deepEqual(final.rows.map(row=>row.status).sort(),['info','info','info','manual','manual','manual','rejected','sent','sent']);
    // The original Sentry run is interrupted at shutdown. Its expired review
    // must disappear from the count, leaving exactly the three manual questions.
    const remaining = await reopened.page.evaluate(async () => (await window.flow.inbox.list()).map(item=>item.status));
    assert.deepEqual(remaining,['expired']);
    await counts(reopened.page,3,3);
    await link(reopened.page,'История').click();
    await reopened.page.locator('.comm-link').nth(2).waitFor();
    assert.equal(await reopened.page.locator('.comm-link').count(),3);
    for (const path of ['comm-receipts','comm-mail-outbox']) assert.equal((await readdir(join(home,'state',path))).length,1);
  }, {engine:true,sentry:true}));

test('a changed mail fixture can be retried without interrupting a second channel', {timeout:60000}, () =>
  exerciseComm(async ({open,home}) => {
    const app = await open();
    const {page} = app;
    await messages(page);
    for (const channel of ['mail','mattermost']) { await app.configure(channel); await app.refresh(channel); }
    const file = join(home,'state/comm-mail-inbox/1.eml');
    const original = await readFile(file);
    await writeFile(file,'Changed');
    await button(page,'Обновить почту').click();
    const alert = page.locator('.comm-connection [role=alert]');
    await alert.waitFor();
    await button(page,'Обновить Mattermost').click();
    assert.equal((await app.list()).counts.mattermost,3);
    await writeFile(file,original);
    await button(page,'Обновить почту').click();
    await alert.waitFor({state:'hidden'});
    await button(page,'Обновить почту').waitFor();
    assert.equal((await app.list()).counts.mail,3);
  }));
