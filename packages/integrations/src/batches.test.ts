import { expect, it, vi } from 'vitest';
import type { RoutedEvent } from '@flow/shared';
import { batches } from './batches.js';

const event = (title: string) => ({ title }) as RoutedEvent;
function cursor() {
  let value: string | null = null;
  return { read: () => value, save: (_previous: string | null, next: string) => { value = next; } };
}

it('fails the whole page when one of its events does not pass the check', async () => {
  const position = cursor(), publish = vi.fn(() => 'id');
  const poll = batches({ cursor: position, minutes: 1, onError: vi.fn(), publish,
    validate: item => { if (item.title.includes('secret')) throw new Error('Unsafe event'); } },
  async () => ({ next: 'at:1', more: false, events: [event('one'), event('secret')] }));
  await expect(poll.poll()).rejects.toThrow('Unsafe event');
  expect(publish).not.toHaveBeenCalled();
  expect(position.read()).toBeNull();
});
