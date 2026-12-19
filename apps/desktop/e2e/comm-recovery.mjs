import assert from 'node:assert/strict';
import {readdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import {exerciseComm,loadConversations} from './support/comm.mjs';
import {history,projected,totals,ref} from './support/comm-history.mjs';
import {prepareMessage,receiveMessage,finishMessage} from './support/comm-workflow.mjs';
import {channels,hits,notices,reply,waiting} from './support/comm-wait.mjs';
import {until} from './support/workflow.mjs';

function progress(home) {
  const db=new Database(join(home,'state/runtime.db'),{readonly:true,fileMustExist:true});
  try {
    return {
      pages:db.prepare("SELECT source,cursor,comm_last,revision FROM connector_cursors WHERE source LIKE 'comm:%' ORDER BY source").all(),
      events:db.prepare("SELECT count(*) FROM comm_incoming").pluck().get(),
      decisions:db.prepare("SELECT count(*) FROM comm_outbox").pluck().get(),
    };
  } finally {db.close();}
}

async function maintenance(app,ref) {
  await app.desktop.evaluate(({dialog})=>{
    dialog.showMessageBox=async(_window,options)=>({response:options.cancelId===0 && options.defaultId===0?1:0});
  });
  const closed=app.desktop.waitForEvent('close',{timeout:35000});
  const result=await app.page.evaluate(({s,ref})=>ref?window.flow.settings.restore({...s,ref}):window.flow.settings.reset(),
    {s:app.session,ref});
  assert.equal(result.confirmed,true);
  await closed;
}

async function watch(app,row) {
  const input={source:'mail',condition:{event:'mail.reply'},project:'messages',target:row.id,
    action:{kind:'notify'},onExpiry:'notify',repeat:false};
  await app.page.evaluate(s=>window.flow.watches.create(s),{...app.session,input,message:ref(row)});
}

test('stopping the connector and restarting the app preserves all three acknowledged streams', {timeout:60000},
  ()=>exerciseComm(async({open,home})=>{
    const app=await open();
    const draft=await loadConversations(app);
    await app.decide(draft('mattermost'),'approve');
    const first=await app.list(),saved=progress(home);
    assert.equal(saved.pages.length,3);
    assert.ok(saved.events>0);
    assert.equal(saved.decisions,1);
    const workers=()=>app.desktop.evaluate(({app})=>app.getAppMetrics().filter(m=>m.name==='Flow Connectors').map(m=>m.pid));
    const before=await workers();
    assert.equal(before.length,1);
    await app.desktop.evaluate(({powerMonitor})=>{powerMonitor.emit('suspend');});
    for (const channel of channels) {
      await assert.rejects(app.refresh(channel));
      await assert.rejects(app.detail(draft(channel).id));
      await assert.rejects(history(app,draft(channel)));
    }
    await assert.rejects(app.decide(draft('mail'),'approve'));
    assert.deepEqual(progress(home),saved);
    await app.desktop.evaluate(({powerMonitor})=>{powerMonitor.emit('resume');});
    for (const channel of channels) await app.refresh(channel);
    const after=await workers();
    assert.equal(after.length,1);
    assert.notEqual(after[0],before[0]);
    assert.deepEqual(await app.list(),first);
    const next=await open();
    for (const channel of channels) await next.refresh(channel);
    assert.deepEqual(await next.list(),first);
    assert.deepEqual(progress(home),saved);
    assert.equal((await readdir(join(home,'state/comm-receipts'))).length,1);
  }));

test('changing the synthetic owner hides all three streams, notices, counters, log links and deep links',
  {timeout:74000},()=>exerciseComm(async({open})=>{
    const app=await open(),{page,session}=app;
    const draft=await loadConversations(app);
    const marker='Сверить график перед тестовой поставкой.';
    const row=draft('mattermost');
    await app.decide(row,'edit',{text:marker});
    await app.decide(await app.detail(row.id),'approve');
    const delivered=await app.detail(row.id);
    const action=(await projected(app,delivered)).entries.find(e=>e.kind==='sent');
    assert.equal((await totals(app)).totals.sent,1);
    const mail=draft('mail');
    await watch(app,mail);
    await reply(app,mail);
    const [card]=await notices(app);
    assert.ok(card);
    const updated=await app.detail(mail.id);
    const first=await app.list();
    await page.evaluate(id=>{location.hash='#/inbox/messages?item='+id;},row.id);
    await page.getByText(marker,{exact:true}).first().waitFor();
    async function switchAccount(){
      const old={...session};
      await page.evaluate(async()=>{
        await window.flow.auth.signOut({pendingOnly:false});
        await window.flow.auth.signIn({method:'chatgpt'});
      });
      session.generation=await until(page,async g=>{
        const state=await window.flow.chat.state('main');
        return state.route && state.generation!==g && state.generation;
      },old.generation);
      await assert.rejects(page.evaluate(s=>window.flow.comms.list(s),old));
    }
    await switchAccount();
    await page.locator('.comm-thread').waitFor({state:'detached'});
    assert.equal((await page.locator('body').innerText()).includes(marker),false);
    const visible=await app.list();
    assert.equal(visible.pending,0);
    assert.deepEqual(visible.rows,[]);
    for (const channel of channels) assert.equal(visible.counts[channel],0);
    assert.ok((await app.accounts()).every(row=>!row.enabled && !row.lastSync));
    assert.deepEqual(await notices(app),[]);
    assert.deepEqual(await hits(app),[]);
    assert.deepEqual(await page.evaluate(s=>window.flow.watches.list(s),session),[]);
    assert.equal((await totals(app)).totals.sent,0);
    const {session:source,seq}=action.log;
    assert.deepEqual(await page.evaluate(q=>window.flow.logs.query(q),{source,seq}),[]);
    for (const item of first.rows) {
      await assert.rejects(app.detail(item.id));
      await assert.rejects(history(app,item));
    }
    await assert.rejects(app.decide(draft('telegram'),'approve'));
    await assert.rejects(page.evaluate(s=>window.flow.inbox.replyToWatch(s),
      {...session,notice:ref(card),item:ref(updated)}));
    await app.configure('mattermost');await app.refresh();
    const second=await until(page,async s=>(await window.flow.comms.list(s)).rows.find(r=>r.status==='draft'),session);
    assert.notEqual(second.id,row.id);
    assert.equal((await app.detail(second.id)).posts.some(p=>p.self),false);
    await assert.rejects(app.detail(row.id));
    assert.equal((await totals(app)).totals.sent,0);
    await switchAccount();
    await until(page,async s=>(await window.flow.comms.list(s)).rows.length===9,session);
    assert.deepEqual(await app.list(),first);
    assert.deepEqual(await app.detail(row.id),delivered);
    await assert.rejects(app.detail(second.id));
  }));

test('restoring settings preserves revocation and a reset restores conversations without replaying decisions or deliveries',
  {timeout:90000},()=>exerciseComm(async({open,home})=>{
    const app=await open();
    const draft=await loadConversations(app);
    const mail=draft('mail');
    const old=draft('telegram');
    await app.decide(draft('mattermost'),'approve');
    await app.decide(mail,'approve');
    await app.decide(old,'reject');
    await watch(app,await app.detail(mail.id));
    const initial=await app.list();
    assert.equal(initial.pending,3);
    assert.equal((await totals(app)).totals.sent,2);
    const saved=progress(home);
    const snapshot=await app.page.evaluate(async s=>{
      await window.flow.memory.list(s);
      await window.flow.settings.set('general',{theme:'dark'});
      const path=await window.flow.settings.backup();
      const entry=(await window.flow.settings.backups(s)).entries.find(item=>item.path===path);
      return {path,digest:entry.digest};
    },app.session);
    for (const row of initial.rows) assert.equal((await readFile(join(home,snapshot.path))).includes(row.excerpt),false);
    await app.page.evaluate(()=>window.flow.settings.set('general',{theme:'light'}));
    await app.configure('telegram',false);
    await app.configure('mattermost',true,false);
    const grants=await app.accounts();
    await maintenance(app,snapshot);
    const restored=await open();
    assert.equal((await restored.page.evaluate(()=>window.flow.settings.get('general'))).theme,'dark');
    assert.deepEqual(await restored.accounts(),grants);
    assert.equal((await restored.list()).counts.telegram,0);
    await assert.rejects(restored.detail(old.id));
    await assert.rejects(restored.decide(old,'approve'));
    assert.deepEqual(progress(home),saved);
    await restored.configure('telegram');
    await restored.refresh('telegram');
    await assert.rejects(restored.decide(old,'approve'));
    await maintenance(restored);
    const state=await readdir(join(home,'state'));
    for(const path of ['runtime.db','comm-receipts','comm-mail-inbox','comm-mail-outbox','telegram']) assert.ok(!state.includes(path),path);
    assert.ok((await readdir(join(home,'backups'))).some(name=>name.startsWith('before-reset-')));
    const clean=await open();
    assert.equal((await clean.list()).rows.length,0);
    await assert.rejects(clean.refresh('telegram'));
    assert.equal((await clean.accounts()).find(a=>a.channel==='telegram').issue,'storage');
    await clean.configure('telegram',false);
    await clean.configure('telegram');
    for(const channel of channels) await clean.refresh(channel);
    const rebuilt=await clean.list();
    assert.equal(rebuilt.rows.length,9);
    assert.equal(rebuilt.pending,0);
    assert.deepEqual(rebuilt.rows.map(r=>r.id).sort(),initial.rows.map(r=>r.id).sort());
    assert.ok(rebuilt.rows.every(r=>r.status==='info'));
    assert.equal((await totals(clean)).totals.sent,0);
    assert.deepEqual(await notices(clean),[]);
    assert.deepEqual(await hits(clean),[]);
    assert.equal((await clean.page.evaluate(()=>window.flow.runs.list())).length,0);
    assert.deepEqual(progress(home),{...saved,events:0,decisions:0});
    for(const item of initial.rows) {
      assert.deepEqual(await history(clean,await clean.detail(item.id)),{entries:[],runs:[]});
      await assert.rejects(history(clean,item));
      await assert.rejects(clean.decide(item,'approve'));
    }
    const stateAfter=await readdir(join(home,'state'));
    for(const path of ['comm-receipts','comm-mail-outbox']) {
      if (stateAfter.includes(path)) assert.deepEqual(await readdir(join(home,'state',path)),[]);
    }
    const [userWatch]=await clean.page.evaluate(s=>window.flow.watches.list(s),clean.session);
    assert.equal(userWatch.status,'waiting');
    assert.equal(userWatch.error,null);
    await reply(clean,await clean.detail(mail.id));
    assert.equal((await notices(clean)).length,1);
    const current=await clean.list();
    const next=await open();
    for(const channel of channels) await next.refresh(channel);
    assert.deepEqual(await next.list(),current);
    assert.equal((await notices(next)).length,1);
    assert.equal(progress(home).events,1);
  }));

for (const failure of ['lost engine','reset']) {
  test(failure+' during a process watch cannot replay the question or leave a dangling run',
    {timeout:155000},()=>exerciseComm(async({open,home})=>{
      let app=await open();
      await app.configure('mail');
      const {id}=await prepareMessage(app,'mail',false,{},120);
      const {run,item}=await receiveMessage(app,id,'mail');
      await app.decide(item,'approve');
      const sent=await app.detail(item.id);
      const held=await waiting(app,run.id);
      assert.equal(held.creator,'process');
      assert.equal(progress(home).decisions,1);
      if (failure==='lost engine') {
        // Close only the IPC pipe for this disposable application's pinned
        // n8n child. Its launcher exits on disconnect. Never signal a PID.
        const node=join(import.meta.dirname,'../../../packages/engine/.turbo/runtime',
          process.platform==='win32'?'node.exe':'node');
        await app.desktop.evaluate((_,{home,node})=>{
          if (process.env.FLOW_HOME!==home || process.env.FLOW_CODEX_MODE!=='replay' ||
              process.env.FLOW_TEST_ENGINE!=='1') throw new Error('Not a disposable instance');
          const children=process._getActiveHandles().filter(child=>
            child.spawnfile===node && child.spawnargs?.[1]==='-e' && child.connected);
          if (children.length!==1) throw new Error('No unique training sidecar');
          children[0].disconnect();
        },{home,node});
        assert.equal((await finishMessage(app,run)).status,'interrupted');
        await until(app.page,async()=>(await window.flow.engine.status()).state==='ready',null,85000);
        await reply(app,sent);
        const [receipt]=await notices(app);
        assert.equal(receipt.hit.watchId,held.id);
        assert.equal(progress(home).decisions,1);
        await app.refresh('mail');
        assert.equal((await app.detail(item.id)).posts.filter(p=>p.self).length,1);
        assert.equal((await notices(app)).length,1);
        assert.equal((await app.page.evaluate(()=>window.flow.runs.list())).filter(r=>r.workflowId===id).length,1);
        return;
      }
      await maintenance(app);
      app=await open();
      await until(app.page,async()=>(await window.flow.engine.status()).state==='ready',null,85000);
      await app.refresh('mail');
      const watches=await app.page.evaluate(s=>window.flow.watches.list(s),app.session);
      const old=watches.find(w=>w.id===held.id);
      assert.equal(old.status,'cancelled');
      assert.equal(old.runId,undefined);
      assert.equal((await app.list()).pending,0);
      assert.equal(progress(home).events,0);
      assert.equal(progress(home).decisions,0);
      assert.deepEqual(await app.page.evaluate(()=>window.flow.runs.list()),[]);
      assert.deepEqual(await notices(app),[]);
    },{engine:true}));
}
