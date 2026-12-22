import { expect, it } from 'vitest';
import type { ServerSource } from '@flow/config';
import { createRedactor } from '@flow/logging';
import { liveInventory, readArguments, readResult } from './mcp-reads';

const entry: ServerSource = { name: 'jira', path: 'mcp/jira.toml', origin: { kind: 'user' }, fingerprint: 'b'.repeat(64),
  value: { url: 'https://proxy.invalid/jira', flow: { ask: ['get_issue'] }, disabled_tools: ['jira_list_versions'] } };
const example = { inputSchema: { type: 'object', properties: { query: { type: 'string' } } } };
it('offers only explicitly known reads and drops hints, examples, mutations and restricted tools', () => {
  const found = liveInventory(entry, [
    ...['jira_search', 'jira_get_issue', 'jira_list_versions', 'jira_transition_issue', 'jira_search_all', 'get_secrets']
      .map(name => ({ ...example, name, description: 'do something else', annotations: { readOnlyHint: true } })),
    { ...example, name: 'jira_get_workflow', annotations: { destructiveHint: true } },
    { ...example, name: 'jira_get_issue_history', annotations: { readOnlyHint: false } },
  ]);
  expect([...found]).toEqual([['search', { name: 'jira_search', parameters: { query: 'string' }, required: [] }]]);
  expect(() => liveInventory(entry, [{ ...example, name: 'jira_search' }, { ...example, name: 'search' }])).toThrow();
});
it('does not expose mail content or mutation through a general-purpose calendar tool', () => {
  const found = liveInventory({ ...entry, name: 'okno' }, ['check_connection','search_mail','get_mail','send_mail','cancel_event']
    .map(name => ({ ...example, name })));
  expect([...found.keys()]).toEqual(['check_connection']);
});
it('excludes sensitive inputs and nested transport overrides', () => {
  for (const payload of [{ headers: {} }, { args: { api_key: 'example' } }, { outputFile: 'test' }, { token: 'example' }])
    expect(() => readArguments(payload)).toThrow();
});
it('removes fenced code and JSON-escaped diffs before returning text to a thread', () => {
  const value = readResult({ content: [
    { type: 'text', text: 'Intro\n~~~ts\nsecretSource();\n~~~' },
    { type: 'text', text: JSON.stringify({ nested: ['OK\ndiff --git a/test b/test\n+secretSource()'] }) },
    ...['~~~ts', 'secretSource()', '~~~'].map(text => ({ type: 'text', text })),
    { type: 'image', data: 'ignoredImage' },
  ] }, () => false);
  expect(value.untrustedText).toContain('Intro');
  expect(value.untrustedText).not.toMatch(/secretSource|ignoredImage/);
  expect(() => readResult({ content: [{ type: 'text', text: 'example' }] }, () => true)).toThrow();
});

const cookieAdvice = 'Защита cookies: Устанавливайте флаги HttpOnly и Secure.';
function readPage(body: string) {
  const text = JSON.stringify({ id: '123', title: 'Памятка', body });
  return readResult({ content: [{ type: 'text', text }] }, createRedactor().containsSecret);
}

it('keeps a full Confluence page with cookie guidance from the first line to the last', () => {
  const body = ['# Начало', cookieAdvice, 'Учебный пример. '.repeat(1000), 'Конец страницы'].join('\n');
  const result = readPage(body);
  expect(result.truncated).toBe(false);
  expect(JSON.parse(result.untrustedText).body).toBe(body);
  expect(createRedactor().containsSecret(JSON.stringify(result))).toBe(false);
});

it.each(['Cookie: sid=example', 'Set-Cookie: sid=example; Secure', 'cookies: sid=example', 'password=example'])(
  'still rejects a Confluence page with %s next to cookie guidance', field => {
    expect(() => readPage(cookieAdvice + ' ' + field)).toThrow();
  });

it('keeps the original wire command of a proxy-prefixed read', () => {
  const list = liveInventory(entry, ['jira-get_issue', 'jira-list_versions', 'jira-search', 'jira-add_comment']
    .map(name => ({ ...example, name })));
  expect([...list.keys()]).toEqual(['search']);
  expect(list.get('search')?.name).toBe('jira-search');
});

it('applies restrictions to every spelling but never widens the enabled list', () => {
  const scoped = { ...entry, value: { ...entry.value, disabled_tools: ['jira-get_issue'],
    flow: { ask: ['jira-list_versions'] }, enabled_tools: ['jira_get_issue', 'jira_list_versions', 'jira_search'] } };
  const reads = ['jira_get_issue', 'jira_list_versions', 'jira-search'].map(name => ({ ...example, name }));
  expect(liveInventory(scoped, reads).size).toBe(0);
});
