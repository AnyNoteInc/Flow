import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  events, ipcFailure, ipcReplySchema, requests,
  type AuthStatus, type ConfigReport, type FlowApi, type FlowEvents, type RequestArgs,
} from '../src/index.js';

describe('renderer contract', () => {
  it('binds every action with an MCP server to the revision of its file and never takes an address or a command from the window', () => {
    const ref = { path: 'mcp/docs.toml', revision: 1, generation: 1, digest: 'c'.repeat(64) };
    const actions = { 'mcp.connect': {}, 'mcp.disable': {}, 'mcp.remove': {}, 'mcp.authenticate': { action: 'signIn' }, 'mcp.setKey': { value: 'sample-key' } } as const;
    for (const [channel, input] of Object.entries(actions)) {
      const schema = requests[channel as keyof typeof actions].args;
      expect(schema.safeParse([{ ...ref, ...input }]).success).toBe(true);
      for (const patch of [{ url: 'https://example.invalid' }, { command: 'npx' }, { args: [] }, { bearer: 'example' }, { generation: -1 }, { revision: 0 },
        { path: '../flow.db' }, { digest: 'c' }]) expect(schema.safeParse([{ ...ref, ...input, ...patch }]).success).toBe(false);
    }
  });

  it('never returns the value of a key with an MCP server', () => {
    const card = { path: 'mcp/docs.toml', revision: 1, digest: 'c'.repeat(64), name: 'docs', title: 'docs', origin: { kind: 'user' }, transport: 'http',
      target: 'https://example.invalid/mcp', variables: [], keys: [{ label: 'DOCS_TOKEN', saved: true }], signedIn: false, status: 'on', agreed: true,
      tools: [{ name: 'get_issue', wire: 'getIssue', description: 'Reads', access: 'read' }], removed: [], roles: ['chat'], projects: [], workflows: [] };
    const parse = (patch: object) => requests['mcp.list'].result.safeParse({ items: [{ ...card, ...patch }], errors: [] }).success;
    expect(parse({})).toBe(true);
    expect(parse({ keys: [{ label: 'DOCS_TOKEN', saved: true, value: 'sample' }] })).toBe(false);
    expect(parse({ target: 'https://example.invalid/mcp?api_key=sample' })).toBe(false);
    expect(parse({ target: 'npx docs\u202e' })).toBe(false);
  });

  it('derives method types, including nested namespaces, from the wire schemas', () => {
    expectTypeOf<FlowApi['auth']['status']>().toEqualTypeOf<() => Promise<AuthStatus>>();
    expectTypeOf<FlowApi['config']['report']>().toEqualTypeOf<() => Promise<ConfigReport>>();
    expectTypeOf<FlowApi['config']['openFolder']>().toEqualTypeOf<() => Promise<void>>();
    expectTypeOf<FlowApi['memory']['codex']['setForThread']>()
      .toEqualTypeOf<(threadId: string, enabled: boolean) => Promise<void>>();
    expectTypeOf<FlowEvents['config.changed']>().toEqualTypeOf<ConfigReport>();
    expectTypeOf<[]>().toExtend<RequestArgs<'inbox.list'>>();
  });

  it('accepts zero arguments, optional filters and commands with multiple arguments', () => {
    expect(requests['auth.status'].args.safeParse([]).success).toBe(true);
    expect(requests['auth.status'].args.safeParse([null]).success).toBe(false);
    expect(requests['inbox.list'].args.safeParse([]).success).toBe(true);
    expect(requests['logs.list'].args.safeParse([{ kind: 'session' }]).success).toBe(true);
    expect(requests['memory.codex.setForThread'].args.safeParse(['thread', false]).success).toBe(true);
    expect(requests['memory.codex.setForThread'].args.safeParse(['thread']).success).toBe(false);
  });

  it('bounds filters, scoped log identifiers and paging cursors', () => {
    const args = requests['logs.query'].args;
    const key = crypto.randomUUID();
    expect(args.safeParse([{ source: key, kind: 'run', thread: key, emitter: 'codex-host', cursor: '4', cursorSession: key }]).success).toBe(true);
    for (const filter of [{ kind: 'folder' }, { run: '../flow.db' }, { thread: 'main' },
      { text: 'a'.repeat(513) }, { cursor: '../1' }, { cursor: '-3' }, { cursor: '1.5' }, { cursor: '1e3' },
      { cursor: '9007199254740992' }, { cursor: 'NaN' }, { cursor: '00' }, { path: 'private' }]) {
      expect(args.safeParse([{ source: 'current', ...filter }]).success).toBe(false);
    }
  });

  it('does not pass credentials through authentication or settings', () => {
    const args = requests['auth.signIn'].args;
    expect(args.safeParse([{ method: 'apiKey' }]).success).toBe(true);
    expect(args.safeParse([{ method: 'apiKey', key: 'unwanted' }]).success).toBe(false);
    expect(requests['auth.status'].result.safeParse({
      available: true, method: 'chatgpt', token: 'unwanted',
    }).success).toBe(false);
    expect(requests['settings.get'].result.safeParse({ apiKey: 'unwanted' }).success).toBe(false);
    expect(events['settings.changed'].safeParse({
      group: 'general', patch: { password: 'unwanted' },
    }).success).toBe(false);
  });

  it('allows only non-empty settings patches matching their group', () => {
    const args = requests['settings.set'].args;
    expect(args.safeParse(['general', { notifications: false }]).success).toBe(true);
    expect(args.safeParse(['codex', { slots: 2 }]).success).toBe(true);
    for (const input of [
      ['data', { logRetentionDays: 3651 }], ['data', { logRetentionDays: 0 }], ['general', {}], ['general', { slots: 2 }], ['codex', { slots: 0 }],
      ['codex', { slots: 1.5 }], ['codex', { apiKey: 'unwanted' }],
      ['general', { theme: 'neon' }], ['unknown', { theme: 'dark' }],
    ]) {
      expect(args.safeParse(input).success).toBe(false);
    }
  });

  it('shares config.report and config.changed validation and rejects private fields', () => {
    const report = {
      loaded: ['AGENTS.md'],
      pending: ['mcp/local.toml'],
      errors: [{ path: 'agents/reviewer.md', line: 2, message: 'Ошибка формата' }],
    };
    expect(requests['config.report'].result.parse(report)).toEqual(report);
    expect(events['config.changed'].parse(report)).toEqual(report);
    expect(events['config.changed'].safeParse({ ...report, secrets: [] }).success).toBe(false);
    expect(events['config.changed'].safeParse({ ...report, errors: ['oops'] }).success).toBe(false);
  });

  it('validates both success and failure envelopes without exposing exception details', () => {
    const schema = ipcReplySchema(requests['config.openFolder'].result);
    expect(schema.safeParse({ ok: true, value: null }).success).toBe(true);
    expect(schema.safeParse({ ok: true, value: 'unexpected' }).success).toBe(false);
    const failure = ipcFailure('FORBIDDEN');
    expect(schema.parse(failure)).toEqual(failure);
    expect(schema.safeParse({ ...failure, stack: 'private' }).success).toBe(false);
    expect(schema.safeParse({
      ok: false, error: { ...failure.error, message: 'private' },
    }).success).toBe(false);
  });
});
