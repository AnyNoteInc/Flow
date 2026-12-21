import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import type { CommTarget } from '@flow/shared';
import type { commCalendar } from './comm-calendar';
import type { Handlers } from './gateway';

export function privateFields(redactor: Redactor, value: unknown): boolean {
  if (typeof value === 'string') return redactor.containsSecret(value);
  return !!value && typeof value === 'object' && Object.values(value).some(v => privateFields(redactor,v));
}
type Store = ReturnType<Storage['comms']>;
interface Options {
  db: Storage; redactor: Redactor;
  /** The signed-in owner of this window's session, or an error. */
  user: (generation: number) => string;
  allowed: (store: Store, target: CommTarget) => boolean;
  grants: () => Parameters<Storage['runs']['visible']>[1];
  calendar: (store: Store) => ReturnType<typeof commCalendar>;
  rulesChanged: () => void;
}
/** What «Связь» reads and sets the same way for recorded and for company channels. */
export function commReading({ db, redactor, user, allowed, grants, calendar, rulesChanged }: Options): Handlers {
  return {
    'comms.history':({generation,id,digest,version})=>{
      const store=db.comms(user(generation));
      const item=store.get(id);
      if (item.digest!==digest || item.version!==version || !allowed(store,item.target) || privateFields(redactor,item))
        throw new Error('Stale conversation');
      const history=store.history(id);
      const access=grants();
      const runs=history.runs.filter(run=>db.runs.visible(run,access));
      const entries=history.entries.map(entry=>entry.runId && !runs.includes(entry.runId)?
        {...entry,runId:undefined}:entry);
      return {entries,runs};
    },
    'comms.rules': ({generation}) => {
      const view = calendar(db.comms(user(generation))).read();
      if (privateFields(redactor,view)) throw new Error('Private digest');
      return view;
    },
    'comms.setRules': ({generation,rules}) => {
      calendar(db.comms(user(generation))).update(rules);
      rulesChanged();
      return null;
    },
    'comms.list': query => {
      const store = db.comms(user(query.generation));
      const list = store.list(query, target => allowed(store, target));
      if (privateFields(redactor, list)) throw new Error('Access denied');
      return list;
    },
  };
}
