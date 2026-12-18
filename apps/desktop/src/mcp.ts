import { join } from 'node:path';
import { utilityProcess } from 'electron';
import { gatewayMessage, type McpEndpoint } from '@flow/shared';
import type { Redactor, SessionLogger } from '@flow/logging';

export async function startMcp(home: string, logs: SessionLogger, redactor: Redactor, lost: () => void) {
  const worker = utilityProcess.fork(join(__dirname, 'mcp-gateway.cjs'), [], {
    serviceName: 'Flow MCP', cwd: home, stdio: 'ignore',
    env: { HOME: home, USERPROFILE: home, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
  });
  let stopping = false;
  let online = false;
  const source = 'mcp-gateway';
  const endpoint = await new Promise<McpEndpoint | undefined>(resolve => {
    const timer = setTimeout(fail, 7000);
    function fail() {
      clearTimeout(timer);
      worker.kill();
      resolve(undefined);
    }
    worker.once('exit', () => {
      clearTimeout(timer);
      if (!stopping && online) {
        logs.log('warn', 'gateway.exit', 'Шлюз MCP остановлен', { source });
        lost();
      }
      online = false;
      resolve(undefined);
    });
    worker.on('message', raw => {
      const result = gatewayMessage.safeParse(raw);
      if (!result.success || result.data.type === 'error') return fail();
      if (result.data.type === 'denied') {
        logs.log('warn', 'gateway.denied', 'Вызов инструмента отклонён', { source });
        return;
      }
      if (online) return;
      clearTimeout(timer);
      online = true;
      redactor.protect(result.data.endpoint.token);
      logs.log('info', 'gateway.ready', 'Локальный шлюз MCP готов', { source });
      resolve(result.data.endpoint);
    });
  });
  if (!endpoint) logs.log('warn', 'gateway.offline', 'Шлюз MCP недоступен', { source });
  return {
    endpoint,
    async close() {
      stopping = true;
      if (!online) return;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { worker.kill(); resolve(); }, 2000);
        worker.once('exit', () => { clearTimeout(timer); resolve(); });
        try { worker.postMessage('close'); } catch { worker.kill(); }
      });
    },
  };
}
