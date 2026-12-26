import type { Storage } from '@flow/db';
import { activityFact, commChannel, type LogLine } from '@flow/shared';

// An unknown run cannot establish authorization after a reset. This also
// covers old log segments written before private progress events existed.
export function visibleLog(db: Storage | undefined, line: LogLine) {
  const readable = (id: string) => !!db && db.runs.visible(id);
  if (line.run && !readable(line.run)) return false;
  if (line.event === 'run.progress' && !line.run) return false;
  if (line.event !== 'activity.record') return true;
  // A record of the removed channels names its audience, so it no longer parses and stays hidden (S8-03).
  const fact = activityFact.safeParse(line.data?.fact);
  if (!fact.success) return false;
  const { runId, channel, mode } = fact.data;
  return !!db && db.runs.mode === mode && (!runId || readable(runId)) && !commChannel.safeParse(channel).success;
}
