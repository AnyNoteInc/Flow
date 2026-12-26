import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { onTestFinished } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

export async function listen(handle: RequestListener) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  const close = () => new Promise<void>(resolve => { server.close(() => { resolve(); }); server.closeAllConnections(); });
  onTestFinished(close);
  return { origin: 'http://127.0.0.1:' + address.port, close };
}
export async function body(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}
/** The tools of a test server; the names say what a call does. */
export function toolServer(calls: string[] = []) {
  const server = new Server({ name: 'test', version: '1' }, { capabilities: { tools: { listChanged: true } } });
  const tool = (name: string) => ({ name, inputSchema: { type: 'object' as const } });
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) => params?.cursor ? { tools: [tool('second')] } : { tools: [tool('first')], nextCursor: 'two' });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    calls.push(params.name);
    if (params.name === 'wrong') throw new McpError(-32050, 'No such issue');
    if (params.name === 'hang') await new Promise(() => { /* Never. */ });
    if (params.name === 'large') return { content: [{ type: 'text', text: 'x'.repeat(17 * 1024 * 1024) }] };
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  return server;
}
/** A real streamable HTTP server with sessions. `sessions.clear()` is a restart of it. */
export function streamable({ json = false, calls = [] as string[] } = {}) {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const ended: string[] = [];
  const handle: RequestListener = (request, response) => {
    void (async () => {
      const id = request.headers['mcp-session-id'];
      let transport = typeof id === 'string' ? sessions.get(id) : undefined;
      if (id !== undefined && !transport) { response.writeHead(404).end(); return; }
      if (!transport) {
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: json,
          onsessioninitialized: name => { sessions.set(name, transport!); }, onsessionclosed: name => { ended.push(name); } });
        await toolServer(calls).connect(transport);
      }
      await transport.handleRequest(request, response);
    })();
  };
  return { handle, sessions, ended, calls };
}
