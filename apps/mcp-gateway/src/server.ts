import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { mcpEndpoint } from '@flow/shared';

const limit = 64 * 1024;
const host = '127.0.0.1';

export async function startGateway(denied: () => void) {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  server.maxConnections = 16;
  server.setTimeout(10_000, socket => socket.destroy());
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('MCP unavailable');
  const endpoint = mcpEndpoint.parse({ port: address.port, token });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.host !== host + ':' + endpoint.port || req.headers.origin !== undefined ||
        req.headersDistinct.host?.length !== 1 || req.url !== '/mcp') {
      res.writeHead(403).end();
      return;
    }
    const credential = Buffer.from(req.headers.authorization ?? '');
    if (req.headersDistinct.authorization?.length !== 1 || credential.length !== expected.length ||
        !timingSafeEqual(credential, expected)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) {
        res.writeHead(413, { Connection: 'close' }).end();
        return;
      }
      chunks.push(chunk);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const mcp = new Server({ name: 'flow', version: '0.1.0' }, { capabilities: { tools: {} } });
    // Until the user trusts a server, even a direct tools/call must fail closed.
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    mcp.setRequestHandler(CallToolRequestSchema, () => {
      denied();
      throw new McpError(ErrorCode.MethodNotFound, 'Tool unavailable');
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true,
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      await mcp.close();
    }
  }

  return {
    endpoint,
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
