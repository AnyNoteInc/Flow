// There is one screen per desktop. A waiter owns nothing until the previous
// window has actually closed, even if its AbortSignal has already fired.
export function createScreenLock() {
  type Entry = { start: () => void; cancel: () => void };
  const queue: Entry[] = [];
  let held = false;
  function pump() {
    if (held) return;
    const next = queue.shift();
    if (next) next.start();
  }
  function acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Entry = {
        start() {
          held = true;
          signal.removeEventListener('abort', waiter.cancel);
          resolve(() => { held = false; pump(); });
        },
        cancel() {
          const index = queue.indexOf(waiter);
          if (index >= 0) queue.splice(index, 1);
          reject(signal.reason);
        },
      };
      queue.push(waiter);
      signal.addEventListener('abort', waiter.cancel, { once: true });
      pump();
    });
  }
  return async function withScreen<T>(signal: AbortSignal, work: () => Promise<T>) {
    const release = await acquire(signal);
    try {
      signal.throwIfAborted();
      return await work();
    } finally { release(); }
  };
}
