import { chmod, lstat, mkdir, rm } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import {
  localProtocolVersion, localRequest, localResponse, type ImageMirror, type LocalRequest, type LocalResources, type LocalResponse,
  type LocalServerStatus,
} from '@flow/shared';
import type { SecretStore } from './secrets.js';
import { LocalError, type Logger } from './supervisor.js';

const MAX_LINE = 64 * 1024;

/** What the protocol drives. Pairing and the agent login arrive with the core (S6-04) and the agent service (S6-05). */
export interface LocalControl {
  version: string;
  status(): LocalServerStatus;
  enable(resources: LocalResources, mirror: ImageMirror | undefined): Promise<void>;
  disable(erase: boolean): Promise<void>;
  resize(resources: LocalResources): Promise<void>;
  secrets: SecretStore;
  pair?(): Promise<{ server: string; ca: string; code: string }>;
  login?(): Promise<{ url: string; code: string; expiresAt: string }>;
  logout?(): Promise<void>;
}

async function stale(path: string) {
  // Another flow-local still answers on this socket: refuse to take it over.
  return new Promise<boolean>(resolve => {
    const probe = connect(path);
    probe.once('connect', () => { probe.destroy(); resolve(false); });
    probe.once('error', () => resolve(true));
  });
}

export async function startLocalServer(options: { socket: string; control: LocalControl; logger: Logger }): Promise<{ close(): Promise<void> }> {
  const { socket, control, logger } = options;
  await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
  await chmod(dirname(socket), 0o700);
  const folder = await lstat(dirname(socket));
  if (!folder.isDirectory() || folder.isSymbolicLink() || (folder.mode & 0o077) !== 0) throw new Error('Unsafe socket folder');
  if (process.getuid && folder.uid !== process.getuid()) throw new Error('The socket folder belongs to another user');
  const existing = await lstat(socket).catch(() => undefined);
  if (existing) {
    if (!existing.isSocket()) throw new Error('Something else occupies the socket path');
    if (!(await stale(socket))) throw new Error('flow-local is already running');
    await rm(socket);
  }

  async function handle(request: LocalRequest): Promise<LocalResponse> {
    const id = request.id;
    switch (request.type) {
      case 'hello': return { type: 'hello', id, protocol: localProtocolVersion, version: control.version };
      case 'status': return { type: 'status', id, status: control.status() };
      case 'enable': await control.enable(request.resources, request.mirror); return { type: 'status', id, status: control.status() };
      case 'disable': await control.disable(request.erase); return { type: 'status', id, status: control.status() };
      case 'resources': await control.resize(request.resources); return { type: 'status', id, status: control.status() };
      case 'secret.set': await control.secrets.set(request.name, request.value); return { type: 'ok', id };
      case 'secret.delete': await control.secrets.delete(request.name); return { type: 'ok', id };
      case 'secret.list': return { type: 'secrets', id, names: await control.secrets.list() };
      case 'pair': {
        if (!control.pair) return { type: 'error', id, code: 'state' };
        return { type: 'paired', id, ...(await control.pair()) };
      }
      case 'agent.login': {
        if (!control.login) return { type: 'error', id, code: 'state' };
        return { type: 'login', id, ...(await control.login()) };
      }
      case 'agent.logout': {
        if (!control.logout) return { type: 'error', id, code: 'state' };
        await control.logout();
        return { type: 'ok', id };
      }
    }
  }

  function serve(client: Socket) {
    let buffer = '';
    let greeted = false;
    let chain = Promise.resolve();
    const send = (response: LocalResponse) => {
      if (!client.destroyed) client.write(JSON.stringify(localResponse.parse(response)) + '\n');
    };
    const refuse = () => {
      // An id is not trusted from an invalid message; the zero id marks a protocol refusal.
      send({ type: 'error', id: '00000000-0000-4000-8000-000000000000', code: 'protocol' });
      client.end();
    };
    client.setEncoding('utf8');
    client.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE && !buffer.includes('\n')) { refuse(); return; }
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.length > MAX_LINE) { refuse(); return; }
        let parsed: ReturnType<typeof localRequest.safeParse>;
        try { parsed = localRequest.safeParse(JSON.parse(line)); } catch { refuse(); return; }
        if (!parsed.success) { refuse(); return; }
        const request = parsed.data;
        if (!greeted && request.type !== 'hello') { refuse(); return; }
        greeted = true;
        // Requests of one connection are answered in order.
        chain = chain.then(async () => {
          try {
            send(await handle(request));
          } catch (error) {
            const code = error instanceof LocalError ? (error.problem === 'virtualization' ? 'virtualization' : 'state')
              : /Keychain/.test((error as Error).message) ? 'keychain' : 'internal';
            logger.log('warn', 'local.request.failed', 'Запрос десктопа не выполнен', { source: 'local-host', data: { type: request.type, code } });
            send({ type: 'error', id: request.id, code });
          }
        });
      }
    });
    client.on('error', () => client.destroy());
  }

  const server: Server = createServer(serve);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // The umask makes the socket 0600 from its first moment, not only after chmod. The socket file
    // is bound during listen(), so the umask is restored right after the call.
    const previous = process.umask(0o177);
    try { server.listen(socket, () => resolve()); } finally { process.umask(previous); }
  });
  await chmod(socket, 0o600);
  return {
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(socket, { force: true });
    },
  };
}
