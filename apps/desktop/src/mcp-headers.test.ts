import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { headerSecret, type ServerSource } from '@flow/config';
import { createRedactor } from '@flow/logging';
import { memoryVault } from './secrets';
import { importHeader, mcpHeader } from './mcp-headers';

let root: string;
const url = 'https://proxy.example.invalid/mcp/jira';
const source: ServerSource = { name: 'jira', path: 'mcp/jira.toml', origin: { kind: 'user' }, fingerprint: 'b'.repeat(64),
  value: { url, flow: { token: headerSecret('jira', url, 'raw'), header: 'x-litellm-api-key', header_scheme: 'raw' } } };
function configure(header: string, extra = {}) {
  const jira = { url, headers: { 'x-litellm-api-key': header }, ...extra };
  writeFileSync(join(root, 'opencode.json'), JSON.stringify({ mcp: { servers: { jira } } }), { mode: 0o600 });
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'flow-credential-rehearsal-')));
  mkdirSync(join(root, 'secrets'));
  configure('{file:secrets/perry-mcp.key}');
});
afterEach(() => rmSync(root, { force: true, recursive: true }));

it('resolves a reviewed destination only through the vault and isolates different owners', async () => {
  const redactor = createRedactor();
  const vault = memoryVault(key => key.startsWith('live-mcp.'), redactor);
  const get = (user: string, discover = false) => mcpHeader(source, user, vault, discover, () => {}, root);
  const file = join(root, 'secrets/perry-mcp.key');
  writeFileSync(file, 'fixture-one', { mode: 0o600 });
  await expect(get('one', true)).resolves.toBe('fixture-one');
  await expect(get('two')).rejects.toThrow();
  writeFileSync(file, 'fixture-two');
  await expect(get('two', true)).resolves.toBe('fixture-two');
  rmSync(file);
  await expect(get('one')).resolves.toBe('fixture-one');
  expect(redactor.containsSecret('fixture-one')).toBe(true);
});

it.each([{ enabled: false }, { disabled: true }, { url: url + '/new' }])('refuses changed or disabled sources %j', extra => {
  writeFileSync(join(root, 'secrets/perry-mcp.key'), 'example', { mode: 0o600 });
  configure('{file:secrets/perry-mcp.key}', extra);
  expect(() => importHeader(source, root)).toThrow();
});

it('refuses arbitrary expansion, symlinks, broad permissions and header injection', () => {
  const path = join(root, 'secrets/perry-mcp.key');
  const other = join(root, 'other');
  writeFileSync(other, 'example', { mode: 0o600 });
  symlinkSync(other, path);
  expect(() => importHeader(source, root)).toThrow();
  rmSync(path);
  writeFileSync(path, 'example');
  chmodSync(path, 0o644);
  expect(() => importHeader(source, root)).toThrow();
  chmodSync(path, 0o600);
  writeFileSync(path, 'example\nanother');
  expect(() => importHeader(source, root)).toThrow();
  for (const header of ['{env:HOME}', '{file:other}', '{file:secrets/perry-opencode.key}', 'example']) {
    configure(header);
    expect(() => importHeader(source, root)).toThrow();
  }
})
