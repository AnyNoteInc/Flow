import { Socket } from 'node:net';

// Replay process only. Check Node TCP destinations before DNS, including
// normalized calls from http, tls and fetch. No addresses or payloads in logs.
export function localNetwork(blocked: () => void) {
  const connect = Socket.prototype.connect;
  const guard = new Proxy(connect, {
    apply(target, socket, args: unknown[]) {
      const [first, second] = Array.isArray(args[0]) ? args[0] : args;
      const options = first && typeof first === 'object' ? first : undefined;
      const host = options ? options.host : typeof second === 'string' ? second : undefined;
      const pipe = (typeof options?.path === 'string' && !options.port) ||
        (typeof first === 'string' && !/^\d+$/.test(first));
      if (!pipe && host !== '127.0.0.1' && host !== '::1') {
        blocked();
        throw new Error('External transport disabled');
      }
      return Reflect.apply(target, socket, args);
    },
  });
  Socket.prototype.connect = guard;
  return () => { if (Socket.prototype.connect === guard) Socket.prototype.connect = connect; };
}
