import { expect, it, vi } from 'vitest';
import type { RoutedEvent } from '@flow/shared';
import { batches } from './batches.js';

const event = (title: string) => ({ title }) as RoutedEvent;
function cursor() {
  let value: string | null = null;
  return { read: () => value, save: (_previous: string | null, next: string) => { value = next; } };
}

it('skips an event that fails validation when a company source reports it, and moves on', async () => {
  const position = cursor(), published: string[] = [], rejected: string[] = [];
  const poll = batches({ cursor: position, minutes: 1, onError: vi.fn(), publish: item => { published.push(item.title); return item.title; },
    validate: item => { if (item.title.includes('secret')) throw new Error('Unsafe event'); },
    reject: item => rejected.push(item.title) }, async () => ({ next: 'at:1', more: false, events: [event('one'), event('secret'), event('two')] }));
  expect(await poll.poll()).toEqual(['one', 'two']);
  expect(rejected).toEqual(['secret']);
  expect(position.read()).toBe('at:1');
});

it('keeps failing the whole page for recorded sources', async () => {
  const position = cursor(), publish = vi.fn(() => 'id');
  const poll = batches({ cursor: position, minutes: 1, onError: vi.fn(), publish,
    validate: item => { if (item.title.includes('secret')) throw new Error('Unsafe event'); } },
  async () => ({ next: 'at:1', more: false, events: [event('one'), event('secret')] }));
  await expect(poll.poll()).rejects.toThrow('Unsafe event');
  expect(publish).not.toHaveBeenCalled();
  expect(position.read()).toBeNull();
});
