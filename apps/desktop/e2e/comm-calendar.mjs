import assert from 'node:assert/strict';
import test from 'node:test';
import { exerciseComm } from './support/comm.mjs';
import { until } from './support/workflow.mjs';

const openMessage = (page,id) => page.evaluate(id=>{ location.hash = '#/inbox/messages?item=' + id; },id);
const button = (page,name) => page.getByRole('button',{name,exact:true});

test('manual review wins in its scope and daily summary permissions survive a restart',()=>exerciseComm(async({open})=>{
  const { page,configure,refresh,session } = await open();
  await page.evaluate(()=>{location.hash='#/inbox/messages'});
  const form = page.locator('.comm-rules');
  await form.locator('summary').click();
  await form.getByLabel('Разбирать клиентов вручную').selectOption('telegram');
  await form.getByLabel('Сводка Telegram в 18:00').check();
  await form.getByLabel('Часовой пояс').fill('Europe/Berlin');
  const initial = await page.evaluate(s=>window.flow.comms.rules(s),session);
  await button(page,'Сохранить правила').click();
  await form.getByText(/Каждый день в 18:00/).waitFor();
  await assert.rejects(page.evaluate(s=>window.flow.comms.setRules(s),{...session,rules:initial.rules}));
  for (const channel of ['telegram','mattermost']) {await configure(channel);await refresh(channel)}
  const rows = await until(page,async s=>{
    const { rows }=await window.flow.comms.list(s);
    return rows.length===6 && rows.every(r=>r.status!=='analyzing') && rows;
  },session);
  assert.equal(rows.find(r=>r.author==='Олег').status,'draft');
  assert.equal(rows.find(r=>r.excerpt.includes('релиз')).status,'manual');
  assert.equal(rows.some(r=>r.status==='sent'),false);
  const again = await open();
  const saved = await again.page.evaluate(s=>window.flow.comms.rules(s),again.session);
  assert.equal(saved.rules.review,'telegram');
  assert.equal(saved.rules.timeZone,'Europe/Berlin');
  assert.equal(new Intl.DateTimeFormat('ru',{hour:'2-digit',minute:'2-digit',timeZone:saved.rules.timeZone}).format(saved.next),'18:00');
}));

test('answer later and explicit reminder never authorize a second delivery',()=>exerciseComm(async({open})=>{
  const {page,configure,refresh,detail,decide,session}=await open();
  await configure(); await refresh();
  const draft = await until(page,async s=>(await window.flow.comms.list(s)).rows.find(r=>r.status==='draft'),session);
  await openMessage(page,draft.id);
  const controls = page.locator('.comm-later');
  await controls.locator('summary').click();
  await button(page,'Напомнить').click();
  await button(page,'Ответить сейчас').waitFor();
  assert.equal((await detail(draft.id)).status,'later');
  await assert.rejects(decide(draft,'approve'));
  await button(page,'Ответить сейчас').click();
  const text = page.getByLabel('Текст ответа');
  await text.fill('Уточню срок завтра и напишу.');
  await button(page,'Сохранить правку').click();
  await button(page,'Одобрить и отправить в учебный канал').click();
  await controls.getByText(/Поставить напоминание/).click();
  const sent = await detail(draft.id);
  assert.equal(sent.until,undefined);
  await button(page,'Напомнить').click();
  await button(page,'Отменить напоминание').click();
  await controls.getByText(/Поставить напоминание/).waitFor();
  const after = await detail(draft.id);
  assert.deepEqual(after.receipt,sent.receipt);
  assert.equal(after.posts.filter(p=>p.self).length,1);
  assert.equal(after.until,undefined);
  const reminder = {until:Date.now()+1250};
  await decide(after,'later',reminder);
  const returned = await until(page,async s=>{
    const item = await window.flow.comms.get(s);
    return item.status==='manual' && item;
  },{...session,id:after.id},5000);
  assert.equal(returned.posts.filter(p=>p.self).length,1);
  assert.equal(returned.draft,undefined);
}));
