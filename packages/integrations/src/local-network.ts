import { Socket } from 'node:net';

/**
 * Check Node TCP destinations before DNS, including normalized calls from http, tls and fetch.
 * No addresses or payloads in logs. `permit` sees the host as the caller named it and the port.
 */
export function guardNetwork(permit: (host: string, port: number) => boolean, blocked: () => void) {
  const connect = Socket.prototype.connect;
  const guard = new Proxy(connect, {
    apply(target, socket, args: unknown[]) {
      const [first, second] = Array.isArray(args[0]) ? args[0] : args;
      const options = first && typeof first === 'object' ? first as { host?: unknown; port?: unknown; path?: unknown } : undefined;
      const host = options ? options.host : typeof second === 'string' ? second : undefined;
      const port = Number(options ? options.port : first);
      const pipe = (typeof options?.path === 'string' && !options.port) ||
        (typeof first === 'string' && !/^\d+$/.test(first));
      if (!pipe && (typeof host !== 'string' || !permit(host.toLowerCase(), port))) {
        blocked();
        throw new Error('External transport disabled');
      }
      return Reflect.apply(target, socket, args);
    },
  });
  Socket.prototype.connect = guard;
  return () => { if (Socket.prototype.connect === guard) Socket.prototype.connect = connect; };
}

/** Replay process only: loopback and local pipes. */
export function localNetwork(blocked: () => void) {
  return guardNetwork(host => host === '127.0.0.1' || host === '::1', blocked);
}

/** The host and port a company connection's HTTPS address reaches. */
export function endpointOf(address: string) {
  const url = new URL(address);
  return { host: url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase(), port: Number(url.port || 443) };
}
