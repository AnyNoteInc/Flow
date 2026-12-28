import { expect, it } from 'vitest';
import { commandLine, parseServers, proposedName, splitCommand } from '../src/index.js';

const home = '/Users/sample';
const read = (text: string) => parseServers(text, home);
/** The value, the keys the text held and the name of one accepted server. */
function one(text: string) {
  const { servers, message } = read(text);
  expect(message).toBeUndefined();
  expect(servers).toHaveLength(1);
  const [server] = servers;
  if (!server || 'problem' in server) throw new Error('problem' in server! ? server.problem : 'No server');
  return { name: server.name, value: JSON.parse(JSON.stringify(server.value)) as unknown, given: Object.fromEntries(server.given) };
}

it('takes an address and gives it a short name', () => {
  expect(one(' https://mcp.context7.com/mcp \n')).toEqual({ name: 'context7', value: { url: 'https://mcp.context7.com/mcp' }, given: {} });
  expect(one('http://127.0.0.1:3000/mcp')).toEqual({ name: 'local-3000', value: { url: 'http://127.0.0.1:3000/mcp' }, given: {} });
  expect(read('http://example.invalid/mcp')).toEqual({ servers: [], message: expect.stringContaining('https://') as string });
  expect(read('https://example.invalid/mcp?api_key=sample-value').message).toContain('В адресе есть ключ');
  expect(read('https://example.invalid/mcp?api_key=sample-value').message).not.toContain('sample-value');
});

