import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, onTestFinished, vi } from 'vitest';
import { programGroups, type ProcessFacts } from './program-groups';

const facts = (change: Partial<ProcessFacts> = {}): ProcessFacts => ({ parent: 10, group: 20, started: 'Sun Dec 27 10:00:00 2026', ...change });
function setup(look: (pid: number) => ProcessFacts | undefined) {
  const kill = vi.fn();
  return { kill, groups: programGroups(() => 10, { look, kill }) };
}

it('ends a group only when it is certainly the one the gateway started', () => {
  let now: ProcessFacts | undefined = facts();
  const { groups, kill } = setup(() => now);
  groups.started(20);
  // The gateway is gone, so its child has another parent. The start time still names it.
  now = facts({ parent: 1 });
  groups.sweep();
  expect(kill.mock.calls).toEqual([[-20, 'SIGKILL']]);
  groups.sweep();
  expect(kill).toHaveBeenCalledOnce();
});

it.each<[string, ProcessFacts | undefined, ProcessFacts | undefined]>([
  ['the number belongs to a later process', facts(), facts({ parent: 1, started: 'Sun Dec 27 10:00:05 2026' })],
  ['it is no leader of a group any more', facts(), facts({ group: 7 })],
  ['it ended', facts(), undefined],
  ['it was never a child of the gateway', facts({ parent: 11 }), facts({ parent: 11 })],
  ['it was in a group of others', facts({ group: 19 }), facts({ group: 19 })],
  ['it was gone before anybody looked', undefined, facts()],
])('signals nobody when %s', (_, before, after) => {
  let now = before;
  const { groups, kill } = setup(() => now);
  groups.started(20);
  now = after;
  groups.sweep();
  expect(kill).not.toHaveBeenCalled();
});

it('forgets a program that ended by itself, and trusts no gateway without a number or an impossible one', () => {
  const { groups, kill } = setup(() => facts());
  groups.started(20);
  groups.ended(20);
  for (const pid of [0, 1, -5, process.pid]) groups.started(pid);
  groups.sweep();
  const nobody = programGroups(() => undefined, { look: () => facts(), kill });
  nobody.started(20);
  nobody.sweep();
  expect(kill).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('knows a real process by its parent, group and start', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  onTestFinished(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* Ended. */ } });
  const groups = programGroups(() => process.pid);
  groups.started(child.pid!);
  expect(groups.size()).toBe(1);
  groups.sweep();
  expect(await once(child, 'exit')).toEqual([null, 'SIGKILL']);
});
