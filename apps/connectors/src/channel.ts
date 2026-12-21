import { net } from 'electron';
import { join } from 'node:path';
import * as tdl from 'tdl';
import { channelWorker, loadTdlib, trainingTdlib, type WorkerPort } from '@flow/integrations';

declare const TDLIB_VERSION: string;
declare const APP_VERSION: string;
declare const QA_TRAINING: boolean;

// S6-17.5: the process of one mail or messenger connection of the employee's app. Chromium's
// network stack signs in to Exchange; the password is answered by the core and never reaches here.
// Telegram's TDLib (S6-17.5b) lies next to app.asar in the signed bundle. The test profile never
// loads it: a test build signs in to the training server, any other build refuses.
const port = (process as NodeJS.Process & { parentPort?: WorkerPort }).parentPort;
if (!port || process.env.FLOW_CONNECTOR_MODE !== 'channel') throw new Error('Connector profile unavailable');
const loopback = process.env.FLOW_CONNECTOR_LOOPBACK === '1';
const { FLOW_CONNECTOR_HOME: home, FLOW_TDLIB: library } = process.env;
const training = QA_TRAINING && loopback ? trainingTdlib() : undefined;
function factory() {
  if (training) return training.factory;
  if (loopback || !library) throw new Error('TDLib is not available here');
  return loadTdlib(TDLIB_VERSION, () => ({ tdl, tdjson: join(library, 'libtdjson.dylib') })).factory;
}
channelWorker(port, { fetch: (url, init) => net.fetch(url, init), loopback,
  ...(home && { telegram: { home, factory, version: APP_VERSION } }) });
