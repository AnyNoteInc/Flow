import { expect, it } from 'vitest';
import { serverFile } from '../src/files.js';

const token = '${secret:service}';
const validate = (config: unknown) => serverFile.safeParse({ mcp_servers: { test: config } }).success;

it('rejects cleartext, URL credentials, fragments and credential-like query fields in MCP endpoints', () => {
  for (const url of [
    'http://example.invalid', 'http://127.0.0.1', 'https://example.invalid#access_token=plain',
    'https://example.invalid/#', 'https://example.invalid?api-key=plain', 'https://example.invalid?API%2DKEY=plain',
    'https://example.invalid?access-key=plain', 'https://example.invalid?x-flow-node=plain',
    'https://example.invalid?signature=plain', 'https://user:p@ssword@example.invalid/',
    'https://example.invalid/path/glpat-synthetic000000000', 'https://example.invalid?arg=sk-example00000000',
  ]) {
    expect(validate({ url, flow: { token } })).toBe(false);
    expect(validate({ url })).toBe(false);
  }
  expect(validate({ url: 'https://example.invalid/mcp?version=2', flow: { token } })).toBe(true);
});

it('accepts exact vault references only for sensitive environment variables, including suffixed names', () => {
  for (const key of ['PGPASSWORD', 'MYSQL_PWD', 'REDIS_URL', 'MONGO_URI', 'API_KEY_PROD', 'GITHUB_TOKEN_1',
    'SECRET', 'PG_URL', 'MONGO_URL', 'TEST_ACCESS-KEY', 'SERVICE_URI', 'CREDENTIALS_BACKUP', 'COOKIE', 'X-FLOW-PROOF', 'X_FLOW_ENGINE']) {
    expect(validate({ command: 'test', env: { [key]: 'plaintext' } })).toBe(false);
    expect(validate({ command: 'test', env: { [key]: token + 'more' } })).toBe(false);
    expect(validate({ command: 'test', env: { [key]: token } })).toBe(true);
  }
});

it('checks arguments and values even when no key is sensitive', () => {
  for (const value of ['postgres://user:p@ss@example.invalid/db', '--url=https://user@example.invalid/',
    'postgres%3A%2F%2Fuser%3Ap%40example.invalid', 'glpat-synthetic123456789', 'sk-test000000000',
    'ghp_test000000000', 'API_KEY=plain', 'Bearer synthetic0000', 'Basic dTpw,', 'Bearer%20synthetic',
    '--url=https://example.invalid/?password=plain']) {
    expect(validate({ command: 'tool', args: ['--value', value] })).toBe(false);
    expect(validate({ command: 'tool', env: { SOME_VALUE: value } })).toBe(false);
  }
  expect(validate({ command: 'tool', args: ['--token', 'plain'] })).toBe(false);
  expect(validate({ command: 'tool', args: ['--help', '--port=1245', 'https://example.invalid/mcp'],
    env: { LANG: 'ru', FOLDER: 'tools' } })).toBe(true);
});