it('takes a command with quotes, variables in front of it and the home folder', () => {
  expect(one('npx -y @modelcontextprotocol/server-filesystem ~/Documents "/srv/two words"')).toEqual({ name: 'filesystem', given: {},
    value: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/Users/sample/Documents', '/srv/two words'] } });
  expect(one('$ GITHUB_TOKEN=ghp_sample00000000 LOG=info \\\n  npx -y github-mcp-server')).toEqual({ name: 'github', given: { GITHUB_TOKEN: 'ghp_sample00000000' },
    value: { command: 'npx', args: ['-y', 'github-mcp-server'], env: { GITHUB_TOKEN: '${secret:GITHUB_TOKEN}', LOG: 'info' } } });
  expect(one('env DOCS_TOKEN=$DOCS_TOKEN uvx mcp-server-docs')).toEqual({ name: 'docs', given: {},
    value: { command: 'uvx', args: ['mcp-server-docs'], env: { DOCS_TOKEN: '${secret:DOCS_TOKEN}' } } });
  expect(splitCommand("a 'b $c' \"d \\\"e\\\"\" f\\ g", home)).toEqual(['a', 'b $c', 'd "e"', 'f g']);
});

it('never takes what only a shell can do', () => {
  for (const text of ['npx docs | tee log', 'npx docs && rm -rf x', 'npx docs; ls', 'npx docs > out', 'npx $(cat name)', 'npx "`cat name`"', '(npx docs)'])
    expect(read(text).message, text).toContain('только одну программу');
  expect(read('npx docs "open').message).toContain('кавычка');
  expect(read('npx one\nnpx two').message).toContain('несколько строк');
  expect(read('npx docs $FOLDER').message).toContain('$FOLDER');
  expect(read('npx docs --token sample-value').servers).toEqual([{ name: 'Сервер 1', problem: expect.stringContaining('В команде есть ключ') as string }]);
  expect(JSON.stringify(read('npx docs --token sample-value'))).not.toContain('sample-value');
});

it('takes a Codex block and moves its keys out of it', () => {
  const { servers } = read(`
    # copied from config.toml
    [mcp_servers.jira]
    url = "https://mcp.company.local/jira"
    startup_timeout_sec = 20
    enabled = false
    [mcp_servers.jira.http_headers]
    Authorization = "Bearer sample-jira-key"
    X-Region = "eu"

    [mcp_servers.postgres]
    command = "npx"
    args = ["-y", "@company/mcp-postgres"]
    env = { PG_URL = "postgres://sample", LANG = "ru" }

    [mcp_servers.helper]
    url = "https://mcp.company.local/other"
    http_headers_helper = { command = "print-key" }
  `);
  expect(servers.map(server => 'problem' in server ? [server.name, server.problem] : [server.name, server.value, [...server.given]])).toEqual([
    ['jira', { url: 'https://mcp.company.local/jira', startup_timeout_sec: 20, http_headers: { Authorization: 'Bearer ${secret:Authorization}', 'X-Region': 'eu' } },
      [['Authorization', 'sample-jira-key']]],
    ['postgres', { command: 'npx', args: ['-y', '@company/mcp-postgres'], env: { PG_URL: '${secret:PG_URL}', LANG: 'ru' } }, [['PG_URL', 'postgres://sample']]],
    ['helper', 'Параметр «http_headers_helper» не поддерживается.'],
  ]);
  expect(one('command = "uvx"\nargs = ["mcp-server-time"]')).toMatchObject({ name: 'time', value: { command: 'uvx' } });
  expect(read('[mcp_servers.jira]\nurl = "https://').message).toMatch(/TOML, строка \d/);
});

it('takes the blocks of Claude, Cursor, VS Code, Windsurf and opencode', () => {
  const github = { command: 'docker', args: ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'ghcr.io/github/github-mcp-server'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${secret:GITHUB_PERSONAL_ACCESS_TOKEN}' } };
  const block = (token: string) => JSON.stringify({ github: { ...github, env: { GITHUB_PERSONAL_ACCESS_TOKEN: token }, disabled: false, alwaysAllow: [] } });
  for (const place of ['<YOUR_TOKEN>', '${input:github_token}', 'YOUR_TOKEN', 'your-token-here', '', '...', '{{token}}'])
    expect(one('{"mcpServers": ' + block(place) + '}'), place).toEqual({ name: 'github', value: github, given: {} });
  expect(one('```json\n{"mcpServers": ' + block('ghp_sample00000000') + ', }\n```').given).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_sample00000000' });
  // Only the inside of the settings file, with a comment and a comma at the end.
  expect(one('"docs": {\n  // see "https://example.invalid"\n  "serverUrl": "https://docs.example.invalid/mcp", \n},').value).toEqual({ url: 'https://docs.example.invalid/mcp' });
  expect(one('{"servers": {"docs": {"type": "http", "url": "https://docs.example.invalid/mcp", "headers": {"Authorization": "Bearer ${input:docs_key}"}}}, "inputs": []}'))
    .toEqual({ name: 'docs', given: {}, value: { url: 'https://docs.example.invalid/mcp', http_headers: { Authorization: 'Bearer ${secret:docs_key}' } } });
  expect(one('{"mcp": {"time": {"type": "local", "command": ["uvx", "mcp-server-time"], "environment": {"TZ": "UTC"}, "enabled": true}}}'))
    .toEqual({ name: 'time', given: {}, value: { command: 'uvx', args: ['mcp-server-time'], env: { TZ: 'UTC' } } });
  expect(one('{"command": "npx", "args": ["-y", "@playwright/mcp@latest"]}').name).toBe('playwright');
  expect(read('{"mcpServers": {"files": {"command": "npx", "args": ["server-files", "<folder>"]}, "none": {"note": 1}}}').servers).toEqual([
    { name: 'files', problem: 'Замените <folder> в команде на своё значение.' }, { name: 'none', problem: 'У сервера нет ни адреса, ни команды.' }]);
  expect(read('{"mcpServers": {').message).toContain('JSON');
  expect(read('{"theme": "dark"}').message).toContain('не похоже на сервер');
});

it('takes the add commands from the page of a server and never starts Claude or Codex instead', () => {
  expect(one('claude mcp add --transport http sentry https://mcp.sentry.dev/mcp')).toEqual({ name: 'sentry', value: { url: 'https://mcp.sentry.dev/mcp' }, given: {} });
  expect(one('claude mcp add docs https://docs.example.invalid/mcp --transport http --header "X-Api-Key: sample-key"').value).toEqual({ url: 'https://docs.example.invalid/mcp' });
  expect(one('claude mcp add --transport http docs https://docs.example.invalid/mcp').value).toEqual({ url: 'https://docs.example.invalid/mcp' });
  expect(one('claude mcp add --header "X-Api-Key: sample-key" docs https://docs.example.invalid/mcp')).toEqual({ name: 'docs', given: { 'X-Api-Key': 'sample-key' },
    value: { url: 'https://docs.example.invalid/mcp', http_headers: { 'X-Api-Key': '${secret:X-Api-Key}' } } });
  expect(one('claude mcp add -e DOCS_KEY=sample-key LANG=ru docs -- npx -y docs-mcp --port 3')).toEqual({ name: 'docs', given: { DOCS_KEY: 'sample-key' },
    value: { command: 'npx', args: ['-y', 'docs-mcp', '--port', '3'], env: { DOCS_KEY: '${secret:DOCS_KEY}', LANG: 'ru' } } });
  expect(one('codex mcp add docs --url https://docs.example.invalid/mcp --bearer-token-env-var DOCS_TOKEN').value)
    .toEqual({ url: 'https://docs.example.invalid/mcp', bearer_token_env_var: 'DOCS_TOKEN' });
  expect(one('codex mcp add time -- uvx mcp-server-time').value).toEqual({ command: 'uvx', args: ['mcp-server-time'] });
  expect(one(`claude mcp add-json docs '{"type":"http","url":"https://docs.example.invalid/mcp"}'`)).toMatchObject({ name: 'docs', value: { url: 'https://docs.example.invalid/mcp' } });
});

it('gives different names and names a server after what it is', () => {
  const names = (input: string) => read(input).servers.map(server => server.name);
  expect(names('{"a": {"url": "https://a.example.invalid"}, "A": {"url": "https://b.example.invalid"}}')).toEqual(['a', 'A-2']);
  for (const [text, name] of [['npx mcp-remote https://mcp.linear.app/sse', 'linear'], ['node /srv/tools/notes-mcp/dist/index.js', 'notes'], ['python3 -m mcp_server_time', 'time'],
    ['/opt/bin/perry tools okno mcp serve', 'perry'], ['npx -y mcp-server', 'server']] as const) expect(one(text).name, text).toBe(name);
  expect(proposedName({ url: 'https://api.githubcopilot.com/mcp/' })).toBe('githubcopilot');
});

it('shows the borders of arguments in the command line', () => {
  expect(commandLine({ command: 'npx', args: ['-y', 'a b', "it's", ''] })).toBe("npx -y 'a b' 'it'\\''s' ''");
});
