import { randomUUID } from 'node:crypto';
import { gatewayDelivery, type GatewayAnswer, type GatewayFrame } from '@flow/shared';

export function gatewayRequests(deliver: (correlation: string, frame: GatewayFrame) => void) {
  const pending = new Map<string, (value?: GatewayAnswer) => void>();
  return {
    forward(frame: GatewayFrame) {
      const { ticket } = frame;
      if (pending.size >= 64) return Promise.resolve<GatewayAnswer>({ ticket, type: 'refused' });
      // Client tickets deduplicate invocations within a grant. A private, fresh
      // ID keeps late IPC responses separate even if a client reuses its ticket.
      const correlation = randomUUID();
      return new Promise<GatewayAnswer>(resolve => {
        const timer = setTimeout(() => finish(), 90_000);
        function finish(value?: GatewayAnswer) {
          clearTimeout(timer);
          pending.delete(correlation);
          resolve(value?.ticket === ticket ? value : { ticket, type: 'refused' });
        }
        pending.set(correlation, finish);
        try { deliver(correlation, frame); } catch { finish(); }
      });
    },
    receive(raw: unknown) {
      const result = gatewayDelivery.safeParse(raw);
      if (result.success) pending.get(result.data.correlation)?.(result.data.answer);
    },
    close() { for (const finish of pending.values()) finish(); },
  };
}
