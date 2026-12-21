import { companyQueryWorker, companyWorker, type WorkerPort } from '@flow/integrations';

// S6-17.2: the connectors process of the employee's app. No recordings are bundled here. The same
// program answers agents' questions to Grafana, Elasticsearch and Jaeger as a process of its own (S6-17.6).
const port = (process as NodeJS.Process & { parentPort?: WorkerPort }).parentPort;
const start = { company: companyWorker, queries: companyQueryWorker }[process.env.FLOW_CONNECTOR_MODE ?? ''];
if (!port || !start) throw new Error('Connector profile unavailable');
start(port, { loopback: process.env.FLOW_CONNECTOR_LOOPBACK === '1' });
