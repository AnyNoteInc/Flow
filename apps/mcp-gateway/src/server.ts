import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  externalToolName, gatewayAnswer, gatewayFrame, mcpEndpoint, type ExternalReadFailure,
  type GatewayFrame, type GatewayAnswer, type McpCall,
} from '@flow/shared';

const limit = 64 * 1024;
const host = '127.0.0.1';
const servers = '«Расширения» → «MCP-серверы»';
const readErrors: Record<ExternalReadFailure, string> = {
  authorization: 'Сервер не принял ключ или вход. Обновите их: ' + servers + '.',
  credentialStore: 'Не удалось получить ключ из хранилища ОС. Проверьте системный запрос доступа для «Потока» и повторите чтение.',
  offline: 'Сервер не отвечает. Проверьте его: ' + servers + '.',
  timeout: 'Сервер не ответил вовремя. Повторите запрос или сузьте его.',
  tooLarge: 'Ответ сервера слишком большой. Уточните запрос.',
  withheld: 'В ответе сервера есть ключи или пароли, поэтому «Поток» его не передал.',
};

export async function startGateway(denied: () => void, forward?: (frame: GatewayFrame) => Promise<GatewayAnswer>) {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  server.maxConnections = 16;
  server.setTimeout(100_000, socket => socket.destroy());
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('MCP unavailable');
  const endpoint = mcpEndpoint.parse({ port: address.port, token });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.socket.remoteAddress !== host || req.headers.host !== host + ':' + endpoint.port || req.headers.origin !== undefined ||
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
    async function ask(call?: McpCall) {
      const keys = ['x-flow-lease', 'x-flow-session', 'x-flow-thread'] as const;
      // Codex sends the same headers with every request (S6-17.3e4), so the gateway numbers its calls itself.
      const tickets = req.headersDistinct['x-flow-ticket'] ?? [randomUUID()];
      if (!forward || tickets.length !== 1 || keys.some(key => req.headersDistinct[key]?.length !== 1)) return;
      const frame = gatewayFrame.safeParse({ grantToken: req.headers['x-flow-lease'], threadId: req.headers['x-flow-thread'],
        session: req.headers['x-flow-session'], ticket: tickets[0], call });
      if (!frame.success) return;
      try {
        const reply = gatewayAnswer.parse(await forward(frame.data));
        if (reply.ticket === frame.data.ticket) return reply;
      } catch { /* Never forward internal errors to the MCP client. */ }
    }
    mcp.setRequestHandler(ListToolsRequestSchema, async () => {
      const reply = await ask();
      if (!reply) denied();
      return { tools: reply?.type === 'list' ? reply.tools : [] };
    });
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const reply = await ask({ name: params.name, arguments: params.arguments ?? {} });
      if (reply?.type === 'output') return {
        content: [{ type: 'text' as const, text: JSON.stringify(reply.data) },
          ...(reply.image ? [{ type: 'image' as const, data: reply.image.data, mimeType: reply.image.mimeType }] : [])],
        structuredContent: reply.data,
      };
      if (reply?.type === 'refused' && reply.reason && externalToolName.safeParse(params.name).success) return {
        isError: true, content: [{ type: 'text', text: readErrors[reply.reason] }],
      };
      if (!reply) denied();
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
