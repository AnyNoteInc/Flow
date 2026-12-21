import { net } from 'electron';
import { channelWorker, type WorkerPort } from '@flow/integrations';

// S6-17.5: the process of one mail or messenger connection of the employee's app. Chromium's
// network stack signs in to Exchange; the password is answered by the core and never reaches here.
const port = (process as NodeJS.Process & { parentPort?: WorkerPort }).parentPort;
if (!port || process.env.FLOW_CONNECTOR_MODE !== 'channel') throw new Error('Connector profile unavailable');
channelWorker(port, { fetch: (url, init) => net.fetch(url, init), loopback: process.env.FLOW_CONNECTOR_LOOPBACK === '1' });
