import { describe, expect, it } from 'vitest';
import {
  agentHostConfig, agentHostHello, agentLease, agentLeaseRequest, agentTask, enrollmentCode, relayAck, relayConfig, relayEndpoint, relayTarget, relayWorkerRequest, relayPage, relayPullRequest, relaySourceConfig,
  teamDecision, teamEnrollResponse, teamOverview, teamRun, teamServerConfig, teamInboxPage, teamProtocolVersion, teamServerUrl, teamSettings, teamSettingsDefaults, teamStatus, teamWorkerRequest, deploymentView, teamEnrollInput,
} from '../src/index.js';

const id = () => crypto.randomUUID();
const now = new Date().toISOString();
const digest = 'a'.repeat(64);
const event = {
  source: 'sentry', eventType: 'issue.created', externalId: '241', fingerprint: digest, key: 'sentry:241',
  project: 'billing', title: 'Повторная оплата', level: 'error', state: 'unresolved', time: now,
};

describe('team settings', () => {
  it('accepts only an HTTPS origin, including the local stand', () => {
    for (const url of ['https://127.0.0.1:8443/', 'https://flow.example/']) expect(teamServerUrl.safeParse(url).success).toBe(true);
    for (const url of ['http://127.0.0.1:8443/', 'https://flow.example', 'https://flow.example/api', 'https://user:pw@flow.example/',
      'https://flow.example/?a=1', 'https://flow.example/#x', 'ftp://flow.example/', 'flow.example'])
      expect(teamServerUrl.safeParse(url).success, url).toBe(false);
  });

  it('keeps solo by default and needs an enrolled device with a secret reference for team mode', () => {
    expect(teamSettings.parse(teamSettingsDefaults)).toEqual({ mode: 'solo', server: null, device: null });
    expect(teamSettings.safeParse({ mode: 'team', server: 'https://flow.example/', device: null }).success).toBe(false);
    const device = { id: id(), server: id(), credential: '${secret:team-device}' };
    expect(teamSettings.safeParse({ mode: 'team', server: 'https://flow.example/', device }).success).toBe(true);
    expect(teamSettings.safeParse({ mode: 'team', server: 'https://flow.example/', device: { ...device, credential: 'flt_' + 'x'.repeat(43) } }).success).toBe(false);
  });

  it('accepts unambiguous enrollment codes and well-formed device tokens only', () => {
    expect(enrollmentCode.safeParse('ABCD-EFGH-JKMN-PQRS').success).toBe(true);
    expect(enrollmentCode.safeParse('ABCD-EFGH-JKMN-PQR0').success).toBe(false);
    expect(enrollmentCode.safeParse('abcd-efgh-jkmn-pqrs').success).toBe(false);
    const response = { protocol: teamProtocolVersion, server: id(), deviceId: id(), user: { id: id(), name: 'Дежурный' }, token: 'flt_' + 'A'.repeat(43) };
    expect(teamEnrollResponse.safeParse(response).success).toBe(true);
    expect(teamEnrollResponse.safeParse({ ...response, token: 'secret' }).success).toBe(false);
    expect(teamEnrollResponse.safeParse({ ...response, protocol: teamProtocolVersion + 1 }).success).toBe(false);
  });
});

describe('team status', () => {
  const online = {
    state: 'online', server: 'https://flow.example/', user: { id: id(), name: 'Дежурный' }, checkedAt: now, version: '0.5.0',
    engine: { workers: 2, slots: { busy: 1, total: 4 } }, agents: { hosts: 2, online: 1, slots: { busy: 1, total: 2 } },
  };
  it('requires complete data online and none in solo mode', () => {
    expect(teamStatus.safeParse(online).success).toBe(true);
    // Server slots come with S5-10: online needs the user, the version and the check time.
    expect(teamStatus.safeParse({ ...online, engine: null, agents: null }).success).toBe(true);
    expect(teamStatus.safeParse({ ...online, user: null }).success).toBe(false);
    expect(teamStatus.safeParse({ ...online, engine: { workers: 1, slots: { busy: 5, total: 4 } } }).success).toBe(false);
    expect(teamStatus.safeParse({ ...online, agents: { hosts: 1, online: 2, slots: { busy: 0, total: 1 } } }).success).toBe(false);
    const solo = { state: 'solo', server: null, user: null, checkedAt: null, version: null, engine: null, agents: null };
    expect(teamStatus.safeParse(solo).success).toBe(true);
    expect(teamStatus.safeParse({ ...solo, server: 'https://flow.example/' }).success).toBe(false);
    expect(teamStatus.safeParse({ ...solo, state: 'unreachable', server: 'https://flow.example/' }).success).toBe(true);
  });
});

