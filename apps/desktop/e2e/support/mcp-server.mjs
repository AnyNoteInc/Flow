// A small real MCP server for tests, without dependencies. Started as a program it speaks stdio and takes
// --collection catalog and --notes <file that comments go to>; httpServer() is the same server on 127.0.0.1.
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const records = {
  billing: { id: 'PAY-241', title: 'Повторное списание при двойном нажатии', status: 'Исправление на проверке' },
  catalog: { id: 'CAT-17', title: 'Проверить резерв товара перед возвратом', status: 'Нужна проверка' },
};
const text = (max) => ({ type: 'string', minLength: 1, maxLength: max });
export const tools = [
  { name: 'search', description: 'Поиск учебного обращения', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { query: text(160) }, required: ['query'], additionalProperties: false } },
  { name: 'add_comment', description: 'Оставить комментарий к учебному обращению', annotations: { readOnlyHint: false },
    inputSchema: { type: 'object', properties: { target: text(20), text: text(400) }, required: ['target', 'text'], additionalProperties: false } },
  { name: 'getIssue', title: 'Прочитать обращение', description: 'Обращение по номеру',
    inputSchema: { type: 'object', properties: { issueKey: text(20) }, required: ['issueKey'] } },
];
/** The start of a file in `mcp/` that runs this server as a program. */
export const programFile = (name, ...args) =>
  `[mcp_servers.${JSON.stringify(name)}]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([fileURLToPath(import.meta.url), ...args])}\n`;
/** The person's answers to the windows of the system. What was asked stays in `globalThis.questions` of the application. */
export const answerDialogs = (app, response) => app.evaluate(({ dialog }, response) => {
  dialog.showMessageBox = async (_window, options) => { (globalThis.questions ??= []).push(options.message + '\n' + options.detail); return { response }; };
}, response);
export function answer({ method, params = {} }, { collection = 'billing', record = records[collection], notes, tools: offered = tools } = {}) {
  if (method === 'initialize') return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'flow-test', version: '1' } };
  if (method === 'tools/list') return { tools: offered };
  if (method !== 'tools/call') return {};
  const { name, arguments: args } = params;
  if (name === 'add_comment' && notes) appendFileSync(notes, JSON.stringify(args) + '\n');
  const result = name === 'search' ? { items: [record].filter(row => (row.id + ' ' + row.title).toLowerCase().includes(args.query.toLowerCase())) } :
    name === 'getIssue' ? record : { target: args.target, added: true };
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
}
/** The provider of sign-ins of the same server. Whoever opens its page is let in at once. `secrets` collects all it ever gave. */
function provider(origin, tokens, secrets, refresh) {
  const codes = new Map(), renewals = new Set();
  const secret = () => { const value = randomUUID(); secrets.add(value); return value; };
  const give = first => {
    const token = secret();
    tokens.add(token);
    const next = refresh && secret();
    if (next) renewals.add(next);
    return { access_token: token, token_type: 'bearer', expires_in: 3600, ...(next && { refresh_token: next }), ...(refresh && first && { id_token: secret() }) };
  };
  return ({ pathname, searchParams }, body) => {
    if (pathname.startsWith('/.well-known/oauth-protected-resource')) return { resource: origin + '/mcp', authorization_servers: [origin] };
    if (pathname === '/.well-known/oauth-authorization-server') return { issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
      registration_endpoint: origin + '/register', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] };
    if (pathname === '/register') return { ...JSON.parse(body), client_id: randomUUID(), ...(refresh && { client_secret: secret() }) };
    if (pathname === '/authorize') {
      const code = randomUUID(), back = new URL(searchParams.get('redirect_uri'));
      codes.set(code, searchParams.get('code_challenge'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', searchParams.get('state'));
      return back;
    }
    const form = new URLSearchParams(body);
    if (pathname === '/token' && form.get('grant_type') === 'refresh_token') return renewals.delete(form.get('refresh_token')) ? give() : undefined;
    if (pathname === '/token' && codes.get(form.get('code')) === createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')) return give(true);
  };
}
/** `requests` collects what came, so that a test can see what a server was told and what it was not. `lost`: the tool whose answer never arrives. `record`: what it answers with. */
export async function httpServer({ key, signIn = false, refresh = false, lost, port = 0, requests = [], ...options } = {}) {
  const tokens = new Set(), secrets = new Set();
  let origin = '', pages;
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk)).on('end', () => {
      const url = new URL(request.url, origin);
      if (signIn && url.pathname !== '/mcp') {
        const page = pages(url, Buffer.concat(chunks).toString());
        if (page instanceof URL) response.writeHead(302, { location: page.href }).end();
        else response.writeHead(page ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(page ?? {}));
        return;
      }
      if (request.method !== 'POST') { response.writeHead(405).end(); return; }
      if (signIn && !tokens.has(request.headers.authorization?.slice(7))) {
        response.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
        return;
      }
      if (key && !Object.values(request.headers).some(value => value === key || value === 'Bearer ' + key)) { response.writeHead(401).end(); return; }
      const message = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(message);
      if (lost && message.params?.name === lost) { request.socket.destroy(); return; }
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      response.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: answer(message, options) }));
    });
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  pages = provider(origin, tokens, secrets, refresh);
  return { url: origin + '/mcp', requests, tokens, secrets,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const option = name => { const at = process.argv.indexOf('--' + name); return at < 0 ? undefined : process.argv[at + 1]; };
  const options = { collection: option('collection'), notes: option('notes') };
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
    const message = JSON.parse(line);
    if (message.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: answer(message, options) }) + '\n');
  });
}
