import { audiences, type RunAccess, type Storage } from '@flow/db';
import { activityFact, commChannel, type LogLine } from '@flow/shared';

// An unknown run cannot establish authorization after a reset. This also
// covers old log segments written before private progress events existed.
export function visibleLog(db:Storage|undefined,grants:()=>RunAccess,line:LogLine) {
  const readable=(id:string)=>!!db && db.runs.visible(id,grants());
  if (line.run && !readable(line.run)) return false;
  if (line.event==='run.progress' && !line.run) return false;
  if (line.event!=='activity.record') return true;
  const fact=activityFact.safeParse(line.data?.fact);
  if (!fact.success) return false;
  const {audience,runId,channel,mode}=fact.data;
  if (!db || db.runs.mode!==mode || (runId && !readable(runId))) return false;
  if (!audience) return !commChannel.safeParse(channel).success;
  return audiences(mode,grants()).includes(audience);
}
