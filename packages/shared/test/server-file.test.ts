import { expect, it } from 'vitest';
import { addressProblem, commandKey, serverFile, serverFileProblem, serverKeys, type ServerDeclaration } from '../src/index.js';

const token = '${secret:service}';
const file = (config: unknown) => ({ mcp_servers: { test: config } });
const validate = (config: unknown) => serverFile.safeParse(file(config)).success;
const problem = (config: unknown) => serverFileProblem(file(config));

it('rejects cleartext, URL credentials, fragments and credential-like query fields in MCP endpoints', () => {
  for (const url of [
    'http://example.invalid', 'http://127.0.0.2/mcp', 'http://localhost.example.invalid/mcp', 'https://example.invalid#access_token=plain',
    'https://example.invalid/#', 'https://example.invalid?api-key=plain', 'https://example.invalid?API%2DKEY=plain',
    'https://example.invalid?access-key=plain', 'https://example.invalid?x-flow-node=plain',
    'https://example.invalid?signature=plain', 'https://user:p@ssword@example.invalid/',
    'https://example.invalid/path/glpat-synthetic000000000', 'https://example.invalid?arg=sk-example00000000',
    'https://example.invalid/mcp\u202e', 'file:///etc/hosts', 'https:///mcp', 'https://example.invalid/m cp',
  ]) {
    expect(validate({ url, flow: { token } })).toBe(false);
    expect(validate({ url })).toBe(false);
    expect(addressProblem(url)).toMatch(/адрес/i);
  }
  expect(validate({ url: 'https://example.invalid/mcp?version=2', flow: { token } })).toBe(true);
});

it('takes an address of the company network, and http only for this computer', () => {
  for (const url of ['https://10.1.2.3/mcp', 'https://mcp.company.local:8443/jira', 'http://127.0.0.1:3000/mcp', 'http://localhost:3000/mcp', 'http://[::1]:3000/mcp'])
    expect(problem({ url })).toBeUndefined();
  expect(problem({ url: 'http://10.1.2.3/mcp' })).toContain('http://');
});

