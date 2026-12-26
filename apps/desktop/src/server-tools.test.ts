import { expect, it } from 'vitest';
import { externalToolName, serverMemory, toolAlias } from '@flow/shared';
import { describeTools, serverAlias, toolAliases, toolSchema } from './server-tools';

const sensitive = (text: string) => text.includes('private-data');
const describe = (raw: unknown[], options = {}) => describeTools(raw, { title: 'docs', known: [], sensitive, ...options });
const tool = (name: string, more = {}) => ({ name, inputSchema: { type: 'object' }, ...more });

it('gives every name of a server a short one that Codex takes', () => {
  const long = 'a_very_long_name_of_a_tool_that_goes_on_and_on_and_on';
  const names = ['search', 'getIssue', 'issue.get', 'docs-list_pages', 'docs_read', long, 'workflow_get', 'constructor', '2fa', 'get-issue', 'поиск'];
  const found = toolAliases('docs', names);
  expect(Object.fromEntries([...found].slice(0, 5))).toEqual({ search: 'search', getIssue: 'get_issue', 'issue.get': 'issue_get', 'docs-list_pages': 'list_pages', docs_read: 'read' });
  expect(new Set(found.values()).size).toBe(names.length);
  for (const name of found.values()) expect(externalToolName.safeParse(toolAlias('docs', name)).success, name).toBe(true);
  // `get-issue` comes second, whatever the server lists first tomorrow.
  expect(toolAliases('docs', [...names].reverse(), found)).toEqual(new Map([...names].reverse().map(name => [name, found.get(name)])));
});

it('names servers the same way whatever is written in the file', () => {
  const alias = (title: string, ...taken: string[]) => serverAlias(title, new Set(taken), 'mcp/' + title + '.toml');
  expect(['it_knowledgebase', 'Figma', 'GitHub Enterprise', 'context7'].map(title => alias(title))).toEqual(['it-knowledgebase', 'figma', 'github-enterprise', 'context7']);
  expect(alias('docs', 'docs')).toMatch(/^docs-[0-9a-f]{6}$/);
  expect(alias('Документы')).toMatch(/^server-[0-9a-f]{6}$/);
  expect(alias('flow')).toMatch(/^flow-[0-9a-f]{6}$/);
  expect(alias('a'.repeat(60))).toHaveLength(24);
});

it('reads what a server says about its tools and skips only the broken ones', () => {
  const tools = describe([
    tool('read', { annotations: { readOnlyHint: true }, title: 'Прочитать', description: ' Reads\n a\u200b page ' }), tool('delete', { annotations: { readOnlyHint: true, destructiveHint: true } }),
    tool('write', { annotations: { readOnlyHint: false } }), tool('plain'), null, { name: 5 }, tool('x'.repeat(200)), tool('hid\u202eden'), tool('private-data'), tool('read'),
    { name: 'noschema' }, tool('list', { inputSchema: { type: 'array' } }), tool('leaky', { description: 'private-data' }),
  ]);
  expect(tools.map(({ name, access, unusable }) => [name, access, unusable])).toEqual([['read', 'read', undefined], ['delete', 'write', undefined],
    ['write', 'write', undefined], ['plain', 'unknown', undefined], ['noschema', 'unknown', true], ['list', 'unknown', true], ['leaky', 'unknown', undefined]]);
  expect(tools[0]).toMatchObject({ title: 'Прочитать', about: 'Reads a page' });
  expect(tools.at(-1)!.about).toBe('');
  expect(serverMemory.safeParse({ tools }).success).toBe(true);
});

it('keeps the lists of the file', () => {
  const raw = [tool('getIssue', { annotations: { readOnlyHint: true } }), tool('search', { annotations: { readOnlyHint: true } }), tool('delete')];
  expect(describe(raw, { enabled: ['getIssue', 'search'], disabled: ['search'] }).map(item => item.wire)).toEqual(['getIssue']);
  expect(describe(raw, { ask: ['docs-get-issue'] })[0]).toMatchObject({ access: 'unknown' });
  expect(describe(raw, { disabled: ['docs_getIssue'] }).map(item => item.wire)).toEqual(['search', 'delete']);
});

it('gives the model the real parameters, trimmed and without foreign references', () => {
  expect(toolSchema({ $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'Input', type: 'object', required: ['title'], additionalProperties: false, 'x-extra': 1,
    properties: { title: { type: 'string', description: 'The  title', examples: ['a'] }, page: { $ref: '#/$defs/page' }, other: { $ref: 'https://example.com/schema' },
      token: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null } }, $defs: { page: { type: 'integer', minimum: 1 } } }, sensitive))
    .toEqual({ type: 'object', required: ['title'], additionalProperties: false, properties: { title: { type: 'string', description: 'The title' },
      page: { $ref: '#/$defs/page' }, other: {}, token: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null } }, $defs: { page: { type: 'integer', minimum: 1 } } });
  expect(toolSchema({}, sensitive)).toEqual({ type: 'object' });
  const many = (count: number, about: string) => ({ type: 'object', properties: Object.fromEntries(Array.from({ length: count }, (_, index) => ['field' + index, { type: 'string', description: about }])) });
  const short = toolSchema(many(100, 'word '.repeat(80)), sensitive)!;
  expect(JSON.stringify(short).length).toBeLessThan(16 * 1024);
  expect(Object.keys(short.properties as object)).toHaveLength(100);
  expect(toolSchema(many(2000, ''), sensitive)).toBeUndefined();
  expect(toolSchema({ type: 'object', properties: { a: { const: 'private-data' } } }, sensitive)).toBeUndefined();
  let deep: object = { type: 'string' };
  for (let level = 0; level < 200; level++) deep = { type: 'object', properties: { next: deep } };
  expect(JSON.stringify(toolSchema(deep, sensitive)).length).toBeLessThan(1000);
});
