import assert from 'node:assert/strict';
import { testComm } from './support/comm.mjs';
import { until } from './support/workflow.mjs';
import { openTab } from './support/navigate.mjs';

testComm('the three screens share the channel grant and stale versions stay revoked', {timeout:70000},
  async ({open})=>{
    const { page,session,accounts,detail,list,decide } = await open();
    const section = page.getByRole('region',{name:'Каналы связи'});
    const account = section.getByRole('region',{name:'Mattermost',exact:true});
    const action = name=>account.getByRole('button',{name,exact:true});
    const go = name=>page.getByRole('link',{name,exact:true}).click();
    const settings = async () => {
      await go('Настройки');
      await page.getByRole('navigation',{name:'Группы настроек'}).getByRole('button',{name:'Подключения'}).click();
    };
    await openTab(page, 'Расширения', 'Подключения');
    await account.getByText('Отключено',{exact:true}).waitFor();
    await action('Подключить Mattermost').click();
    const original = await until(page,async s=>(await window.flow.comms.list(s)).rows.find(row=>row.status==='draft'),session);
    await account.getByText(/Синхронизация/).waitFor();
    const personal = (await accounts()).find(ac=>ac.channel==='mattermost' && ac.purpose==='personal');
    assert.ok(personal.lastSync > 0 && personal.scope.includes('#pay-dev'));
    assert.equal((await accounts()).find(ac=>ac.purpose==='notices').enabled,false);
    await settings();
    await action('Только чтение').click();
    await action('Разрешить ответы').waitFor();
    const readonly = await detail(original.id);
    await assert.rejects(decide(original,'approve'));
    await assert.rejects(decide(readonly,'approve'));
    await go('Входящие');
    await go('Сообщения');
    await page.getByText(/Доступно только чтение/).waitFor();
    await openTab(page, 'Расширения', 'Подключения');
    await action('Отключить').click();
    await account.getByText('Отключено',{exact:true}).waitFor();
    assert.equal((await list()).counts.mattermost,0);
    await assert.rejects(detail(original.id));
    await settings();
    await action('Подключить Mattermost').click();
    await action('Отключить').waitFor();
    const restored = await detail(original.id);
    assert.notEqual(restored.digest,original.digest);
    assert.equal(restored.receipt,undefined);
    await assert.rejects(decide(original,'approve'));
    await assert.rejects(decide(readonly,'approve'));
    assert.equal((await list()).pending,2);
  });