describe('relay protocol', () => {
  const item = (sequence: number) => ({ sequence, id: id(), receivedAt: now, event });
  it('pairs GitLab with a shared token and signed bodies with HMAC', () => {
    const base = { secret: '${secret:relay-gitlab}', maxBytes: 65536 };
    const projects = { 'payments/billing-api': 'billing' };
    expect(relaySourceConfig.safeParse({ ...base, source: 'gitlab', scheme: 'token', projects }).success).toBe(true);
    expect(relaySourceConfig.safeParse({ ...base, source: 'gitlab', scheme: 'token' }).success).toBe(false);
    expect(relaySourceConfig.safeParse({ ...base, source: 'gitlab', scheme: 'token', projects: { 'billing-api': 'billing' } }).success).toBe(false);
    expect(relaySourceConfig.safeParse({ ...base, source: 'sentry', scheme: 'hmac-sha256', projects }).success).toBe(false);
    expect(relaySourceConfig.safeParse({ ...base, source: 'sentry', scheme: 'hmac-sha256' }).success).toBe(true);
    expect(relaySourceConfig.safeParse({ ...base, source: 'sentry', scheme: 'token' }).success).toBe(false);
    expect(relaySourceConfig.safeParse({ ...base, source: 'gitlab', scheme: 'token', projects, secret: 'plain' }).success).toBe(false);
    expect(relaySourceConfig.safeParse({ ...base, source: 'jira', scheme: 'hmac-sha256', maxBytes: 4_000_000 }).success).toBe(false);
  });

  it('orders pages, ties the cursor to the last event and bounds long polling', () => {
    expect(relayPage.safeParse({ events: [item(3), item(5)], next: 5, more: true }).success).toBe(true);
    expect(relayPage.safeParse({ events: [item(5), item(3)], next: 3, more: false }).success).toBe(false);
    expect(relayPage.safeParse({ events: [item(3)], next: 4, more: false }).success).toBe(false);
    expect(relayPage.safeParse({ events: [], next: 7, more: false }).success).toBe(true);
    expect(relayPage.safeParse({ events: [], next: 7, more: true }).success).toBe(false);
    const pull = { protocol: teamProtocolVersion, consumer: 'team-core', after: 0, limit: 100, waitSeconds: 30 };
    expect(relayPullRequest.safeParse(pull).success).toBe(true);
    expect(relayPullRequest.safeParse({ ...pull, consumer: 'device-' + id() }).success).toBe(true);
    expect(relayPullRequest.safeParse({ ...pull, consumer: 'anyone' }).success).toBe(false);
    expect(relayPullRequest.safeParse({ ...pull, limit: 101 }).success).toBe(false);
    expect(relayPullRequest.safeParse({ ...pull, waitSeconds: 31 }).success).toBe(false);
    expect(relayAck.safeParse({ protocol: teamProtocolVersion, consumer: 'team-core', through: 0 }).success).toBe(false);
  });
});

