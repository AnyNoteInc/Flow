import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

type Instance = Pick<Electron.App, 'setPath' | 'requestSingleInstanceLock'>;

// Chromium keys its single-instance lock by userData. No watcher, database,
// logger or keyring entry may be opened until the lock is held.
export function acquireProfile(app: Instance, home: string, enrollment: boolean) {
  const state = join(home, 'state');
  const profile = join(state, enrollment ? 'electron-enrollment' : 'electron');
  for (const path of [home, state, profile]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory()) throw new Error('Небезопасный путь профиля Electron.');
  }
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  return app.requestSingleInstanceLock();
}

type Cleanup = () => unknown;
// Always attempt the rest of the ordered finalizers, even after a synchronous
// exception (including a failed WAL checkpoint).
export async function finalize(groups: Cleanup[][]) {
  let failed = false;
  for (const group of groups) {
    const results = await Promise.allSettled(group.map(action => Promise.resolve().then(action)));
    if (results.some(result => result.status === 'rejected')) failed = true;
  }
  if (failed) throw new Error('Ошибка завершения сеанса.');
}

// A hung service must not keep the app open forever. After the limit the app
// quits as after a crash; SQLite and the run journal already recover from that.
export function protectQuit(cleanup: () => Promise<void>, quit: () => void, report: () => void, limitMs = 30_000) {
  let exiting = false;
  let readyToQuit = false;
  async function stop() {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Quit timeout')), limitMs); });
    try { await Promise.race([cleanup(), limit]); }
    catch { report(); }
    finally {
      clearTimeout(timer);
      readyToQuit = true;
      quit();
    }
  }
  return {
    exiting: () => exiting,
    beforeQuit(event: { preventDefault(): void }) {
      if (readyToQuit) return;
      event.preventDefault();
      if (exiting) return;
      exiting = true;
      void stop();
    },
  };
}
