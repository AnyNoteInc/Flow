import { isDeepStrictEqual } from 'node:util';
import { shell } from 'electron';
import type { createComputerRuntime } from '@flow/config';
import type { AuthStatus, ComputerReason, ComputerUseStatus, DesktopBundle } from '@flow/shared';
import type { Handlers } from './gateway';

interface Options {
  account: () => AuthStatus;
  refreshAccount: () => Promise<AuthStatus>;
  /** The person's switch for work in programs. */
  enabled: () => boolean;
  runtime: ReturnType<typeof createComputerRuntime>;
  /** Starts the runtime once, under the limits of a chat, and closes it. No model turn, no program is touched. */
  start: (bundle: DesktopBundle) => Promise<boolean>;
  publish: (status: ComputerUseStatus) => void;
  log: (status: ComputerUseStatus) => void;
  now?: () => number;
}

const preferenceUrls = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
};
const missing = { platform: 'unsupported', app: 'app', runtime: 'runtime', signature: 'signature' } as const;
/** A runtime that did not start is tried again after this time, or when the person asks. */
const retryAfter = 5 * 60_000;

/**
 * S8-08: whether the agent can work in the programs of this Mac. macOS asks for screen recording and accessibility for
 * the service of OpenAI's application, not for Flow, and nobody else can read those grants: the interface tells where
 * they are, and a call without them fails with a reason of its own.
 */
export function computerStatus({ account, refreshAccount, enabled, runtime, start, publish, log, now = Date.now }: Options) {
  let last: ComputerUseStatus | undefined;
  let pending: Promise<{ status: ComputerUseStatus; bundle?: DesktopBundle }> | undefined;
  let started: { key: string; ready: boolean; at: number } | undefined;
  // The training profile starts without it, so that the way to turn it on can be seen.
  let trained = false;
  let closed = false;

  async function inspect(refresh: boolean): Promise<{ status: ComputerUseStatus; bundle?: DesktopBundle }> {
    const current = refresh ? await refreshAccount() : account();
    const simulated = current.mode === 'replay';
    const answer = (reason: ComputerReason, version?: string) => ({ status: { reason, simulated, ...(version && { version }) } });
    if (!current.online) return answer('offline');
    // TODO(open-question-4) The internal provider needs a confirmed Responses endpoint.
    if (current.method === 'apiKey' || current.provider === 'internal') return answer('apiKey');
    if (!current.available || !current.method) return answer('signedOut');
    if (current.mode === 'smoke' || !enabled()) return answer('off');
    if (simulated) return answer(trained ? 'ready' : 'app');
    const found = await runtime.find();
    if (typeof found === 'string') return answer(missing[found]);
    const { bundle, version } = found, key = bundle + '\n' + version;
    if (started?.key !== key || !started.ready && now() - started.at > retryAfter)
      started = { key, ready: await start(bundle).catch(() => false), at: now() };
    return started.ready ? { ...answer('ready', version), bundle } : answer('failed', version);
  }
  function read(refresh = true) {
    return pending ??= inspect(refresh).then(result => {
      if (!closed && !isDeepStrictEqual(result.status, last)) {
        last = result.status;
        if (!last.simulated) log(last);
        publish(last);
      }
      return result;
    }).finally(() => { pending = undefined; });
  }
  const status = async () => (await read()).status;
  const handlers: Handlers = {
    'computerUse.status': status,
    'computerUse.check': async () => {
      await pending?.catch(() => {});
      started = undefined;
      trained = true;
      return status();
    },
    'computerUse.openSettings': async pane => {
      if (account().mode === 'live' && process.platform === 'darwin') await shell.openExternal(preferenceUrls[pane]);
      return null;
    },
  };
  return { handlers, status, close() { closed = true; },
    /** The person signed in or out: what a check that is still running found is about the account before. */
    async accountChanged() {
      await pending?.catch(() => {});
      if (!closed) await read(false).catch(() => {});
    },
    /** It did not start in the thread of a chat: it is not ready any more, whatever the check said. */
    lost() {
      if (!started) return;
      started = { ...started, ready: false, at: now() };
      void read().catch(() => {});
    },
    /** The application whose Computer Use a message may use now. */
    usable: async () => (await read()).bundle };
}
