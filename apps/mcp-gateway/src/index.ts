import { upstreamPool } from './adapters.js';
import { gatewayMessage, upstreamFrame, upstreamReply } from '@flow/shared';
import { startGateway } from './server.js';
import { gatewayRequests } from './requests.js';

type Port = {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (event: { data: unknown }) => void): void;
};

const port = (process as NodeJS.Process & { parentPort?: Port }).parentPort;
if (!port) throw new Error('Run the MCP gateway via utilityProcess');

declare const QA_PEER_NODE: { path: string; sha256: string } | null;
const testing = process.env.FLOW_MCP_TRAINING === '1';
const upstream = testing ? upstreamPool({ binary: QA_PEER_NODE ?? undefined }) : undefined;
const running = new Map<string, AbortController>();
const confirm = new Map<string, (accepted: boolean) => void>();
let closing = false;
const post = (message: unknown) => port.postMessage(gatewayMessage.parse(message));
const requests = gatewayRequests((correlation, frame) => post({ type: 'request', correlation, frame }));
void startGateway(() => post({ type: 'denied' }), requests.forward).then(server => {
  port.on('message', ({ data }) => {
    if (closing) return;
    if (data === 'close') {
      closing = true;
      requests.close();
      void Promise.all([upstream?.close(), server.close()]).then(() => process.exit(0));
      return;
    }
    const frame = upstreamFrame.safeParse(data);
    if (frame.success && upstream) {
      const { id } = frame.data;
      if (frame.data.type === 'confirmed') { confirm.get(id)?.(true); confirm.delete(id); return; }
      if (frame.data.type === 'abort') { running.get(id)?.abort(); return; }
      if (running.has(id) || running.size >= 8) return;
      const controller = new AbortController();
      running.set(id, controller);
      void upstream.request(frame.data.request, controller.signal, () => new Promise<boolean>(resolve => {
        if (controller.signal.aborted || closing) return resolve(false);
        confirm.set(id, resolve);
        port.postMessage({ type: 'confirm', id });
      })).then(answer => {
        if (!closing && !controller.signal.aborted) port.postMessage(upstreamReply.parse({ type: 'upstream', id, answer }));
      }).catch(() => {}).finally(() => { confirm.get(id)?.(false); confirm.delete(id); running.delete(id); });
      return;
    }
    requests.receive(data);
  });
  post({ type: 'ready', endpoint: server.endpoint });
}).catch(() => post({ type: 'error' }));
