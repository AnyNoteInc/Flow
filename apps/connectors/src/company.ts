import { companyWorker, type WorkerPort } from '@flow/integrations';

// S6-17.2: the connectors process of the employee's app. No recordings are bundled here.
const port = (process as NodeJS.Process & { parentPort?: WorkerPort }).parentPort;
if (!port || process.env.FLOW_CONNECTOR_MODE !== 'company') throw new Error('Connector profile unavailable');
companyWorker(port, { loopback: process.env.FLOW_CONNECTOR_LOOPBACK === '1' });
