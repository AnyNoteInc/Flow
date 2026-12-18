import { connectorRequest, connectorResponse } from '@flow/shared';
import { recordedChanges } from './changes.js';

type ParentPort = {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (event: { data: unknown }) => void): void;
};
const port = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (!port || process.env.FLOW_CONNECTOR_MODE !== 'replay') throw new Error('Connector profile unavailable');
const read = recordedChanges();
port.on('message', ({ data }) => {
  const parsed = connectorRequest.safeParse(data);
  if (!parsed.success) return;
  const { id } = parsed.data;
  void read(parsed.data)
    .then(page => port.postMessage(connectorResponse.parse({ type: 'page', id, page })))
    .catch(() => port.postMessage(connectorResponse.parse({ type: 'error', id })));
});
