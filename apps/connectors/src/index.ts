import { connectorRequest, connectorResponse } from '@flow/shared';
import { recordedSentry } from './recordings.js';

type ParentPort = {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (event: { data: unknown }) => void): void;
};
const port = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (!port || process.env.FLOW_CONNECTOR_MODE !== 'replay') throw new Error('Connector profile unavailable');
const read = recordedSentry();
port.on('message', ({ data }) => {
  const parsed = connectorRequest.safeParse(data);
  if (!parsed.success) return;
  const { id, after, inject } = parsed.data;
  void read(after, inject)
    .then(page => port.postMessage(connectorResponse.parse({ type: 'sentryPage', id, page })))
    .catch(() => port.postMessage(connectorResponse.parse({ type: 'error', id })));
});
