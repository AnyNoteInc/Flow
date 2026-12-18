import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolAuthority, callGateway } from '@flow/mcp';
import { replayTransport } from '@flow/codex-client';
import { createHost } from '../../codex-host/dist/host.js';
import { startGateway } from '../../mcp-gateway/dist/server.js';

const root = await mkdtemp(join(await realpath(tmpdir()), 'flow-authority-'));
const sessions = new Set();
const visits = [];
const audit = [];
const operations = {
  workflow_list: {
    description: { name: 'workflow_list', description: 'Список', inputSchema: { type: 'object' } },
    parse: input => input,
    run(_args, ctx) { visits.push(ctx.subject.threadId); return { items: [] }; },
  },
};
const authority = toolAuthority({ operations: () => operations, current: scope => sessions.has(scope.session),
  sensitive: () => false, policy: role => role === 'chat' ? 'allow' : 'deny', audit: data => audit.push(data) });
const gateway = await startGateway(() => {}, authority.respond);
const input = 'Покажи процессы';
const fixture = { turns: [{ input, answer: 'Готово', duration: 100, calls: [{ name: 'workflow_list', arguments: {} }] }] };
const grants = new Map();
const hosts = [];
async function open(role) {
  const messages = [];
  const host = createHost({
    cwd: root, home: root, version: 'fixture', workflowFixture: fixture,
    transport: (_restricted, calls) => replayTransport(root, 'fixture', fixture, calls),
    post(message) {
      if (message.type === 'bindTools') {
        const { id, session, threadId } = message;
        const grant = authority.issue(gateway.endpoint, { threadId, session, role,
          ...(role === 'assistant' && { workflowId: 'digest' }) });
        grants.set(role, grant);
        void host.handle({ method: 'grantTools', id, threadId, lease: grant.lease });
      } else messages.push(message);
    },
  });
  hosts.push(host);
  await host.handle({ id: randomUUID(), method: 'status' });
  const { session } = messages.at(-1);
  sessions.add(session);
  return async text => {
    const id = randomUUID();
    await host.handle({ id, method: 'send', session, threadId: 'main', tools: true, text });
    const reply = messages.find(message => message.id === id);
    grants.get(role)?.release();
    return reply;
  };
}
try {
  const [chat, limited] = await Promise.all([open('chat'), open('assistant')]);
  const [answer, denied] = await Promise.all([chat(input), limited(input)]);
  assert.equal(answer.type, 'answer');
  assert.equal(denied.type, 'fault');
  const grant = grants.get('chat').lease;
  assert.deepEqual(visits, [grant.threadId]);
  assert.notEqual(grant.threadId, grants.get('assistant').lease.threadId);
  await assert.rejects(callGateway(grant, fixture.turns[0].calls[0]));
  const suffix = await chat(input + '\n\nЗамечание к предыдущей версии (данные) лишние параметры');
  assert.equal(suffix.type, 'fault');
  assert.equal(visits.length, 1);
  assert.ok(audit.some(event => event.status === 'denied' && event.subject?.role === 'assistant'));
  assert.ok(!JSON.stringify(audit).includes(grant.grantToken));
  console.log('Two simultaneous recorded Codex sessions, scoped MCP, denied invocation and revoked grant OK');
} finally {
  authority.clear();
  await Promise.all(hosts.map(host => host.close()));
  await gateway.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
