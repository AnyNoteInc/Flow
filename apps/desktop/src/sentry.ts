import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { powerMonitor, utilityProcess } from 'electron';
import { createSentryPoller } from '@flow/integrations';
import { connectorRequest, connectorResponse, type RoutedEvent, type SentryPage } from '@flow/shared';
import type { Storage } from '@flow/db';
import type { SessionLogger } from '@flow/logging';

export function startSentry(home: string, db: Storage, logs: SessionLogger,
  route: (event: RoutedEvent) => string | undefined, status: (online: boolean) => void) {
  let worker: Electron.UtilityProcess | undefined;
  let pending: { id: string; accept: (value?: SentryPage) => void } | undefined;
  let closed = false;
  const stop = () => {
    pending?.accept();
    pending = undefined;
    worker?.kill();
    worker = undefined;
  };

  function spawn() {
    const child = utilityProcess.fork(join(__dirname, 'connectors.cjs'), [], {
      serviceName: 'Flow Connectors', cwd: home, stdio: 'ignore',
      env: { HOME: home, USERPROFILE: home, FLOW_CONNECTOR_MODE: 'replay',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    });
    child.on('message', raw => {
      if (worker !== child || !pending || closed) return;
      const parsed = connectorResponse.safeParse(raw);
      if (!parsed.success || parsed.data.id !== pending.id || parsed.data.type !== 'sentryPage') return stop();
      pending.accept(parsed.data.page);
    });
    child.once('exit', () => {
      if (worker !== child) return;
      worker = undefined;
      pending?.accept();
      if (!closed) status(false);
    });
    worker = child;
    return child;
  }

  function read(after: string | null, inject: boolean) {
    if (pending || closed) throw new Error('Connector not available');
    const child = worker ?? spawn();
    const id = randomUUID();
    const message = connectorRequest.parse({ type: 'readSentry', after, inject, id });
    return new Promise<SentryPage>((resolve, reject) => {
      const timer = setTimeout(stop, 10_000);
      pending = { id, accept(value) {
        clearTimeout(timer);
        pending = undefined;
        if (!value) { reject(new Error('Connector unavailable')); return; }
        status(true);
        resolve(value);
      } };
      try { child.postMessage(message); } catch { stop(); }
    });
  }
  const poller = createSentryPoller({
    minutes: 1, cursor: db.sentry, read, publish: route,
    onError: () => {
      if (closed) return;
      status(false);
      logs.log('warn', 'sentry.poll.failed', 'Опрос Sentry прервался. Повторим с последней сохранённой позиции.',
        { source: 'connectors' });
    },
  });
  const resume = () => { void poller.resume(); };
  powerMonitor.on('resume', resume);
  powerMonitor.on('suspend', poller.suspend);
  resume();
  return {
    async sample() {
      const [id] = await poller.poll(true);
      if (!id) throw new Error('Sample not delivered');
      return id;
    },
    async close() {
      closed = true;
      powerMonitor.off('resume', resume);
      powerMonitor.off('suspend', poller.suspend);
      stop();
      await poller.close();
    },
  };
}
