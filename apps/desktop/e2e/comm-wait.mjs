import test from 'node:test';
import {exerciseComm} from './support/comm.mjs';
import assert from 'node:assert/strict';
import {prepareMessage,receiveMessage,finishMessage} from './support/comm-workflow.mjs';
import {waitScenario,waiting,ref,reply,notices,hits,status} from './support/comm-wait.mjs';
import {checkStorage} from './support/check-storage.mjs';

for (const outcome of ['reply','timeout']) test('n8n follows the '+outcome+' branch for three approved conversations',
  {timeout:280000},()=>exerciseComm(scope=>waitScenario(scope,outcome),{engine:true}));


test('a rejected decision starts no watch, cancelling releases it and a lost wait leaves one human receipt',
  {timeout:260000},()=>exerciseComm(async({open,home})=>{
    let app=await open();
    const {page,session}=app;
    for (const channel of ['mattermost','mail','telegram']) {
      await app.configure(channel);
      const {id}=await prepareMessage(app,channel,false,{},150);
      const {run,item}=await receiveMessage(app,id,channel);
      if (channel==='mattermost') {
        await app.decide(item,'reject');
        assert.equal((await finishMessage(app,run)).status,'cancelled');
        assert.deepEqual(await page.evaluate(s=>window.flow.watches.list(s),session),[]);
        continue;
      }
      await app.decide(item,'approve');
      const sent=await app.detail(item.id);
      const watch=await waiting(app,run.id);
      if (channel==='mail') {
        await page.evaluate(s=>window.flow.watches.cancel(s),{...session,id:watch.id,revision:watch.revision});
        await reply(app,sent);
        assert.equal((await finishMessage(app,run)).status,'cancelled');
        assert.deepEqual(await hits(app),[]);
        continue;
      }
      await checkStorage(home);
      app=await open();
      assert.equal((await status(app.page,run.id)).status,'interrupted');
      await reply(app,sent);
      const [receipt]=await notices(app);
      assert.equal(receipt.hit.watchId,watch.id);
      const next=await app.detail(item.id);
      assert.equal(next.posts.filter(p=>p.self).length,1);
      assert.equal(next.status,'info');
      assert.equal(receipt.hit.messageDigest,next.digest);
      await assert.rejects(app.page.evaluate(s=>window.flow.inbox.replyToWatch(s),
        {...app.session,notice:ref(receipt),item:ref(next)}));
      await assert.rejects(app.page.evaluate(s=>window.flow.inbox.continueWatch(s),
        {...app.session,notice:ref(receipt)}));
      await app.refresh(channel);
      assert.equal((await notices(app)).length,1);
      assert.equal((await status(app.page,run.id)).status,'interrupted');
      assert.equal((await app.detail(item.id)).posts.filter(p=>p.self).length,1);
      await checkStorage(home);
    }
  },{engine:true}));
