import { ViewRefused } from '@flow/engine';

/**
 * What a request shows: a newer one of the same view takes the place of one that waits. `of` tells two apart, `order` says
 * which the person asked for later: what is done before the queue may take one longer than the next.
 */
export interface Look { view: string; of: string; order: number }

/**
 * Few git inspections at a time, and few that wait. S8-12: whoever walks the tree with the arrow keys asks for one
 * repository after another, so a waiting request gives way to a newer one of its view, and the last one is always answered.
 */
export function inspections(limit: number, waiting = 16) {
  let active = 0;
  const queue: { look?: Look; start: () => void; drop: () => void; result: Promise<unknown> }[] = [];
  async function finish<T>(work: () => Promise<T>) {
    try { return await work(); } finally {
      // The place goes straight to the next one: nobody can take it in between.
      const next = queue.shift();
      if (next) next.start(); else active--;
    }
  }
  return function inspection<T>(work: () => Promise<T>, look?: Look): Promise<T> {
    if (active < limit) {
      active++;
      return finish(work);
    }
    const at = look ? queue.findIndex(item => item.look?.view === look.view) : -1;
    if (at >= 0) {
      if (queue[at]!.look!.of === look!.of) return queue[at]!.result as Promise<T>;
      if (queue[at]!.look!.order > look!.order) return Promise.reject(new ViewRefused('replaced'));
      queue.splice(at, 1)[0]!.drop();
    }
    if (queue.length >= waiting) return Promise.reject(new ViewRefused('time'));
    let start = () => {}, drop = () => {};
    const result = new Promise<void>((resolve, reject) => { start = resolve; drop = () => reject(new ViewRefused('replaced')); }).then(() => finish(work));
    queue.push({ look, start, drop, result });
    return result;
  };
}
export type Inspection = ReturnType<typeof inspections>;
