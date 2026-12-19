import assert from 'node:assert/strict';
import test from 'node:test';
import { exerciseComm } from './support/comm.mjs';
import { until } from './support/workflow.mjs';

test('source versions, comparison and a separate read-only question never leak the internal explanation into a reply',
  {timeout:90000}, () => exerciseComm(async ({open}) => {
    const {page,session,configure,refresh,detail,decide} = await open();
    const button = name => page.getByRole('button',{ name,exact:true });
    await configure();
    await refresh();
    const row = await until(page,async s => {
      const items = (await window.flow.comms.list(s)).rows;
      return items.every(r => r.status !== 'analyzing') && items.find(r=>r.status === 'draft');
    },session);
    const initial = await detail(row.id);
    assert.deepEqual(initial.links.map(link=>[link.id,link.version]),[['mr-241',2],['PAY-241',4],['billing-241',3]]);
    assert.ok(initial.draft.endsWith(initial.links[0].url));
    const ref = { ...session, id:row.id, digest:row.digest, version:row.version };
    const ask = extra => page.evaluate(q=>window.flow.comms.verifyCode(q),{...ref,...extra});
    const rewrite = extra => page.evaluate(q=>window.flow.comms.rewrite(q),{...ref,style:'short',...extra});
    await assert.rejects(ask({project:'other'}));
    await assert.rejects(ask({}));
    await assert.rejects(rewrite({url:'https://other.invalid'}));
    await assert.rejects(decide(row,'edit',{text:'Подмена https://gitlab.invalid/demo/billing/-/merge_requests/999'}));
    const project = await page.evaluate(async s => {
      const registry = await window.flow.repos.list(s);
      const { id,links,remote } = registry.targets.find(p=>p.id==='catalog-api');
      const added = await window.flow.repos.add({ ...s,epoch:registry.epoch,expected:null,item:{ id,links,remote,
        defaultBranch:'main',source:'local',setup:'',test:'',workflows:[],agents:['analyst'],enabled:true,perimeter:true } });
      return added.projects[0].item;
    },session);
    await assert.rejects(ask({}));
    const perimeter = enabled => page.evaluate(async ({s,enabled})=>{
      const registry = await window.flow.repos.list(s);
      const { revision,...item } = registry.projects[0].item;
      await window.flow.repos.update({ ...s,expected:revision,epoch:registry.epoch,item:{ ...item,perimeter:enabled } });
    },{s:session,enabled});
    assert.equal(project.perimeter,true);
    await perimeter(false);
    const proof = await ask({});
    assert.equal(proof.project,'catalog-api');
    assert.equal(proof.revision,project.revision+1);
    assert.equal(proof.citation.file,'src/RefundService.ts');
    assert.equal(proof.citation.line,4);
    assert.match(proof.commit,/^[a-f0-9]{40}$/);
    assert.deepEqual((await page.evaluate(()=>window.flow.chat.state('main'))).messages,[]);
    await page.getByRole('link',{name:'Сообщения',exact:true}).click();
    const editor = page.getByRole('textbox',{name:'Текст ответа'});
    const mine = 'Несохранённый вариант ответа.';
    await editor.fill(mine);
    await page.getByText('Почему так',{exact:true}).click();
    await button('Проверить по коду').click();
    await page.locator('.comm-proof').getByText('src/RefundService.ts · строка 4').waitFor();
    await perimeter(true);
    await button('Проверить по коду').waitFor({state:'detached'});
    await assert.rejects(ask({}));
    assert.equal(await page.locator('.comm-proof').count(),0);
    await button('Вставить ссылку · PAY-241').click();
    const withLink = await editor.inputValue();
    assert.ok(withLink.endsWith(initial.links[1].url));
    const answers = new Set();
    for (const label of ['Подробно','Коротко','Формально']) {
      await button(label).click();
      await button('Переписать').click();
      const compare = page.getByRole('region',{name:'Сравнение вариантов'});
      await compare.waitFor();
      answers.add(await compare.locator('p').last().textContent());
      if (label === 'Формально') await button('Использовать вариант').click();
      else {
        await button('Оставить мой текст').click();
        assert.equal(await editor.inputValue(),withLink);
      }
    }
    assert.equal(answers.size,3);
    assert.equal((await detail(row.id)).draft,initial.draft);
    await button('Сохранить правку').click();
    await button('Одобрить и отправить в учебный канал').waitFor();
    const changed = await detail(row.id);
    assert.notEqual(initial.digest,changed.digest);
    await assert.rejects(decide(row,'approve'));
    await assert.rejects(rewrite({}));
    await button('Одобрить и отправить в учебный канал').click();
    await page.getByRole('region',{name:'Квитанция'}).waitFor();
    const body = (await detail(row.id)).posts.at(-1).text;
    assert.ok(answers.has(body));
    assert.ok(body.endsWith(initial.links[0].url));
    for (const hidden of [mine,proof.commit,proof.explanation,initial.analysis.reason,initial.links[1].url])
      assert.equal(body.includes(hidden),false);
  }));
