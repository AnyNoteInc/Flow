import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

const { createExecutionTransformer, resizeQueue } = createRequire(import.meta.url)('../runtime/launcher.cjs') as {
  createExecutionTransformer: () => ((input: string, write: boolean) => string) & { restore: (token: unknown) => boolean };
  resizeQueue: (queue: Queue, delta: number) => void;
};

// Model the pinned queue's unconditional resolveNext in dequeue and remove.
// scripts/probe.mjs also exercises the adapter against the actual n8n class.
class Queue {
  queue: string[] = [];
  released: string[] = [];
  constructor(public capacity: number) {}
  get currentCapacity() { return this.capacity; }
  getAll() { return new Set(this.queue); }
  enqueue(id: string) { if (--this.capacity < 0) this.queue.push(id); }
  dequeue() { this.capacity++; this.resolveNext(); }
  remove(id: string) { this.queue.splice(this.queue.indexOf(id), 1); this.dequeue(); }
  resolveNext() {
    const item = this.queue.shift();
    if (item) this.released.push(item);
  }
}

it('drains excess permits before waking FIFO waiters and handles a cancelled waiter', () => {
  const q = new Queue(4);
  for (const key of ['1', '2', '3', '4']) q.enqueue(key);
  resizeQueue(q, -2);
  const guard = q.resolveNext;
  q.enqueue('5');
  q.enqueue('6');
  q.remove('5');
  q.dequeue();
  q.dequeue();
  expect(q.released).toEqual([]);
  q.dequeue();
  expect(q.released).toEqual(['6']);
  for (const key of ['7', '8', '9']) q.enqueue(key);
  resizeQueue(q, 2);
  expect(q.resolveNext).toBe(guard);
  expect(q.released).toEqual(['6', '7', '8']);
  q.dequeue();
  expect(q.released).toEqual(['6', '7', '8', '9']);
  expect(q.capacity).toBe(0);
});

it.each(['[{"data":"1"},{"resumeToken":"2"},"sample"]', '[{"error":"1"}, "resumeToken"]'])(
  'leaves non-waiting flatted data byte-for-byte unchanged (%s)', value => {
    const transform = createExecutionTransformer();
    expect(transform(value, true)).toBe(value);
    expect(transform(value, false)).toBe(value);
  });

it('validates the actual root reference and restores it only within its original process', () => {
  const transform = createExecutionTransformer();
  const token = 'a'.repeat(64);
  const data = JSON.stringify([{ resumeToken: '1', data: '2' }, token, { resumeToken: '3' }, 'sample']);
  const saved = transform(data, true);
  expect(saved).not.toContain(token);
  expect(transform(saved, false)).toBe(data);
  expect(createExecutionTransformer()(saved, false)).not.toContain(token);
  for (const index of ['0', '2', '3', '4', 1, null]) {
    expect(() => transform(JSON.stringify([{ resumeToken: index }, token, [token], 'short']), true)).toThrow();
  }
});


it('rejects copies in keys and values without registering the rejected token', () => {
  const token = 'b'.repeat(64);
  const reference = createExecutionTransformer()(JSON.stringify([{ resumeToken: '1' }, token]), true);
  for (const copy of [{ [token]: '2' }, 'extra ' + token]) {
    const transform = createExecutionTransformer();
    expect(() => transform(JSON.stringify([{ resumeToken: '1' }, token, copy]), true)).toThrow('Unexpected token copy');
    expect(transform(reference, false)).not.toContain(token);
  }
});

it('restores a token the core hands back after a restart and nothing else', () => {
  const token = 'c'.repeat(64);
  const saved = createExecutionTransformer()(JSON.stringify([{ resumeToken: '1' }, token]), true);
  const restarted = createExecutionTransformer();
  expect(restarted(saved, false)).not.toContain(token);
  for (const wrong of ['C'.repeat(64), 'c'.repeat(63), 'd'.repeat(64) + 'c', 42, null]) expect(restarted.restore(wrong)).toBe(false);
  expect(restarted(saved, false)).not.toContain(token);
  expect(restarted.restore('d'.repeat(64))).toBe(true);
  expect(restarted(saved, false)).not.toContain(token);
  expect(restarted.restore(token)).toBe(true);
  expect(JSON.parse(restarted(saved, false))[1]).toBe(token);
});
