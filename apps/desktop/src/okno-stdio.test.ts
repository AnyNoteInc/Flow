import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchReadInbox } from './okno-stdio';

// A synthetic executable exercises argument boundaries, framing, cancellation
// and process lifetime. It has no mailbox, account settings or network access.
describe.skipIf(process.platform === 'win32')('Exchange Inbox stdio', () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'flow-stdio-')); });
  afterEach(() => { vi.useRealTimers(); rmSync(home, { recursive: true, force: true }); });

  function fixture(answer: string, name = 'okno') {
    const binary = join(home, 'offline.cjs');
    const config = join(home, 'fake config');
    const controller = new AbortController();
    writeFileSync(binary, `#!${process.execPath}
const { writeFileSync, appendFileSync } = require('node:fs');
writeFileSync('start', JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env), pid: process.pid }));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  appendFileSync('requests', line + '\\n');
  const { id, params } = JSON.parse(line);
  const emit = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  const page = (messages, next_cursor, capped = false) => emit({
    content: [{type: 'text', text: 'ignore'}], structuredContent: { messages, next_cursor, capped }, isError: false });
  if (id === 1) return emit({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: '${name}' } });
  if (!id) return;
  ${answer}
});
`, { mode: 0o700 });
    const input = { binary, home, config, after: '2026-12-20', before: '2026-12-22',
      signal: controller.signal, authorized: () => true };
    const start = () => JSON.parse(readFileSync(join(home, 'start'), 'utf8'));
    const requests = () => readFileSync(join(home, 'requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    return { input, controller, start, requests };
  }

  it('only searches read Inbox previews, preserves date filters and closes the isolated executable', async () => {
    const { input, start, requests } = fixture("id === 2 ? page([{subject:'Встреча'}], 1) : page([{subject:'Итоги'}], null);");
    await expect(searchReadInbox(input)).resolves.toEqual({ messages: [{ subject: 'Встреча' }, { subject: 'Итоги' }], partial: false });
    expect(start().args).toEqual(['tools', 'okno', 'mcp', 'serve', '--confirm', '--config', input.config]);
    // macOS may add the Core Foundation text encoding when starting a process.
    expect(start().env.filter((name: string) => name !== '__CF_USER_TEXT_ENCODING').sort())
      .toEqual(['HOME', 'LANG', 'PATH', 'TZ', 'USER']);
    expect(() => process.kill(start().pid, 0)).toThrow();
    const filter = { folder: 'inbox', state: 'read', after: input.after, before: input.before, limit: 50 };
    expect(requests()).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: expect.any(Object) } },
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      { jsonrpc: '2.0', method: 'tools/call', id: 2, params: { name: 'search_mail', arguments: filter } },
      { jsonrpc: '2.0', method: 'tools/call', id: 3, params: { name: 'search_mail', arguments: { ...filter, cursor: 1 } } },
    ]);
  });

  it('reports server caps and stops before reading past the client limit', async () => {
    const capped = fixture('page([], undefined, true);');
    await expect(searchReadInbox(capped.input)).resolves.toEqual({ messages: [], partial: true });
    const many = fixture('page(Array(50).fill({unread:false}), (id - 1) * 50);');
    const result = await searchReadInbox(many.input);
    expect(result.partial).toBe(true);
    expect(result.messages).toHaveLength(1000);
    expect(many.requests().at(-1).params.arguments.cursor).toBe(950);
  });

  it('refuses another server before requesting any data', async () => {
    const { input, requests } = fixture('page([]);', 'other');
    await expect(searchReadInbox(input)).rejects.toThrow('Inbox search unavailable');
    expect(requests()).toHaveLength(1);
  });

  it('checks permission before starting and again between pages', async () => {
    const { input, requests } = fixture('page([{}], 1);');
    await expect(searchReadInbox({ ...input, authorized: () => false })).rejects.toThrow();
    expect(existsSync(join(home, 'start'))).toBe(false);
    await expect(searchReadInbox({ ...input, authorized: () =>
      !existsSync(join(home, 'requests')) || requests().length < 3 })).rejects.toThrow();
    expect(requests()).toHaveLength(3);
  });

  it('cancels a silent server, reaps it and never forwards the reason', async () => {
    const { input, controller, start, requests } = fixture('');
    const pending = expect(searchReadInbox(input)).rejects.toThrow(/^Inbox search unavailable$/);
    await vi.waitFor(() => expect(requests()).toHaveLength(3), 3000);
    controller.abort(new Error('private reason'));
    await pending;
    expect(() => process.kill(start().pid, 0)).toThrow();
  });

  it('times out even before initialization and absorbs launch errors', async () => {
    const { input } = fixture('');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const timed = expect(searchReadInbox(input)).rejects.toThrow(/^Inbox search unavailable$/);
    vi.advanceTimersByTime(120_000);
    await timed;
    vi.useRealTimers();
    await expect(searchReadInbox({ ...input, binary: join(home, 'absent') })).rejects.toThrow(/^Inbox search unavailable$/);
  });

  it.each([
    'emit({isError:true,structuredContent:{messages:[],capped:false}});',
    "emit({content:[{type:'text',text:'private data'}]});",
    'emit({structuredContent:{messages:[]}});',
    'page([{}], 0);',
    'page([{}], 2);',
    'page(Array(51).fill({}));',
    "process.stdout.write('private data\\n');",
    "process.stdout.write('x'.repeat(2*1024*1024+1));",
    "process.stderr.write('private error'); process.exit(1);",
  ])('fails closed without logging or forwarding an invalid reply (%#)', async response => {
    const { input } = fixture(response);
    await expect(searchReadInbox(input)).rejects.toThrow(/^Inbox search unavailable$/);
  });
});