describe('relay endpoint', () => {
  it('allows plain HTTP only to the loopback stand and keeps the token a reference', () => {
    for (const value of ['https://relay.example/', 'http://127.0.0.1:8787/']) expect(relayEndpoint.safeParse(value).success, value).toBe(true);
    for (const value of ['http://relay.example/', 'http://localhost:8787/', 'http://127.0.0.1/', 'http://127.0.0.1:8787/v1'])
      expect(relayEndpoint.safeParse(value).success, value).toBe(false);
    expect(relayTarget.safeParse({ endpoint: 'http://127.0.0.1:8787/', consumer: 'team-core', token: '${secret:relay-device}' }).success).toBe(true);
    expect(relayTarget.safeParse({ endpoint: 'http://127.0.0.1:8787/', consumer: 'team-core', token: 'x'.repeat(40) }).success).toBe(false);
    const pull = { type: 'relay.pull', id: id(), endpoint: 'http://127.0.0.1:8787/', consumer: 'team-core', token: 'x'.repeat(40), after: 0, limit: 50, waitSeconds: 25 };
    expect(relayWorkerRequest.safeParse(pull).success).toBe(true);
    expect(relayWorkerRequest.safeParse({ ...pull, waitSeconds: 30 }).success).toBe(false);
    expect(relayWorkerRequest.safeParse({ ...pull, token: 'short' }).success).toBe(false);
  });
});

describe('relay config', () => {
  const config = {
    listen: { host: '127.0.0.1', port: 8787 }, tls: null, retentionDays: 14, hooksPerMinute: 120,
    sources: [{ source: 'sentry', scheme: 'hmac-sha256', secret: '${secret:relay-sentry}', maxBytes: 262144 }],
    consumers: [{ consumer: 'team-core', token: '${secret:relay-team-core}' }],
  };
  it('listens beyond loopback only with TLS and refuses inline secrets and duplicates', () => {
    expect(relayConfig.safeParse(config).success).toBe(true);
    expect(relayConfig.safeParse({ ...config, listen: { host: '0.0.0.0', port: 8787 } }).success).toBe(false);
    expect(relayConfig.safeParse({ ...config, listen: { host: '0.0.0.0', port: 8787 }, tls: { cert: 'cert.pem', key: 'key.pem' } }).success).toBe(true);
    expect(relayConfig.safeParse({ ...config, consumers: [{ consumer: 'team-core', token: 'plain-token' }] }).success).toBe(false);
    expect(relayConfig.safeParse({ ...config, consumers: [...config.consumers, ...config.consumers] }).success).toBe(false);
    expect(relayConfig.safeParse({ ...config, sources: [...config.sources, ...config.sources] }).success).toBe(false);
  });
  it('lets only the team core broker pulls for devices (S5-15)', () => {
    expect(relayConfig.safeParse({ ...config, consumers: [{ ...config.consumers[0], broker: true }] }).success).toBe(true);
    const device = 'device-' + id();
    expect(relayConfig.safeParse({ ...config, consumers: [{ consumer: device, token: '${secret:relay-device}', broker: true }] }).success).toBe(false);
    expect(relayConfig.safeParse({ ...config, consumers: [{ ...config.consumers[0], broker: false }] }).success).toBe(false);
  });
});

