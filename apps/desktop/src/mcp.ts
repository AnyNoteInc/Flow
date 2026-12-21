import { join } from 'node:path';
import { utilityProcess } from 'electron';
import { upstreamClient, type ToolAuthority } from '@flow/mcp';
import { gatewayDelivery, gatewayMessage, type McpEndpoint } from '@flow/shared';
import type { Redactor, SessionLogger } from '@flow/logging';

export async function startMcp(home: string, logs: SessionLogger, redactor: Redactor, lost: () => void, tools?: ToolAuthority,
  // The recorded MCP servers of the training scenarios exist only in the test profile.
  training = false) {
  const worker = utilityProcess.fork(join(__dirname, 'mcp-gateway.cjs'), [], {
    serviceName: 'Flow MCP', cwd: home, stdio: 'ignore',
    env: { FLOW_MCP_TRAINING: training ? '1' : '0', HOME: home, USERPROFILE: home, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
  });
  const upstream = upstreamClient(frame => {
    if (!online || stopping || !tools) throw new Error('Unavailable');
    worker.postMessage(frame);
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
      upstream.close();
      clearTimeout(timer);
      tools?.clear();
      if (!stopping && online) {
        logs.log('warn', 'gateway.exit', 'Шлюз MCP остановлен', { source });
        lost();
      }
      online = false;
      resolve(undefined);
    });
    worker.on('message', raw => {
      if (stopping || upstream.receive(raw)) return;
      const result = gatewayMessage.safeParse(raw);
      if (!result.success || result.data.type === 'error') return fail();
      if (result.data.type === 'request') {
        if (online && !stopping) {
          const { frame, correlation } = result.data;
          const refused = () => {
            if (!online || stopping) return;
            try { worker.postMessage({ correlation, answer: { type: 'refused', ticket: frame.ticket } }); } catch { /* Child exited. */ }
          };
          if (tools) void tools.respond(frame).then(reply => {
            if (online && !stopping) worker.postMessage(gatewayDelivery.parse({ correlation, answer: reply }));
          }).catch(refused);
          else refused();
        }
        return;
      }
      if (result.data.type === 'denied') {
        if (tools) {
          try { tools.denied(); } catch { logs.log('error', 'gateway.audit', 'Не удалось записать отказ инструмента', { source }); }
          return;
        }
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
    endpoint, upstream: upstream.request, available: () => online && !stopping,
    async close() {
      stopping = true;
      upstream.close();
      tools?.clear();
      if (!online) return;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { worker.kill(); resolve(); }, 2000);
        worker.once('exit', () => { clearTimeout(timer); resolve(); });
        try { worker.postMessage('close'); } catch { worker.kill(); }
      });
    },
  };
}
