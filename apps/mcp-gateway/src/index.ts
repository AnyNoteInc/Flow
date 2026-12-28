import { gatewayMessage, upstreamEvent, upstreamFrame, upstreamReply, type UpstreamEvent } from '@flow/shared';
import { upstreamPool } from './pool.js';
import { startGateway } from './server.js';
import { gatewayRequests } from './requests.js';

type Port = {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (event: { data: unknown }) => void): void;
};

const parent = (process as NodeJS.Process & { parentPort?: Port }).parentPort;
if (!parent) throw new Error('Run the MCP gateway via utilityProcess');
const port = parent;

const running = new Map<string, AbortController>();
const confirm = new Map<string, (accepted: boolean) => void>();
let closing = false;
// Asked to stop at once: the programs end with the process (program.ts).
process.once('SIGTERM', () => { process.exit(0); });
const post = (message: unknown) => port.postMessage(gatewayMessage.parse(message));
const tell = (event: UpstreamEvent) => { if (!closing) port.postMessage(upstreamEvent.parse(event)); };
const upstream = upstreamPool({
  // Test builds reach this computer only (S8-06).
  loopback: process.env.FLOW_MCP_LOOPBACK === '1',
  events: {
    session: (connection, session) => { tell({ type: 'session', connection, session }); },
    changed: connection => { tell({ type: 'changed', connection }); },
    program: (pid, running) => { post({ type: 'program', pid, running }); },
  },
});
const requests = gatewayRequests((correlation, frame) => post({ type: 'request', correlation, frame }));

function serve(frame: unknown) {
  const parsed = upstreamFrame.safeParse(frame);
  if (!parsed.success) return false;
  if (parsed.data.type === 'release') { void upstream.release(parsed.data.connection); return true; }
  const { id } = parsed.data;
  if (parsed.data.type === 'confirmed') { confirm.get(id)?.(true); confirm.delete(id); return true; }
  if (parsed.data.type === 'abort') { running.get(id)?.abort(); confirm.get(id)?.(false); return true; }
  if (running.has(id)) return true;
  const controller = new AbortController();
  const { signal } = controller;
  running.set(id, controller);
  void upstream.request(parsed.data.request, {
    signal, browser: url => { tell({ type: 'browser', id, url }); },
    confirm: () => new Promise<boolean>(resolve => {
      if (signal.aborted || closing) { resolve(false); return; }
      confirm.set(id, resolve);
      tell({ type: 'confirm', id });
    }),
  }).then(answer => {
    if (!closing && !signal.aborted) port.postMessage(upstreamReply.parse({ type: 'upstream', id, answer }));
  }).catch(() => {
    if (!closing && !signal.aborted) port.postMessage(upstreamReply.parse({ type: 'upstream', id, answer: { type: 'failed', reason: 'protocol' } }));
  }).finally(() => { confirm.delete(id); running.delete(id); });
  return true;
}

void startGateway(() => post({ type: 'denied' }), requests.forward).then(server => {
  port.on('message', ({ data }) => {
    if (closing) return;
    if (data === 'close') {
      closing = true;
      requests.close();
      for (const controller of running.values()) controller.abort();
      void Promise.all([upstream.close(), server.close()]).then(() => process.exit(0));
      return;
    }
    if (!serve(data)) requests.receive(data);
  });
  post({ type: 'ready', endpoint: server.endpoint });
}).catch(() => post({ type: 'error' }));
