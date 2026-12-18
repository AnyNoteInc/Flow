import { gatewayMessage } from '@flow/shared';
import { startGateway } from './server.js';
import { gatewayRequests } from './requests.js';

type Port = {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (event: { data: unknown }) => void): void;
};

const port = (process as NodeJS.Process & { parentPort?: Port }).parentPort;
if (!port) throw new Error('Run the MCP gateway via utilityProcess');

const post = (message: unknown) => port.postMessage(gatewayMessage.parse(message));
const requests = gatewayRequests((correlation, frame) => post({ type: 'request', correlation, frame }));
void startGateway(() => post({ type: 'denied' }), requests.forward).then(server => {
  port.on('message', ({ data }) => {
    if (data === 'close') {
      requests.close();
      void server.close().then(() => process.exit(0));
      return;
    }
    requests.receive(data);
  });
  post({ type: 'ready', endpoint: server.endpoint });
}).catch(() => post({ type: 'error' }));
