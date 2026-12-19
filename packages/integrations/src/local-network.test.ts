import { Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { localNetwork } from './local-network.js';

it('counts forbidden connections before any socket or lookup and permits loopback', () => {
  const underlying = vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket) { return this; });
  const blocked = vi.fn();
  const dispose = localNetwork(blocked);
  try {
    const client = new Socket();
    expect(() => client.connect({ host: 'outside.invalid', port: 443 })).toThrow();
    expect(() => client.connect(443, '192.0.2.1')).toThrow();
    expect(blocked).toHaveBeenCalledTimes(2);
    expect(underlying).not.toHaveBeenCalled();
    client.connect(8080, '127.0.0.1');
    expect(underlying).toHaveBeenCalledOnce();
    client.destroy();
  } finally { dispose(); underlying.mockRestore(); }
});
