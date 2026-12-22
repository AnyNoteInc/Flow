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

const read = (...parts: string[]) =>
  readResult({ content: parts.map(text => ({ type: 'text', text })) }, createRedactor().containsSecret);
const inner = { id: 7, client_secret: 'example-value' };
const wrapped = (value: unknown, times: number): string =>
  times ? wrapped(JSON.stringify({ result: value }), times - 1) : String(value);

it.each([
  ['a nested document', JSON.stringify({ result: JSON.stringify(inner) })],
  ['a document nested twice', JSON.stringify({ result: JSON.stringify({ data: JSON.stringify(inner) }) })],
  ['a quoted document', JSON.stringify(JSON.stringify(inner))],
  ['a document after a heading', 'Найдено:\n' + JSON.stringify({ result: JSON.stringify(inner) })],
  ['JSON lines', [{ id: 1 }, { result: JSON.stringify(inner) }].map(value => JSON.stringify(value)).join('\n')],
  ['an escaped quotation mark', '{"result":"{\\u0022client_secret\\u0022:\\u0022example-value\\u0022}"}'],
  ['a property name', JSON.stringify({ [JSON.stringify(inner)]: 1 })],
])('rejects a credential in %s, as it does in a plain document', (_, text) => {
  expect(() => read(JSON.stringify(inner))).toThrow();
  expect(() => read(text)).toThrow();
});

const diff = 'Описание\ndiff --git a/test b/test\n+secretSource()\nИтог';
it.each([
  ['a nested document', JSON.stringify({ result: JSON.stringify({ body: diff }) })],
  ['a document nested twice', JSON.stringify({ result: JSON.stringify({ data: JSON.stringify({ body: diff }) }) })],
  ['a document after a heading', 'Найдено:\n' + JSON.stringify({ body: diff })],
  ['a document on the line of a heading', 'Найдено: ' + JSON.stringify({ body: diff })],
  ['JSON lines', [{ id: 1 }, { body: diff }].map(value => JSON.stringify(value)).join('\n')],
  ['a property name', JSON.stringify({ [diff]: 1 })],
])('removes only the code from %s', (_, text) => {
  const { untrustedText } = read(text);
  expect(untrustedText).not.toContain('secretSource');
  expect(untrustedText).toMatch(/Описание[\s\S]*код скрыт[\s\S]*Итог/);
});

it('keeps the values around removed code and every nested document readable', () => {
  const page = { body: '# Памятка\n    - пункт', path: 'C:\\temp\\new', pattern: '^\\d+\\s' };
  const text = JSON.stringify({ result: JSON.stringify([page, { body: '~~~\nsecretSource();\n~~~\nДалее', id: 8 }]) });
  const [first, second] = JSON.parse(JSON.parse(read(text).untrustedText).result);
  expect(first).toEqual(page);
  expect(second).toEqual({ body: '[код скрыт: репозиторий не покидает периметр]\nДалее', id: 8 });
});

it('drops a credential together with the code around it', () => {
  const body = 'Пример запроса\n~~~json\n{"client_secret": "example-value"}\n~~~\nОтвет';
  const result = read(JSON.stringify({ result: JSON.stringify({ body }) }));
  expect(result.untrustedText).toMatch(/Пример запроса[\s\S]*Ответ/);
  expect(result.untrustedText).not.toContain('example-value');
});

it('refuses text that is nested too deeply to inspect', () => {
  expect(read(wrapped('Текст', 3)).untrustedText).toContain('Текст');
  expect(() => read(wrapped('Текст', 9))).toThrow();
  expect(() => read('Найдено: ' + wrapped('Текст', 9))).toThrow();
});

it('leaves ordinary text with backslashes as it is', () => {
  const text = 'Папка C:\\new\\table, выражение \\d+\\n и "цитата"';
  expect(read(text)).toEqual({ untrustedText: text, truncated: false });
});
