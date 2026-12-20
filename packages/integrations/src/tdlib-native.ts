import type { TdClient, TdFactory, TdObject } from './telegram-account.js';

// The real TDLib (S6-11): libtdjson from prebuilt-tdlib through the tdl N-API addon, both pinned
// in package.json, the TDLib version in versions.json. Loading reads the library's own version
// with a synchronous execute: no client, no network. A library of another version is refused.
// The caller hands over the loaded tdl module and the path of libtdjson (`require('tdl')` and
// `require('prebuilt-tdlib').getTdjson()`), so this file works in the ESM tests and in the
// CommonJS bundle of the app alike.
interface Tdl {
  configure(options: { tdjson: string; verbosityLevel: number }): void;
  execute(request: TdObject): TdObject | null;
  createClient(options: unknown): {
    on(event: string, listener: (value: unknown) => void): void;
    invoke(request: TdObject): Promise<TdObject>;
    close(): Promise<void>;
  };
}
let loaded: { tdl: Tdl; version: string } | undefined;

/** Loads libtdjson once per process. TDLib's own log stays at fatal errors only. */
export function loadTdlib(pin: string, modules: () => { tdl: unknown; tdjson: string }): { version: string; factory: TdFactory } {
  if (!loaded) {
    const { tdl: module, tdjson } = modules();
    const tdl = module as Tdl;
    tdl.configure({ tdjson, verbosityLevel: 0 });
    const answer = tdl.execute({ _: 'getOption', name: 'version' });
    loaded = { tdl, version: typeof answer?.value === 'string' ? answer.value : '' };
  }
  if (!pin || loaded.version !== pin) throw new Error(`TDLib ${loaded.version || 'unknown'} is not the pinned ${pin || 'version'}`);
  const { tdl } = loaded;
  return {
    version: loaded.version,
    factory: options => {
      const client = tdl.createClient(options);
      const wrapped: TdClient = {
        on(event, listener) {
          client.on('update', value => listener(value as TdObject));
          // tdl reports a failed client as an error event: pass it on as TDLib's own error object.
          client.on('error', value => listener({ _: 'error', message: String((value as Error)?.message ?? value) }));
          void event;
        },
        invoke: request => client.invoke(request),
        close: () => client.close(),
      };
      return wrapped;
    },
  };
}
