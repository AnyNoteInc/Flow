import { gatewayMessage } from '@flow/shared';
import { startGateway } from './server.js';

type Port = {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (event: { data: unknown }) => void): void;
};

const port = (process as NodeJS.Process & { parentPort?: Port }).parentPort;
if (!port) throw new Error('Run the MCP gateway via utilityProcess');

const post = (message: unknown) => port.postMessage(gatewayMessage.parse(message));
void startGateway(() => post({ type: 'denied' })).then(server => {
  port.on('message', ({ data }) => {
    if (data === 'close') void server.close().then(() => process.exit(0));
  });
  post({ type: 'ready', endpoint: server.endpoint });
}).catch(() => post({ type: 'error' }));
