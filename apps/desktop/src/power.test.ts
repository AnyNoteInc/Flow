import { expect, it, vi } from 'vitest';
import { keepRunsAwake } from './power';

it('prevents suspension only while a run is working and releases the last lock at shutdown', () => {
  const power = { start: vi.fn(() => 19), stop: vi.fn() };
  const guard = keepRunsAwake(power, vi.fn());
  for (const id of ['first', 'second']) guard.changed({ id, status: 'running' });
  guard.changed({ id: 'first', status: 'waiting' });
  expect(power.start).toHaveBeenCalledTimes(1);
  expect(power.stop).not.toHaveBeenCalled();
  guard.changed({ id: 'second', status: 'cancelled' });
  expect(power.stop).toHaveBeenCalledWith(19);
  guard.changed({ id: 'first', status: 'running' });
  guard.close();
  expect(power.stop).toHaveBeenCalledTimes(2);
});

it('never interrupts dispatch or cleanup on a platform error', () => {
  const report = vi.fn();
  const fail = () => { throw new Error('Power API unavailable'); };
  const guard = keepRunsAwake({ start: fail, stop: fail }, report);
  guard.changed({ id: 'sample', status: 'running' });
  guard.close();
  expect(report).toHaveBeenCalledTimes(1);
});
