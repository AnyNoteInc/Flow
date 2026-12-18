import { pngData, type WorkspaceLocation, type ScreenAction, type ScreenCommand, type ScreenView } from '@flow/shared';

export interface ReplayThread {
  play(resume?: { index: number; changed: boolean }, onResume?: () => void): Promise<'done' | 'interrupted'>;
  interrupt(): Promise<boolean | void>;
  end(): Promise<void>;
}
export type OpenReplay = (runId: string, threadId: string, emit: (action: ScreenAction) => void,
  disconnected: () => void, workspace?: WorkspaceLocation) => ReplayThread;
export interface ReplayWindow {
  render: (scene: ScreenAction['scene']) => Promise<Buffer>;
  snapshot: () => Promise<Buffer>;
  show: () => void;
  hide: () => void;
}
interface Active {
  id: string;
  firstRevision: number;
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
    let turn: ReturnType<ReplayThread['play']> | undefined;
    let resumed: (() => void) | undefined;
    let resume: Resume | undefined;
    let wait: Promise<Resume> | undefined;
    let wake: ((result: Resume) => void) | undefined;
    let fail!: (error: unknown) => void;
    const failure = new Promise<never>((_resolve, reject) => { fail = reject; });
    // The terminal state may win a race against a late IPC or abort callback.
    // Observe this rejection even after the last race has completed.
    void failure.catch(() => {});
    const abort = () => fail(signal.reason);
    const thread = open(runId, threadId, action => {
      if (signal.aborted || (state !== 'running' && state !== 'pausing') || active?.id !== threadId) return;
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
      const current = turn;
      if (!current || state !== 'running' || wait || !frame || index < 0) throw new Error('Cannot take over');
      state = 'pausing';
      let finished = false;
      wait = new Promise(resolve => { wake = resolve; });
      emit();
      try {
        // A final action may be in flight until the host actually interrupts.
        // Only an interrupted turn can grant the window to a human.
        const [outcome, accepted] = await Promise.race([Promise.all([current, thread.interrupt()]), failure]);
        finished = outcome === 'done';
        if (finished) throw new Error('Turn already completed');
        if (accepted === false) throw new Error('Not interrupted');
        await Promise.race([drawing, failure]);
        signal.throwIfAborted();
        if (active?.id !== threadId) throw new Error('Expired replay');
        window.show();
        state = 'paused';
        emit('Управление передано вам');
      } catch (error) {
        if (!finished && active?.id === threadId && state === 'pausing') fail(error);
        throw error;
      }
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
        if (index === 2) after = image;
        window.hide();
        const ready = new Promise<void>(resolve => { resumed = resolve; });
        wake({ index, changed });
        wake = undefined;
        await Promise.race([ready, failure]);
      } catch (error) { fail(error); throw error; }
    }
    signal.addEventListener('abort', abort, { once: true });
    active = { id: threadId, firstRevision: revision + 1, pause, release };
    try {
      emit();
      for (;;) {
        const previous = resume;
        turn = thread.play(previous, previous ? () => {
          if (active?.id !== threadId || state !== 'resuming' || signal.aborted || !resumed) return;
          active.firstRevision = revision + 1;
          state = 'running';
          emit(previous.changed ? 'Управление возвращено. Вид окна изменился' : 'Управление возвращено. Окно без изменений');
          resumed();
          resumed = undefined;
        } : undefined);
        const result = await Promise.race([turn, failure]);
        turn = undefined;
        await Promise.race([drawing, failure]);
        if (resumed) throw new Error('Missing resume acknowledgement');
        if (result === 'done') break;
        if (!wait) throw new Error('Unexpected interruption');
        resume = await Promise.race([wait, failure]);
        wait = undefined;
      }
      signal.throwIfAborted();
      if (!before || !after || before.equals(after)) throw new Error('Incomplete recording');
      state = 'done';
      next = null;
      emit();
      return { before, after };
    } catch (error) {
      fail(error);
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
  function current({ runId, threadId, revision }: ScreenCommand, taking = false) {
    if (!active || active.id !== threadId || !latest || latest.runId !== runId ||
        latest.threadId !== threadId || revision > latest.revision || revision < active.firstRevision ||
        (latest.revision !== revision && (!taking || latest.state !== 'running'))) throw new Error('Inactive screen');
    return active;
  }
  return {
    play,
    status: (id: string) => latest?.runId === id ? latest : null,
    takeover: (command: ScreenCommand) => current(command, true).pause(),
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
