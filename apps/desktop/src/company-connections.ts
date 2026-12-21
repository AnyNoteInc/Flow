import {
  connectionEndpoint, connectionSecretName, connectionSecretRefs, singleConnectionKinds,
  type CompanyConnectionRemove, type CompanyConnectionSave, type CompanyConnectionView, type ConnectionSecretSlot, type ServiceConnection,
} from '@flow/shared';
import type { Handlers } from './gateway';
import type { Vault } from './secrets';

interface Store {
  list(): CompanyConnectionView[];
  get(name: string): CompanyConnectionView | undefined;
  save(connection: ServiceConnection, expected: number | null): CompanyConnectionView;
  remove(name: string, expected: number): CompanyConnectionView;
}
interface Options {
  store: Store;
  vault: Pick<Vault, 'put' | 'remove'>;
  /** Readers, transports and tools reload connections after a change. */
  changed: (before?: ServiceConnection, after?: ServiceConnection) => void;
  /** Ends a session kept outside the document, while its secrets are still there. */
  leave?: (connection: ServiceConnection) => Promise<{ remote: boolean }>;
}

// S6-15: a secret and its address are stored in two places, one after the other. While a connection is
// being replaced, and for anyone who began reading before that, they may not belong together, so the secret
// is not given out. An odd count means that a replacement is going on.
const replacements = new Map<string, number>();
const step = (name: string) => replacements.set(name, (replacements.get(name) ?? 0) + 1);
/** Reads a secret of a connection for a request to the address of `connection`, and only while it is that connection's. */
export async function secretFor<T>(connection: Pick<ServiceConnection, 'name'>, read: () => Promise<T>): Promise<T> {
  const before = replacements.get(connection.name) ?? 0;
  if (before % 2) throw new Error('Connection is being replaced');
  const value = await read();
  if ((replacements.get(connection.name) ?? 0) !== before) throw new Error('Connection was replaced');
  return value;
}

const slots = (connection: ServiceConnection) => Object.keys(connectionSecretRefs(connection)) as ConnectionSecretSlot[];

// S6-17.1: the core owns company connections. A secret value comes once from the editor,
// goes to the OS keychain under the name the core gives it and never comes back. A connection
// whose address or CA changes must get every secret again, so an edit cannot send a stored
// token to another server.
export function companyConnections({ store, vault, changed, leave }: Options) {
  let previous: Promise<unknown> = Promise.resolve();
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const result = previous.then(action);
    previous = result.then(() => undefined, () => undefined);
    return result;
  }

  const save = (input: CompanyConnectionSave) => serial(async () => {
    const { connection, expected, secrets } = input;
    const current = store.get(connection.name);
    if (expected === null && current) return { ok: false as const, problem: 'nameTaken' as const };
    if (expected !== (current?.revision ?? null)) return { ok: false as const, problem: 'stale' as const };
    if (current && current.connection.kind !== connection.kind) return { ok: false as const, problem: 'nameTaken' as const };
    if (!current && store.list().length >= 64) return { ok: false as const, problem: 'limit' as const };
    if (!current && (singleConnectionKinds as readonly string[]).includes(connection.kind) &&
      store.list().some(item => item.connection.kind === connection.kind)) return { ok: false as const, problem: 'kindTaken' as const };
    const kept = current && connectionEndpoint(current.connection) === connectionEndpoint(connection) ? slots(current.connection) : [];
    const needed = slots(connection);
    if (needed.some(slot => secrets[slot] === undefined && !kept.includes(slot)))
      return { ok: false as const, problem: 'secretRequired' as const };
    step(connection.name);
    try { return await replace(current, connection, expected, secrets, needed); } finally { step(connection.name); }
  });
  async function replace(current: CompanyConnectionView | undefined, connection: ServiceConnection, expected: number | null,
    secrets: CompanyConnectionSave['secrets'], needed: ConnectionSecretSlot[]) {
    // Whatever stops the application in between, a secret never stays with an address it was not entered for:
    // a new address first loses the old secrets, then gets saved, then gets its own (S6-15).
    const moved = !!current && connectionEndpoint(current.connection) !== connectionEndpoint(connection);
    const put = async () => {
      for (const slot of needed) {
        const value = secrets[slot];
        if (value !== undefined) await vault.put(connectionSecretName(connection.name, slot), value);
      }
    };
    const drop = async (list: ConnectionSecretSlot[]) => { for (const slot of list) await vault.remove(connectionSecretName(connection.name, slot)); };
    let item: CompanyConnectionView;
    if (moved) {
      try { await drop(slots(current.connection)); } catch { return { ok: false as const, problem: 'keychain' as const }; }
      item = store.save(connection, expected);
      try { await put(); } catch {
        changed(current.connection, item.connection);
        return { ok: false as const, problem: 'secretLost' as const };
      }
    } else {
      try { await put(); } catch { return { ok: false as const, problem: 'keychain' as const }; }
      try { item = store.save(connection, expected); } catch (error) {
        if (!current) await drop(needed).catch(() => undefined);
        throw error;
      }
    }
    // A slot the connection no longer uses, such as a password after switching to Negotiate.
    for (const slot of current ? slots(current.connection).filter(slot => !needed.includes(slot)) : []) {
      await vault.remove(connectionSecretName(connection.name, slot)).catch(() => undefined);
    }
    changed(current?.connection, item.connection);
    return { ok: true as const, item };
  }

  const remove = ({ name, expected }: CompanyConnectionRemove) => serial(async () => {
    const current = store.get(name);
    if (!current || current.revision !== expected) return { ok: false as const, problem: 'stale' as const };
    // The document goes first: from here on nothing uses the connection.
    store.remove(name, expected);
    changed(current.connection, undefined);
    const ended = await leave?.(current.connection).catch(() => ({ remote: false }));
    let left = false;
    for (const slot of slots(current.connection)) {
      await vault.remove(connectionSecretName(name, slot)).catch(() => { left = true; });
    }
    return left ? { ok: false as const, problem: 'keychain' as const } : { ok: true as const, ...(ended && !ended.remote && { session: 'left' as const }) };
  });

  const handlers: Handlers = {
    'company.connections.list': () => store.list(),
    'company.connections.save': save,
    'company.connections.remove': remove,
  };
  return { handlers, list: () => store.list(), get: (name: string) => store.get(name) };
}
