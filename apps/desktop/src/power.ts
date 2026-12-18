import type { RunSummary } from '@flow/shared';

interface Blocker {
  start(type: 'prevent-app-suspension'): number;
  stop(id: number): void;
}

export function keepRunsAwake(power: Blocker, reportFailure: () => void) {
  const active = new Set<string>();
  let blocker: number | undefined;
  function update() {
    try {
      if (active.size && blocker === undefined) blocker = power.start('prevent-app-suspension');
      if (!active.size && blocker !== undefined) {
        power.stop(blocker);
        blocker = undefined;
      }
    } catch { reportFailure(); }
  }
  return {
    changed(run: Pick<RunSummary, 'id' | 'status'>) {
      if (run.status === 'running') active.add(run.id);
      else active.delete(run.id);
      update();
    },
    close() {
      active.clear();
      update();
    },
  };
}
