import { upstreamClient, type ToolAuthority, type UpstreamClient } from '@flow/mcp';
import { gatewayDelivery, gatewayMessage, type McpEndpoint } from '@flow/shared';
import type { Redactor, SessionLogger } from '@flow/logging';
import { programGroups } from './program-groups';

/** The gateway as a process: `utilityProcess` in the application. */
export interface GatewayProcess {
  readonly pid?: number;
  postMessage(message: unknown): void;
  on(event: 'message', receive: (message: unknown) => void): unknown;
  once(event: 'exit', ended: () => void): unknown;
  kill(): unknown;
}
interface Options {
  fork: () => GatewayProcess;
  logs: SessionLogger; redactor: Redactor;
  tools: Pick<ToolAuthority, 'respond' | 'denied' | 'clear'>;
  /** The gateway stopped by itself: its address and key are no longer good. */
  lost: () => void;
  /** It works again under another address and key. Without them it did not come back soon: nobody waits for it, and it is still being started. */
  back: (endpoint?: McpEndpoint) => void;
  /** News about the connections to the person's MCP servers, which the gateway holds (S8-06). */
  session: (connection: string, session: string) => void;
  changed: (connection: string) => void;
}
/** Failed tries before the rest of the application goes on without the tools. */
const patience = 2;
/** A gateway that worked this long starts the count anew. */
const steady = 60_000;
export const restartDelay = (failures: number) => Math.min(60_000, 500 * 2 ** failures);
const source = 'mcp-gateway';

/** Keeps the gateway running: after a crash it starts again, later and later while it keeps failing (S8-06). */
export async function startMcp({ fork, logs, redactor, tools, lost, back, ...news }: Options) {
  let worker: GatewayProcess | undefined, upstream: UpstreamClient | undefined, endpoint: McpEndpoint | undefined;
  let groups: ReturnType<typeof programGroups> | undefined;
  let stopping = false, failures = 0, missed = 0, starting: GatewayProcess | undefined, timer: NodeJS.Timeout | undefined;

  function start() {
    const child = starting = fork(), since = Date.now();
    const programs = programGroups(() => child.pid);
    const client = upstreamClient(frame => {
      if (stopping || worker !== child) throw new Error('Unavailable');
      child.postMessage(frame);
    }, news);
    return new Promise<McpEndpoint | undefined>(resolve => {
      const online = () => worker === child && !stopping;
      let over = false;
      const slow = setTimeout(() => { child.kill(); ended(); }, 7000);
      function ended() {
        if (over) return;
        over = true;
        clearTimeout(slow);
        const worked = worker === child;
        if (worked) { worker = upstream = endpoint = undefined; }
        if (starting === child) starting = undefined;
        client.close();
        resolve(undefined);
        if (!worked || stopping) return;
        tools.clear();
        logs.log('warn', 'gateway.exit', 'Шлюз MCP остановлен', { source });
        if (Date.now() - since >= steady) failures = 0;
        lost();
        again();
      }
      child.once('exit', () => { programs.sweep(); ended(); });
      child.on('message', raw => {
        if (over || stopping || client.receive(raw)) return;
        const result = gatewayMessage.safeParse(raw);
        if (!result.success || result.data.type === 'error') { child.kill(); ended(); return; }
        const message = result.data;
        if (message.type === 'program') { if (message.running) programs.started(message.pid); else programs.ended(message.pid); return; }
        if (message.type === 'request') {
          if (!online()) return;
          const { frame, correlation } = message;
          const reply = (answer: unknown) => {
            if (online()) try { child.postMessage(answer); } catch { /* Child exited. */ }
          };
          void tools.respond(frame).then(answer => { reply(gatewayDelivery.parse({ correlation, answer })); })
            .catch(() => { reply({ correlation, answer: { type: 'refused', ticket: frame.ticket } }); });
        } else if (message.type === 'denied') {
          try { tools.denied(); } catch { logs.log('error', 'gateway.audit', 'Не удалось записать отказ инструмента', { source }); }
        } else if (!online()) {
          clearTimeout(slow);
          worker = child;
          starting = undefined;
          missed = 0;
          upstream = client;
          groups = programs;
          redactor.protect(message.endpoint.token);
          logs.log('info', 'gateway.ready', 'Локальный шлюз MCP готов', { source });
          resolve(endpoint = message.endpoint);
        }
      });
    });
  }
  function again() {
    if (stopping) return;
    timer = setTimeout(() => {
      void start().then(found => {
        if (stopping) return;
        // It may have stopped again before this line.
        if (found && found === endpoint) { back(found); return; }
        if (found) return;
        again();
        if (++missed === patience) back();
      });
    }, restartDelay(failures++));
    timer.unref?.();
  }

  if (!await start()) {
    logs.log('warn', 'gateway.offline', 'Шлюз MCP недоступен', { source });
    missed = patience;
    again();
  }
  const available = () => !!worker && !stopping;
  return {
    endpoint: () => endpoint, available,
    /** Programs of the person that run now. */
    programs: () => groups?.size() ?? 0,
    /** The connections of the gateway that works now. */
    upstream: {
      request: (...args: Parameters<UpstreamClient['request']>) => upstream && available() ? upstream.request(...args) :
        Promise.resolve({ type: 'failed' as const, reason: 'gateway' as const }),
      release: (connection: string) => { upstream?.release(connection); },
    },
    async close() {
      stopping = true;
      clearTimeout(timer);
      const child = worker;
      upstream?.close();
      tools.clear();
      starting?.kill();
      if (!child) return;
      await new Promise<void>(resolve => {
        // Programs of the servers get a moment to end by themselves.
        const late = setTimeout(() => { child.kill(); resolve(); }, 4000);
        child.once('exit', () => { clearTimeout(late); resolve(); });
        try { child.postMessage('close'); } catch { child.kill(); }
      });
    },
  };
}
