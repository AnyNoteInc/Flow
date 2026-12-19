import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { mrDestination, mattermost, mattermostPage } from '@flow/integrations';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import type { CommCommand } from '@flow/shared';
import { commService } from './comm-service';

it.each(['revoke','denied','renewed','session','worker','secret','forged','subscription','ahead','premature','closed'])(
  'does not advance or acknowledge an invalid subscription (%s)', async reason => {
    const ingest = vi.fn(() => ['id']);
    let revision = 1;
    const db = { runs: { mode: 'replay' }, comms: () => ({ cursor: () => 2, rebuilding: () => false, ingest, access: () => ({ revision, enabled: revision > 0 }) }) } as unknown as Storage;
    let session = 'active';
    const messages: CommCommand[] = [];
    const port = Object.assign(new EventEmitter(), {
      start: vi.fn(), close: vi.fn(), postMessage: (v: CommCommand) => messages.push(v),
    });
    const changed = vi.fn();
    const service = commService(db, { owner: () => 'owner', sessionId: () => session },
      () => ({ port: port as unknown as Electron.MessagePortMain, active: () => reason !== 'worker' }),
      { containsSecret: () => reason === 'secret' } as unknown as Redactor, changed, { reserve: () => undefined, agent: vi.fn() }, { deliver: vi.fn(), lookup: vi.fn() });
    const request = { generation: 0, channel: mattermost.channel };
    const pending = service.handlers['comms.refresh']!(request);
    await expect(service.handlers['comms.refresh']!(request)).rejects.toThrow();
    const { params, id } = messages[0]!;
    if (reason === 'denied') revision = 0;
    if (reason === 'renewed') revision = 2;
    if (reason === 'revoke') service.revoke();
    if (reason === 'closed') service.close();
    if (reason === 'session') session = 'new';
    const page = mattermostPage(2)!;
    if (reason === 'forged') page.posts[0]!.text = 'Подмена';
    const subscription = reason === 'subscription' ? randomUUID() : params.subscription;
    port.emit('message', { data: reason === 'premature' ? { jsonrpc: '2.0', id, result: { subscription, accepted: true } } :
      { jsonrpc: '2.0', method: 'comms.batch', params: { ...params, ...page, subscription,
        after: reason === 'ahead' ? 1 : 2, batch: randomUUID() } } });
    await expect(pending).rejects.toThrow();
    expect(ingest).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(port.close).toHaveBeenCalledOnce();
    expect(messages.some(m => m.method === 'comms.ack')).toBe(false);
  });

it('aborts an in-progress read-only question on a project perimeter change and discards its late reply', async () => {
  const id = randomUUID();
  const row = { id,version:1,digest:'a'.repeat(64),target:mattermostPage(2)!.posts[0]!.target, posts:mattermostPage(2)!.posts };
  const db = {
    runs:{ mode:'replay' },access:{ epoch:()=>1,repo:()=>true,enabled:()=>true },
    repos:{ get:()=>({ id:'catalog-api', remote:'https://gitlab.invalid/store/catalog-api.git',defaultBranch:'main',
      revision:1,links:{},enabled:true,perimeter:false,setup:'',test:'',agents:['analyst'] }) },
    comms:()=>({ get:()=>row,access:()=>({enabled:true}) }),
  } as unknown as Storage;
  const release = vi.fn();
  let pending!: AbortSignal;
  let finish!: () => void;
  const service = commService(db,{owner:()=> 'user',sessionId:()=> 'host',
    async communicationQuestion(_,current,signal) {
      expect(current()).toBe(true);
      pending = signal;
      await new Promise<void>(resolve=>{ finish=resolve; });
      return { project:'catalog-api',revision:1,commit:'a'.repeat(40),citation:{file:'src/RefundService.ts',line:4},explanation:'Late' };
    },
  },vi.fn(),{ containsSecret:()=>false } as unknown as Redactor,vi.fn(),
  { reserve:()=>release, agent:vi.fn() },{ deliver:vi.fn(),lookup:vi.fn() });
  const checking = service.handlers['comms.verifyCode']!({ id,generation:1,version:1,digest:row.digest });
  expect(pending.aborted).toBe(false);
  service.abortPreviews();
  expect(pending.aborted).toBe(true);
  finish();
  await expect(checking).rejects.toThrow('Reference expired');
  expect(release).toHaveBeenCalledOnce();
  await service.close();
});

it('does not treat a failed personal Mattermost stream as a bot failure', async () => {
  const id=randomUUID(),run=randomUUID(),operation=randomUUID();
  const target = mrDestination(run,'bot');
  const url = 'https://gitlab.invalid/demo/billing/-/merge_requests/241';
  const item = { id,version:1,digest:'a'.repeat(64),draft:url,target,runId:run,posts:[{self:false,target,kind:'service'}] };
  const job = { operation,digest:item.digest,target,text:url };
  const store = {
    expireSteps:()=>0,
    cursor:()=>0,rebuilding:()=>false,access:(key:object)=>({ ...key,enabled:true,allowReply:true,revision:1 }),registered:()=>true,lastSync:()=>undefined,
    get:()=>item,origin:()=>item,
    decide:vi.fn((_,can)=>{ expect(can(target)).toBe(true); return { operation }; }),
    outbox:{ pending:()=>[operation],claim:vi.fn((_,allowed,_time,_limits,valid)=>{
      expect(allowed(job,item)).toBe(true);
      expect(valid(target,item)).toBe(true);
      return { action:'deliver',job };
    }),settle:vi.fn() },
  };
  const db = { runs:{ mode:'replay',get:()=>({status:'completed'}) },comms:()=>store,access:{ repo:()=>true,enabled:()=>true },
    deliveries:{ draftOwner:()=> 'user',read:()=>({ stage:'draft',target:{channel:'pay-dev'},mr:{url,iid:241},text:'MR' }) },
  } as unknown as Storage;
  const deliver = vi.fn(()=> 'unknown' as const);
  const service = commService(db,{owner:()=> 'user',sessionId:()=> 'host'},()=>{throw new Error('offline');},
    { containsSecret:()=>false } as unknown as Redactor,vi.fn(),{reserve:()=>undefined,agent:vi.fn()},{deliver,lookup:vi.fn()});
  try {
    await expect(service.handlers['comms.refresh']!({generation:1,channel:'mattermost'})).rejects.toThrow();
    const accounts = await service.handlers['comms.accounts']!({generation:1});
    expect(accounts.find(row => row.connection === target.connection)?.state).toBe('ready');
    expect(accounts.find(row => row.connection === mattermost.connection)?.state).toBe('unavailable');
    await service.handlers['inbox.decideMessage']!({ generation:1, input:{ id,version:1,digest:item.digest,decision:'approve' } });
    expect(deliver).toHaveBeenCalledWith(job);
  } finally { await service.close(); }
});
