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

const code = '@@ -1 +1 @@\n-old()\n+secretSource()';
const fenced = '~~~\nsecretSource()\n~~~\nИтог';
it.each([
  ['after a heading', 'Найдено: ' + JSON.stringify({ body: code })],
  ['formatted after a heading', 'Найдено:\n' + JSON.stringify({ list: [{ body: code }] }, null, 2)],
  ['formatted inside a string', JSON.stringify({ r: 'Найдено:\n' + JSON.stringify({ body: code }, null, 2) })],
  ['cut off', JSON.stringify({ body: code + '\nend' }).slice(0, -3)],
  ['after a byte order mark', '\uFEFF' + JSON.stringify({ body: code })],
  ['in an event stream', 'data: ' + JSON.stringify({ body: code })],
  ['after another document', '{"id":1}' + JSON.stringify({ body: code })],
  ['after a stray quotation mark', 'Экран 5" и " ' + JSON.stringify({ body: code })],
  ['as indented source that is valid JSON', JSON.stringify({ body: '    {"run":"secretSource()"}' })],
])('removes code at the start of a value %s', (_, text) => {
  expect(read(text).untrustedText).toContain('код скрыт');
  expect(read(text).untrustedText).not.toContain('secretSource');
});

it('keeps the text after a fence and the hunk of a diff that spans parts', () => {
  expect(read('Найдено: ' + JSON.stringify({ body: fenced })).untrustedText)
    .toBe('Найдено: {"body":"[код скрыт: репозиторий не покидает периметр]\\nИтог"}');
  expect(read('diff --git a/x b/x', ' "secretSource()"', '+secretSource()').untrustedText).not.toContain('secretSource');
});

it.each([
  '{"line":"{\\"nano\\":1735128000123456789,\\"x\\":1.0,\\"x\\":1e400}"}',
  '{"id":9007199254740993123}\n{"id":9007199254740993125}',
  '{"arr":"[1.0, 2]","wiki":"[ 1 ]"}',
  JSON.stringify({ pattern: '(\\r\\n|\\n1|2)\\t{2}', path: 'C:\\new\\table\\bin' }),
  JSON.stringify({ art: '\\'.repeat(100) + ' конец' }),
  JSON.stringify({ expr: 'sum(rate(http_requests_total{status=~"500|502|503"}[5m]))' }),
  '{app="api"} | json | status=~"500|503"', 'Лимиты "30 | 60 | 90" секунд', 'Файлы "\\temp\\a;b"',
  JSON.stringify({ body: 'Intro\nAuthorization\n=============\nUsers sign in with SSO.' }),
])('returns a result without code byte for byte (%#)', text => {
  expect(read(text).untrustedText).toBe(text);
});

it('changes only the string with code', () => {
  const text = 'Журнал C:\\new\\table, запрос {"n":12345678901234567890,"sql":"a\\n\\treturn x;\\nb"} конец';
  expect(read(text).untrustedText).toBe(text.replace('\\treturn x;', '[код скрыт: репозиторий не покидает периметр]'));
  expect(read('{"`a`":1,"`b`":2}').untrustedText).toBe('{"[код скрыт]":1,"[код скрыт]":2}');
});

it.each([
  'x' + '`'.repeat(200_000) + 'a', 'x' + '\\u0060'.repeat(100_000) + 'a', ' '.repeat(400_000) + 'x', '['.repeat(300_000),
  JSON.stringify({ a: 'cookie' + '\n'.repeat(200_000) + 'x' }), 'cookie' + ' '.repeat(400_000) + 'x', '"'.repeat(400_000),
])('reads a large unusual answer in linear time (%#)', text => {
  const start = performance.now();
  try { read(text); } catch { /* A refusal is fine, a blocked process is not. */ }
  expect(performance.now() - start).toBeLessThan(3000);
});

it.each([
  '    cur.execute("SELECT `{}` FROM secretSource".format(name))', '    secretSource("a\\n\\treturn x;")',
  'Вызов `foo``secretSource()` готов', 'SQL `SELECT ``secretSource`` FROM t`',
])('hides a line or a span of code whatever its strings contain (%#)', line => {
  for (const text of ['Начало\n' + line + '\nКонец', JSON.stringify({ body: 'Начало\n' + line + '\nКонец' })])
    expect(read(text).untrustedText).not.toContain('secretSource');
});

it('cleans every document of an answer with several parts or lines', () => {
  const lines = [JSON.stringify(['    return secretSource();']), '{"id":1}'];
  for (const parts of [lines, [lines.join('\n')], [JSON.stringify([['12 | secretSource()']], null, 2), 'Итог'], [JSON.stringify({ r: lines.join('\n') })]])
    expect(read(...parts).untrustedText).not.toContain('secretSource');
});

it('fits an answer with escaped letters into the limit', () => {
  const issues = Array.from({ length: 30 }, (_, key) => ({ key, text: 'Описание «задачи» '.repeat(20) }));
  const text = JSON.stringify(issues).replace(/[^\0-\x7f]/g, letter => '\\u' + letter.charCodeAt(0).toString(16).padStart(4, '0'));
  const result = read(text);
  expect(result.truncated).toBe(false);
  expect(result.untrustedText).toBe(JSON.stringify(issues));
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
