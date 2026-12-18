import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createScreenReplay } from '../src/screen.js';
import fixture from './fixtures/workflow.json' with { type: 'json' };

it('rejects interrupts once the remote turn has finished, including the last receipt frame', async () => {
  const send = vi.fn();
  const home = process.cwd();
  const turns = structuredClone(fixture.turns);
  for (const turn of turns) {
    turn.comments?.forEach((comment, i) => { comment.at = i + 1; });
    turn.duration = 12;
  }
  const player = createScreenReplay({ version: 'test', home, cwd: () => home, fixture: { turns }, send });
  const key = { runId: randomUUID(), threadId: randomUUID() };
  try {
    expect(await player.play({ id: 'turn', method: 'screenPlay', ...key })).toBe('done');
    expect(send).toHaveBeenCalledTimes(3);
    await expect(player.stop({ id: 'stop', method: 'screenInterrupt', ...key })).rejects.toMatchObject({ code: 'busy' });
  } finally { await player.close(); }
});
