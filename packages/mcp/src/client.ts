import { randomUUID } from 'node:crypto';
import { Agent, request } from 'node:http';
import { toolLease, type McpCall, type ToolLease } from '@flow/shared';

// This client belongs to the host, outside the model's argument space. The
// gateway's loopback credentials never occur in a tool call or its reply.
export async function callGateway(raw: ToolLease, call?: McpCall, cancellation?: AbortSignal): Promise<Record<string, unknown>> {
  const lease = toolLease.parse(raw);
  const { port, token } = lease.endpoint;
  const id = randomUUID();
  const signal = AbortSignal.any([AbortSignal.timeout(95_000), ...(cancellation ? [cancellation] : [])]);
  const agent = new Agent({ keepAlive: false });
  try {
    return await new Promise((resolve, reject) => {
      const client = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent, signal,
        headers: {
          authorization: 'Bearer ' + token, 'x-flow-lease': lease.grantToken, 'x-flow-thread': lease.threadId,
          'x-flow-session': lease.session, 'x-flow-ticket': id, 'content-type': 'application/json',
          accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25',
        },
      }, response => {
        let length = 0;
        const chunks: Buffer[] = [];
        response.on('error', reject);
        response.on('data', (piece: Buffer) => {
          length += piece.length;
          if (length > 1024 * 1024) response.destroy(new Error('Oversize'));
          else chunks.push(piece);
        });
        response.once('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const result = call ? data.result?.structuredContent : data.result;
            if (response.statusCode !== 200 || data.id !== id || data.jsonrpc !== '2.0' || data.error ||
                !result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid');
            resolve(result);
          } catch { reject(new Error('Tool unavailable')); }
        });
      });
      client.on('error', reject);
      client.end(JSON.stringify({ id, jsonrpc: '2.0', method: call ? 'tools/call' : 'tools/list', params: call ?? {} }));
    });
  } catch { throw new Error('Tool unavailable'); } finally { agent.destroy(); }
}
