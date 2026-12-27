import { execFileSync } from 'node:child_process';

/** What names a process for sure: a number alone may already belong to another one. */
export interface ProcessFacts { parent: number; group: number; started: string }
/** `ps` of the system, not of PATH, in one language. */
function look(pid: number): ProcessFacts | undefined {
  if (process.platform === 'win32') return;
  try {
    const line = execFileSync('/bin/ps', ['-o', 'ppid=,pgid=,lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, env: { LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] });
    const [, parent, group, started] = /^\s*(\d+)\s+(\d+)\s+(\S.*\S)\s*$/.exec(line) ?? [];
    return started ? { parent: Number(parent), group: Number(group), started } : undefined;
  } catch { /* There is no such process. */ }
}

/**
 * The programs of the person that one gateway runs, each the leader of a group of its own (S8-06). When the gateway is gone, the core
 * ends what is left of them: only a group whose leader it saw as a child of this gateway, and which still began at the same moment.
 */
export function programGroups(parent: () => number | undefined, system: { look: typeof look; kill: (pid: number, signal: NodeJS.Signals) => unknown } =
  { look, kill: (pid, signal) => process.kill(pid, signal) }) {
  const groups = new Map<number, string>();
  return {
    started(pid: number) {
      const gateway = parent();
      if (!gateway || !Number.isInteger(pid) || pid < 2 || pid === process.pid || pid === gateway) return;
      const facts = system.look(pid);
      if (facts?.parent === gateway && facts.group === pid) groups.set(pid, facts.started);
    },
    ended: (pid: number) => { groups.delete(pid); },
    size: () => groups.size,
    sweep() {
      for (const [pid, started] of groups) {
        const facts = system.look(pid);
        if (facts?.group === pid && facts.started === started) try { system.kill(-pid, 'SIGKILL'); } catch { /* Nobody is left in the group. */ }
      }
      groups.clear();
    },
  };
}
