import { pngData, type ScreenAction, type ScreenCommand, type ScreenView } from '@flow/shared';

export interface ReplayThread {
  play(resume?: { index: number; changed: boolean }): Promise<'done' | 'interrupted'>;
  interrupt(): Promise<void>;
  end(): Promise<void>;
}
export type OpenReplay = (runId: string, threadId: string, emit: (action: ScreenAction) => void,
  disconnected: () => void) => ReplayThread;
export interface ReplayWindow {
  render: (scene: ScreenAction['scene']) => Promise<Buffer>;
  snapshot: () => Promise<Buffer>;
  show: () => void;
  hide: () => void;
}
interface Active {
  id: string;
  pause: () => Promise<void>;
  release: () => Promise<void>;
}
type Resume = { index: number; changed: boolean };

// Action order comes exclusively from the bundled Codex transcript. This object
// serializes rendering and the handoff to a human, never chooses agent actions.
export function createPlayback(publish: (data: ScreenView) => void, log: (view: ScreenView, message: string) => void) {
  let revision = 0;
  let latest: ScreenView | undefined;
  let active: Active | undefined;

  async function play(runId: string, threadId: string, window: ReplayWindow, open: OpenReplay, signal: AbortSignal) {
    signal.throwIfAborted();
    if (active) throw new Error('Screen already held');
    let index = -1;
    let before: Buffer | undefined;
    let after: Buffer | undefined;
    let frame: Buffer | undefined;
    let state: ScreenView['state'] = 'running';
    let next: string | null = null;
    const actions: string[] = [];
    let drawing = Promise.resolve();
    let resume: Resume | undefined;
    let wait: Promise<Resume> | undefined;
    let wake: ((result: Resume) => void) | undefined;
    let fail!: (error: unknown) => void;
    const failure = new Promise<never>((_resolve, reject) => { fail = reject; });
    const abort = () => fail(signal.reason);
    const thread = open(runId, threadId, action => {
      if (signal.aborted || state !== 'running' || active?.id !== threadId) return;
      drawing = drawing.then(async () => {
        if (action.index !== index + 1 || action.scene !== ['cart', 'processing', 'receipt'][action.index]) {
          throw new Error('Invalid recording');
        }
        const image = await window.render(action.scene);
        signal.throwIfAborted();
        if (active?.id !== threadId) return;
        index = action.index;
        frame = image;
        if (index === 0) before = image;
        if (index === 2) after = image;
        next = action.next;
        emit(action.text);
      });
      void drawing.catch(fail);
    }, () => fail(new Error('Screen host disconnected')));
    function emit(message?: string) {
      if (message) actions.push(message);
      latest = {
        runId, threadId, state, revision: ++revision, mode: 'replay', actions: actions.slice(-24), next,
        frame: frame ? pngData.parse('data:image/png;base64,' + frame.toString('base64')) : null,
      };
      if (message) log(latest, message);
      publish(latest);
    }
    async function pause() {
      if (state !== 'running' || wait || !frame || index < 0) throw new Error('Cannot take over');
      state = 'pausing';
      wait = new Promise(resolve => { wake = resolve; });
      emit();
      try {
        await Promise.all([thread.interrupt(), drawing]);
        signal.throwIfAborted();
        if (active?.id !== threadId) throw new Error('Expired replay');
        window.show();
        state = 'paused';
        emit('Управление передано вам');
      } catch (error) { fail(error); throw error; }
    }
    async function release() {
      if (state !== 'paused' || !frame || !wake) throw new Error('Not paused');
      state = 'resuming';
      emit();
      try {
        const image = await window.snapshot();
        signal.throwIfAborted();
        if (active?.id !== threadId) throw new Error('Expired replay');
        const changed = !image.equals(frame);
        frame = image;
        window.hide();
        state = 'running';
        emit(changed ? 'Управление возвращено. Вид окна изменился' : 'Управление возвращено. Окно без изменений');
        wake({ index, changed });
        wake = undefined;
      } catch (error) { fail(error); throw error; }
    }
    signal.addEventListener('abort', abort, { once: true });
    active = { id: threadId, pause, release };
    try {
      emit();
      for (;;) {
        const result = await Promise.race([thread.play(resume), failure]);
        await Promise.race([drawing, failure]);
        if (result === 'interrupted' && !wait) throw new Error('Unexpected interruption');
        if (wait) {
          resume = await Promise.race([wait, failure]);
          wait = undefined;
        }
        if (result === 'done') break;
      }
      signal.throwIfAborted();
      if (!before || !after || before.equals(after)) throw new Error('Incomplete recording');
      state = 'done';
      next = null;
      emit();
      return { before, after };
    } catch (error) {
      frame = undefined;
      state = 'stopped';
      next = null;
      emit();
      throw error;
    } finally {
      active = undefined;
      signal.removeEventListener('abort', abort);
      await Promise.allSettled([thread.end(), drawing]);
    }
  }
  function current({ runId, threadId, revision }: ScreenCommand) {
    if (!active || active.id !== threadId || !latest || latest.runId !== runId ||
        latest.threadId !== threadId || latest.revision !== revision) throw new Error('Inactive screen');
    return active;
  }
  return {
    play,
    status: (id: string) => latest?.runId === id ? latest : null,
    takeover: (command: ScreenCommand) => current(command).pause(),
    release: (command: ScreenCommand) => current(command).release(),
    heldBy: () => active ? latest?.runId : undefined,
    invalidate(id: string) {
      if (latest?.runId !== id || latest.state !== 'done') return;
      latest = { ...latest, state: 'stopped', frame: null, next: null, revision: ++revision };
      publish(latest);
    },
    discard(id: string) {
      if (latest?.runId !== id || active) return;
      publish({ ...latest, state: 'stopped', frame: null, actions: [], next: null, revision: ++revision });
      latest = undefined;
    },
  };
}