it('accepts exact vault references only for sensitive environment variables, including suffixed names', () => {
  for (const key of ['PGPASSWORD', 'MYSQL_PWD', 'REDIS_URL', 'MONGO_URI', 'API_KEY_PROD', 'GITHUB_TOKEN_1',
    'SECRET', 'DOCS_KEY', 'KEY', 'linearKey', 'GITLAB_PAT', 'PG_URL', 'MONGO_URL', 'TEST_ACCESS-KEY', 'SERVICE_URI', 'CREDENTIALS_BACKUP', 'COOKIE', 'X-FLOW-PROOF', 'X_FLOW_ENGINE']) {
    expect(validate({ command: 'test', env: { [key]: 'plaintext' } })).toBe(false);
    expect(validate({ command: 'test', env: { [key]: token + 'more' } })).toBe(false);
    expect(validate({ command: 'test', env: { [key]: token } })).toBe(true);
  }
  expect(validate({ command: 'test', env: { MAX_MCP_OUTPUT_TOKENS: '25000' } })).toBe(true);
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

it('does not take a flag, a count or a variable of the program for a key', () => {
  for (const args of [['--max-tokens', '4000'], ['--max-tokens=4000'], ['--token-file', '/run/service'], ['--no-token', '--verbose'], ['--token'],
    ['--secret-scanning', 'true'], ['--key', './server.pem'], ['mcp-remote', 'https://example.invalid/sse', '--header', 'Authorization: Bearer ${AUTH_TOKEN}'],
    ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'ghcr.io/github/github-mcp-server']]) expect(commandKey(args), args.join(' ')).toBe(false);
  for (const args of [['--api-key=plain'], ['--key', 'plain'], ['--password', 'plain'], ['--header', 'Authorization: Bearer abcdef'], ['${secret:name}', '--token', 'x']])
    expect(commandKey(args), args.join(' ')).toBe(true);
});

it('takes a copied Codex block as it is and names what it cannot take', () => {
  expect(problem({
    command: 'npx', args: ['-y', '@company/mcp-postgres'], env: { PG_URL: '${secret:pg-readonly}' }, env_vars: ['PG_TOKEN', { name: 'HOME', source: 'local' }], cwd: '/srv/tools',
    startup_timeout_sec: 20, startup_timeout_ms: 20_000, tool_timeout_sec: 60, enabled: true, required: false, supports_parallel_tool_calls: true,
    enabled_tools: ['query'], disabled_tools: ['drop'], default_tools_approval_mode: 'prompt', tools: { query: { approval_mode: 'approve' } },
  })).toBeUndefined();
  expect(problem({ url: 'https://example.invalid/mcp', bearer_token_env_var: 'DOCS_TOKEN', http_headers: { 'X-Region': 'eu', 'X-Api-Key': token },
    env_http_headers: { 'X-Team': 'DOCS_TEAM' }, scopes: ['read'], oauth_resource: 'https://example.invalid' })).toBeUndefined();
  expect(problem({ url: 'https://example.invalid/mcp', http_headers: { Authorization: 'Bearer ' + token } })).toBeUndefined();
  expect(problem({ url: 'https://example.invalid/mcp', http_headers_helper: { command: 'print-key' } })).toBe('Параметр «http_headers_helper» не поддерживается.');
  expect(problem({ url: 'https://example.invalid/mcp', http_headers: { Authorization: 'Bearer abcdef' } })).toContain('записан ключ');
  expect(problem({ url: 'https://example.invalid/mcp', http_headers: { 'X-Api-Key': 'abcdef' } })).toContain('«X-Api-Key»');
  expect(problem({ url: 'https://example.invalid/mcp', http_headers: { Host: 'other.invalid' } })).toContain('Служебные заголовки');
  expect(problem({ url: 'https://example.invalid/mcp', bearer_token_env_var: 'A', http_headers: { authorization: token } })).toContain('дважды');
  expect(problem({ command: 'npx', url: 'https://example.invalid/mcp' })).toContain('либо');
  expect(problem({ command: 'npx', cwd: 'tools' })).toContain('cwd');
  expect(problem({ command: 'npx', env: { API_KEY: 'abcdef' } })).toContain('«API_KEY»');
  expect(problem({ command: 'npx', args: ['--safe\u202etxt'] })).toContain('невидимые');
  expect(problem({ command: 'npx', args: ['a'.repeat(1500), 'b'.repeat(600)] })).toContain('слишком длинная');
  expect(problem({ command: 'npx', args: 'text' })).toBe('Проверьте параметр «args» этого сервера.');
  expect(serverFileProblem({ mcp_servers: {} })).toContain('[mcp_servers.имя]');
  // The value never appears in the reason.
  expect(problem({ command: 'npx', env: { API_KEY: 'private-value-1' } })).not.toContain('private-value-1');
});

it('keeps the files of earlier versions valid', () => {
  expect(problem({ url: 'https://example.invalid/jira', enabled: false, flow: { header: 'x-litellm-api-key', header_scheme: 'bearer', token } })).toBeUndefined();
  expect(problem({ url: 'https://example.invalid/jira', flow: { header: 'x-litellm-api-key', token } })).toContain('flow');
  expect(problem({ command: 'codex-app', cwd: '.', flow: { desktop_only: true } })).toBeUndefined();
  expect(problem({ command: 'codex-app', cwd: '.' })).toContain('cwd');
});

it('lists the names of the keys a server needs without the variables every program gets', () => {
  const keys = (value: unknown) => serverKeys(value as ServerDeclaration);
  expect(keys({ command: 'a', env: { A: '${secret:one}', B: 'plain', C: '${secret:one}' }, env_vars: ['PATH', 'TWO', { name: 'HOME' }] })).toEqual(['one', 'TWO']);
  expect(keys({ url: 'https://example.invalid', bearer_token_env_var: 'A', http_headers: { X: 'Token ${secret:b}', Y: 'plain' }, env_http_headers: { Z: 'C' } })).toEqual(['A', 'b', 'C']);
  expect(keys({ url: 'https://example.invalid', flow: { token: '${secret:jira}' } })).toEqual(['jira']);
});