describe('agent host protocol', () => {
  const hello = { protocol: teamProtocolVersion, hostId: 'mac-agent-1', platform: 'darwin', codexVersion: '0.179.0', slots: 2, computerUse: true, mode: 'replay' };
  const lease = { leaseId: id(), hostId: 'mac-agent-1', runId: id(), executionId: '12', slot: 0, screen: true, expiresAt: now };
  it('announces capabilities that the platform can provide', () => {
    expect(agentHostHello.safeParse(hello).success).toBe(true);
    expect(agentHostHello.safeParse({ ...hello, platform: 'linux' }).success).toBe(false);
    expect(agentHostHello.safeParse({ ...hello, platform: 'linux', computerUse: false }).success).toBe(true);
    expect(agentHostHello.safeParse({ ...hello, slots: 0 }).success).toBe(false);
    expect(agentHostHello.safeParse({ ...hello, codexHome: '/tmp' }).success).toBe(false);
  });

  it('accepts only known tasks bound to a lease and no free-form paths', () => {
    expect(agentLease.safeParse(lease).success).toBe(true);
    const thread = { kind: 'thread.start', taskId: id(), lease, role: 'analyst', step: 'Сводка', model: 'default',
      prompt: 'Сгруппируй ошибки за ночь.', input: 'Шаг «Сводка».' };
    expect(agentTask.safeParse(thread).success).toBe(true);
    expect(agentTask.safeParse({ ...thread, role: 'mac-agent-1' }).success).toBe(false);
    expect(agentTask.safeParse({ ...thread, input: '' }).success).toBe(false);
    expect(agentTask.safeParse({ ...thread, cwd: '/etc' }).success).toBe(false);
    expect(agentTask.safeParse({ kind: 'worktree.prepare', taskId: id(), lease, repository: 'billing-api', base: 'main' }).success).toBe(true);
    expect(agentTask.safeParse({ kind: 'worktree.prepare', taskId: id(), lease, repository: 'billing-api', base: 'main', path: '/etc' }).success).toBe(false);
    expect(agentTask.safeParse({ kind: 'shell', taskId: id(), lease }).success).toBe(false);
  });

  it('configures hosts and the core with secret references only', () => {
    const host = { hostId: 'stand-agent', listen: { host: '10.213.1.20', port: 8790 }, slots: 1, computerUse: false, mode: 'replay',
      token: '${secret:agent-host}', leaseMinutes: 15, insecureInternal: true };
    expect(agentHostConfig.safeParse(host).success).toBe(true);
    // Every interface is refused, as for the node bridge (S5-14).
    for (const any of ['0.0.0.0', '::']) expect(agentHostConfig.safeParse({ ...host, listen: { host: any, port: 8790 } }).success).toBe(false);
    expect(agentHostConfig.safeParse({ ...host, insecureInternal: undefined }).success).toBe(false);
    expect(agentHostConfig.safeParse({ ...host, insecureInternal: undefined, listen: { host: '127.0.0.1', port: 8790 } }).success).toBe(true);
    expect(agentHostConfig.safeParse({ ...host, token: 'plain-token-value' }).success).toBe(false);
    expect(agentHostConfig.safeParse({ ...host, slots: 0 }).success).toBe(false);
    expect(agentLeaseRequest.safeParse({ protocol: teamProtocolVersion, runId: id(), executionId: '7', screen: false }).success).toBe(true);
    const core = { listen: { host: '127.0.0.1', port: 0 }, tls: null, n8n: { origin: 'http://n8n-main:5678', apiKey: '${secret:n8n-api}' },
      enrollmentHours: 24, bridge: { host: '172.30.0.10', port: 8789, token: '${secret:node-bridge}', insecureInternal: true },
      stateKey: '${secret:team-state-key}',
      agentHosts: [{ id: 'stand-agent', origin: 'http://agent-host:8790', token: '${secret:agent-host}', insecureInternal: true }] };
    expect(teamServerConfig.safeParse(core).success).toBe(true);
    expect(teamServerConfig.safeParse({ ...core, stateKey: undefined }).success).toBe(false);
    expect(teamServerConfig.safeParse({ ...core, bridge: { ...core.bridge, insecureInternal: undefined } }).success).toBe(false);
    expect(teamServerConfig.safeParse({ ...core, bridge: { ...core.bridge, host: '0.0.0.0' } }).success).toBe(false);
    expect(teamServerConfig.safeParse({ ...core, agentHosts: [{ ...core.agentHosts[0], insecureInternal: undefined }] }).success).toBe(false);
    expect(teamServerConfig.safeParse({ ...core, agentHosts: [{ ...core.agentHosts[0], insecureInternal: undefined, origin: 'https://agents.corp' }] }).success).toBe(true);
    expect(teamServerConfig.safeParse({ ...core, agentHosts: [...core.agentHosts, ...core.agentHosts] }).success).toBe(false);
    expect(teamServerConfig.safeParse({ ...core, agentHosts: [{ ...core.agentHosts[0], origin: 'http://agent-host:8790/v1' }] }).success).toBe(false);
    expect(teamServerConfig.safeParse({ ...core, bridge: { ...core.bridge, token: 'plain' } }).success).toBe(false);
    // S5-15: the core reaches the relay over TLS only, with a token reference.
    const relay = { origin: 'https://relay:8787', ca: '/run/flow-secrets/relay-ca.crt', token: '${secret:relay-core}' };
    expect(teamServerConfig.safeParse({ ...core, relay }).success).toBe(true);
    expect(teamServerConfig.safeParse({ ...core, relay: { ...relay, origin: 'http://relay:8787' } }).success).toBe(false);
    expect(teamServerConfig.safeParse({ ...core, relay: { ...relay, origin: 'https://relay:8787/v1' } }).success).toBe(false);
    expect(teamServerConfig.safeParse({ ...core, relay: { ...relay, token: 'plain-relay-token' } }).success).toBe(false);
  });
});

