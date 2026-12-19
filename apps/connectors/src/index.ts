import { localNetwork, relayRequest, teamRequest } from '@flow/integrations';
import { connectorRequest, connectorResponse, relayWorkerRequest, teamWorkerRequest } from '@flow/shared';
import { streamMessages, type CommPort } from './comm-stream.js';
import { recordedChanges } from './changes.js';

type ParentPort = {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (event: { data: unknown; ports?: CommPort[] }) => void): void;
};
const port = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (!port || process.env.FLOW_CONNECTOR_MODE !== 'replay') throw new Error('Connector profile unavailable');
// TODO(open-question-8): allow the team relay and core origins once the server address is known.
// Until then only the loopback stand is reachable, like every other connector.
localNetwork(() => port.postMessage('network.blocked'));
const read = recordedChanges();
port.on('message', ({ data, ports }) => {
  if (data === 'comms' && ports?.length === 1) return streamMessages(ports[0]!);
  const relay = relayWorkerRequest.safeParse(data);
  if (relay.success) {
    void relayRequest(relay.data).then(answer => port.postMessage(answer));
    return;
  }
  // The team core: the stand certificate authority comes with each request from the desktop core.
  const team = teamWorkerRequest.safeParse(data);
  if (team.success) {
    void teamRequest(team.data).then(answer => port.postMessage(answer));
    return;
  }
  const parsed = connectorRequest.safeParse(data);
  if (!parsed.success) return;
  const { id } = parsed.data;
  void read(parsed.data)
    .then(page => port.postMessage(connectorResponse.parse({ type: 'page', id, page })))
    .catch(() => port.postMessage(connectorResponse.parse({ type: 'error', id })));
});
