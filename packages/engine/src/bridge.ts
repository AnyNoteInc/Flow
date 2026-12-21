import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { maxProcessSlots, nodeRequest, nodeResult, type NodeRequest, type NodeResult } from '@flow/shared';
import { secret } from './api.js';

export async function openBridge(perform: (request: NodeRequest, transport?: AbortSignal) => Promise<NodeResult>) {
  const token = secret();
  const expected = Buffer.from(token);
  let port = 0;
  let closing = false;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const candidate = Buffer.from(String(req.headers['x-flow-node'] ?? ''));
    res.setHeader('Cache-Control', 'no-store');
    if (closing || req.method !== 'POST' || req.url !== '/v1/step' || req.socket.remoteAddress !== '127.0.0.1' ||
        req.headers.host !== '127.0.0.1:' + port || req.headers.origin || req.headers['content-type'] !== 'application/json' ||
        candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
      res.writeHead(403).end();
      return;
    }
    const parts: Buffer[] = [];
    let length = 0;
    for await (const piece of req) {
      length += piece.length;
      if (length > 2048) { res.writeHead(413).end(); return; }
      parts.push(piece);
    }
    const request = nodeRequest.parse(JSON.parse(Buffer.concat(parts).toString('utf8')));
    // A human may hold the screen longer than the node's normal RPC deadline.
    // Leading JSON whitespace keeps the authenticated response alive until return.
    const transport = new AbortController();
    res.once('close', () => { if (!res.writableFinished) transport.abort(); });
    if (res.destroyed) return;
    res.setHeader('content-type', 'application/json');
    const screen = request.kind === 'verify' || (request.kind === 'agent' && request.nodeId === 'mail-summary' && !request.preview);
    const pulse = screen ? setInterval(() => {
      if (!res.destroyed && !res.writableNeedDrain) res.write(' ');
    }, 25_000) : undefined;
    try {
      const result = nodeResult.parse(await perform(request, transport.signal));
      if (request.runId !== result.runId) throw new Error('Unrelated run');
      res.end(JSON.stringify(result));
    } finally { clearInterval(pulse); }
  }
  const server = createServer({ requestTimeout: 5000, headersTimeout: 3000, maxHeaderSize: 4096 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400).end();
      else res.destroy();
    });
  });
  server.maxConnections = maxProcessSlots;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('No node bridge');
  }
  port = address.port;
  return {
    credentials: { port, token },
    close() {
      closing = true;
      return new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