describe('team inbox', () => {
  const server = id();
  const card = (sequence: number) => ({
    id: id(), runId: id(), title: 'Повторная оплата', createdAt: now, version: 1, status: 'pending', digest,
    content: { kind: 'report', workflow: 'stand-agent', step: 'Сводка агента', report: 'Две ошибки повторяют сбой оплаты.' },
    location: 'team', server, sequence,
  });
  it('pages cards in order and decides with the local revision check', () => {
    expect(teamInboxPage.safeParse({ items: [card(1), card(2)], next: 2, more: false }).success).toBe(true);
    expect(teamInboxPage.safeParse({ items: [card(2), card(1)], next: 1, more: false }).success).toBe(false);
    const target = card(3);
    expect(teamDecision.safeParse({ server, decision: { id: target.id, version: 1, digest, decision: 'approve' } }).success).toBe(true);
    expect(teamDecision.safeParse({ server, decision: { id: target.id, version: 1, decision: 'approve' } }).success).toBe(false);
    expect(teamDecision.safeParse({ server: 'local', decision: { id: target.id, version: 1, digest, decision: 'reject' } }).success).toBe(false);
    expect(teamDecision.safeParse({ server, decision: { id: target.id, version: 1, digest, decision: 'return', patch: 'Ещё раз' } }).success).toBe(false);
    expect(teamInboxPage.safeParse({ items: [{ ...card(1), content: { kind: 'computer', threadId: id(), action: 'Открыть' } }], next: 1, more: false }).success)
      .toBe(false);
  });
});

describe('team runs (S5-10)', () => {
  const run = {
    id: id(), workflowId: 'stand-approval', name: 'Одобрение на стенде', revision: 2, phase: 'running', createdAt: now, finishedAt: null,
    step: 'Сводка агента', host: 'agent-1', card: null,
  };
  const totals = { running: 1, waiting: 0, completed: 0, failed: 0, interrupted: 0, cancelled: 0 };
  it('ties the end time to the phase and names the agent machine', () => {
    expect(teamRun.safeParse(run).success).toBe(true);
    expect(teamRun.safeParse({ ...run, phase: 'completed' }).success).toBe(false);
    expect(teamRun.safeParse({ ...run, phase: 'completed', finishedAt: now }).success).toBe(true);
    expect(teamRun.safeParse({ ...run, host: 'Agent 1' }).success).toBe(false);
    expect(teamRun.safeParse({ ...run, location: 'team' }).success).toBe(false);
  });
  it('keeps slot usage within the total and bounds the list', () => {
    const overview = { server: id(), checkedAt: now, engine: { workers: 1, slots: { busy: 1, total: 2 } },
      agents: { hosts: 1, online: 1, slots: { busy: 1, total: 2 } }, runs: [run], totals };
    expect(teamOverview.safeParse(overview).success).toBe(true);
    expect(teamOverview.safeParse({ ...overview, engine: null, agents: null, runs: [] }).success).toBe(true);
    expect(teamOverview.safeParse({ ...overview, engine: { workers: 1, slots: { busy: 3, total: 2 } } }).success).toBe(false);
    expect(teamOverview.safeParse({ ...overview, agents: { hosts: 1, online: 2, slots: { busy: 0, total: 2 } } }).success).toBe(false);
    expect(teamOverview.safeParse({ ...overview, runs: Array.from({ length: 101 }, () => run) }).success).toBe(false);
  });
  it('asks for runs with the device token and reads the server capacity from its configuration', () => {
    const request = { type: 'team.runs', id: id(), server: 'https://127.0.0.1:8788/', ca: null, token: 'flt_' + 'a'.repeat(43) };
    expect(teamWorkerRequest.safeParse(request).success).toBe(true);
    expect(teamWorkerRequest.safeParse({ ...request, token: undefined }).success).toBe(false);
  });
});

