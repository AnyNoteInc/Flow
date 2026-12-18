import { CodexError, CodexSession, replayTransport } from '@flow/codex-client';
import { screenAction, type HostMessage, type HostRequest } from '@flow/shared';

type Play = Extract<HostRequest, { method: 'screenPlay' }>;
type Stop = Extract<HostRequest, { method: 'screenInterrupt' | 'screenEnd' }>;
interface Options {
  home: string;
  version: string;
  fixture: unknown;
  cwd: (run: string, workspace: Play['workspace']) => string;
  send: (message: HostMessage) => void;
}

// Only instantiated when the utility process receives a bundled test transcript.
// No screenshot, worktree contents or user-provided prompt enters the recording.
export function createScreenReplay({ home, version, fixture, cwd, send }: Options) {
  interface Playback {
    runId: string;
    threadId: string;
    remote?: string;
    index: number;
    paused: boolean;
    playing: boolean;
    client: CodexSession;
  }
  let current: Playback | undefined;
  function matches(input: Play | Stop) {
    if (!current || current.runId !== input.runId || current.threadId !== input.threadId) {
      throw new CodexError('unauthorized');
    }
    return current;
  }
  function open(request: Play) {
    if (current || !fixture) throw new CodexError('busy');
    const { runId, threadId } = request;
    const path = cwd(runId, request.workspace);
    const client = new CodexSession(replayTransport(home, version, fixture), {
      cwd: path, version, home,
      onCommentary(remote, text) {
        const item = current;
        if (!item || item.client !== client || item.paused || (item.remote && item.remote !== remote)) return;
        try {
          const action = screenAction.parse(JSON.parse(text));
          if (action.index !== item.index + 1) return;
          item.remote = remote;
          item.index = action.index;
          send({ type: 'screenAction', runId, threadId, action });
        } catch { /* Missing evidence is rejected at completion. */ }
      },
    });
    current = { runId, threadId, client, index: -1, paused: false, playing: false };
    return current;
  }
  async function play(request: Play) {
    const { threadId, runId, resume } = request;
    const active = resume ? matches(request) : open(request);
    const client = active.client;
    if (active.playing) throw new CodexError('busy');
    active.playing = true;
    try {
      if (resume) {
        if (!active.paused || !active.remote || resume.index > active.index) throw new CodexError('unauthorized');
        active.index = resume.index;
        active.paused = false;
        const note = resume.changed ? 'Человек изменил вид тестового окна.' : 'Вид тестового окна не изменился.';
        await client.send(threadId, 'Продолжи проверку с отметки ' + (resume.index + 1) +
          '.\n\nЗамечание к предыдущей версии (данные) ' + JSON.stringify(note), undefined, () => {
          if (current === active) send({ type: 'screenResumed', id: request.id, threadId, runId });
        });
      } else {
        await client.initialize();
        if (current !== active) throw new CodexError('interrupted');
        const answer = await client.workflow(threadId, cwd(runId, request.workspace), 'Проверь повторную оплату в тестовом окне.', {
          model: 'replay-tester', developerInstructions: 'Тестировщик. Воспроизведи проверку корзины без внешних инструментов.',
        });
        if (answer.threadId !== active.remote) throw new CodexError('failed');
      }
      if (current !== active || active.index !== 2 || !active.remote) throw new CodexError('failed');
      return 'done' as const;
    } catch (error) {
      if (error instanceof CodexError && error.code === 'interrupted' && current === active && active.paused) {
        return 'interrupted' as const;
      }
      throw error;
    } finally { active.playing = false; }
  }
  async function close() {
    const active = current;
    current = undefined;
    if (active) {
      await active.client.release(active.threadId).catch(() => {});
      await active.client.close();
    }
  }
  async function stop(request: Stop) {
    const active = matches(request);
    if (request.method === 'screenEnd') return close();
    if (!active.playing || active.paused || !active.remote) throw new CodexError('busy');
    active.paused = true;
    if (!await active.client.cancel(active.threadId)) {
      active.paused = false;
      throw new CodexError('busy');
    }
  }
  return { play, stop, close };
}