describe('desktop transport to the team core (S5-09)', () => {
  const ca = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\n-----END CERTIFICATE-----\n';
  const base = { id: id(), server: 'https://127.0.0.1:8788/', ca, token: 'flt_' + 'a'.repeat(43) };
  it('sends the device token only with device calls and only certificates as the extra authority', () => {
    expect(teamWorkerRequest.safeParse({ type: 'team.me', ...base }).success).toBe(true);
    expect(teamWorkerRequest.safeParse({ type: 'team.me', ...base, ca: null }).success).toBe(true);
    expect(teamWorkerRequest.safeParse({ type: 'team.me', ...base, ca: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n' }).success).toBe(false);
    expect(teamWorkerRequest.safeParse({ type: 'team.me', ...base, server: 'http://127.0.0.1:8788/' }).success).toBe(false);
    expect(teamWorkerRequest.safeParse({ type: 'team.inbox', ...base, after: 0, waitSeconds: 30 }).success).toBe(false);
    expect(teamWorkerRequest.safeParse({ type: 'team.publication', ...base, workflowId: '../etc' }).success).toBe(false);
    // S5-15: relay events through the core name no consumer and no relay token: the device token decides.
    const pull = { protocol: 1, after: 0, limit: 50, waitSeconds: 25 };
    expect(teamWorkerRequest.safeParse({ type: 'team.relay.pull', ...base, pull }).success).toBe(true);
    expect(teamWorkerRequest.safeParse({ type: 'team.relay.pull', ...base, pull: { ...pull, consumer: 'team-core' } }).success).toBe(false);
    expect(teamWorkerRequest.safeParse({ type: 'team.relay.pull', ...base, pull: { ...pull, waitSeconds: 30 } }).success).toBe(false);
    expect(teamWorkerRequest.safeParse({ type: 'team.relay.ack', ...base, ack: { protocol: 1, through: 0 } }).success).toBe(false);
    expect(teamWorkerRequest.safeParse({ type: 'team.relay.ack', ...base, ack: { protocol: 1, through: 3 } }).success).toBe(true);
    const anonymous = { id: base.id, server: base.server, ca };
    expect(teamWorkerRequest.safeParse({ type: 'team.enroll', ...anonymous, enroll: { protocol: 1, code: 'ABCD-EFGH-JKMN-PQRS',
      device: 'MacBook', platform: 'darwin', appVersion: '0.5.0' } }).success).toBe(true);
  });
  it('shows the renderer whether the desktop is enrolled, never the token', () => {
    const status = { state: 'solo', server: null, user: null, checkedAt: null, version: null, engine: null, agents: null };
    expect(deploymentView.safeParse({ mode: 'solo', server: null, enrolled: false, status, problem: null }).success).toBe(true);
    expect(deploymentView.safeParse({ mode: 'solo', server: null, enrolled: false, status, problem: null, token: base.token }).success).toBe(false);
    expect(teamEnrollInput.safeParse({ server: 'https://127.0.0.1:8788/', code: 'ABCD-EFGH-JKMN-PQRS' }).success).toBe(true);
    expect(teamEnrollInput.safeParse({ server: 'https://127.0.0.1:8788/', code: 'abcd' }).success).toBe(false);
  });
});
