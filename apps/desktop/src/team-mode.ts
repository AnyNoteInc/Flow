import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Storage } from '@flow/db';
import type { SessionLogger } from '@flow/logging';
import {
  deploymentView, relayPage, teamCa, teamEnrollInput, teamEnrollResponse, teamMe, teamOverview, teamProtocolVersion, teamPublicationResult,
  teamPublicationState, type DeploymentMode, type DeploymentView, type RelayWorkerResponse, type TeamDecision, type TeamDecisionResult,
  type TeamEnrollInput, type TeamOverview, type TeamStatus, type TeamWorkerRequest, type TeamWorkerResponse,
} from '@flow/shared';
import type { TeamPublisher } from './deployments';
import { teamInbox, type TeamInboxFailure, type TeamInboxTransport } from './team-inbox';
import type { Vault } from './secrets';

const tokenName = 'team-device';
const tokenRef = '${secret:' + tokenName + '}';
type Problem = DeploymentView['problem'];
type Call = { type: 'team.me' } | { type: 'team.publish'; publication: Extract<TeamWorkerRequest, { type: 'team.publish' }>['publication'] }
  | { type: 'team.publication'; workflowId: string } | { type: 'team.inbox'; after: number; waitSeconds: number }
  | { type: 'team.decide'; decision: TeamDecision } | { type: 'team.runs' }
  | { type: 'team.relay.pull'; pull: Extract<TeamWorkerRequest, { type: 'team.relay.pull' }>['pull'] }
  | { type: 'team.relay.ack'; ack: Extract<TeamWorkerRequest, { type: 'team.relay.ack' }>['ack'] };
/** Relay events pulled through the team core (S5-15), answered as the relay source expects them. */
export interface RelayFeed {
  pull(after: number, limit: number, waitSeconds: number): Promise<RelayWorkerResponse | undefined>;
  ack(through: number): Promise<RelayWorkerResponse | undefined>;
}
function relayReason(status: number): Extract<RelayWorkerResponse, { type: 'relay.error' }>['reason'] {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 409) return 'cursor';
  if (status === 429 || status === 503) return 'busy';
  return status >= 500 ? 'unreachable' : 'invalid';
}

export interface TeamModeOptions {
  db: Pick<Storage, 'team' | 'teamCards'>;
  vault: Pick<Vault, 'put' | 'resolve' | 'remove'>;
  home: string;
  /** The connectors process; undefined when it is unavailable. */
  transport: (request: TeamWorkerRequest) => Promise<TeamWorkerResponse | undefined>;
  logs: Pick<SessionLogger, 'log'>;
  device: { name: string; platform: 'darwin' | 'win32' | 'linux'; version: string };
  changed: (view: DeploymentView) => void;
  /** A team card appeared or changed. */
  cards: () => void;
  /** The server's slots or runs changed (S5-10). */
  runs?: () => void;
  /** The publisher became available or went away: team workflows may be applied again. */
  reachable?: () => void;
  /** The relay subscription through the core may have changed: the relay source starts again (S5-15). */
  relay?: () => void;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}
// TODO(open-question-8): the connectors process reaches only loopback addresses until the team
// server's address is decided. Anything else is refused here, before it can stop that process.
export function reachableServer(server: string) {
  const host = new URL(server).hostname;
  return host === '127.0.0.1' || host === '[::1]';
}
const solo: TeamStatus = { state: 'solo', server: null, user: null, checkedAt: null, version: null, engine: null, agents: null };

/**
 * The deployment mode of this desktop (S5-09). The desktop enrolls with a one-time code and
 * keeps the device token in the OS keychain. Every request to the team core goes through the
 * connectors process with the token and the stand's certificate authority; the renderer only
 * sees the mode, the address, whether the device is enrolled and the connection state.
 */
export function teamMode(options: TeamModeOptions) {
  const { db, vault, logs } = options;
  const wait = options.wait ?? pause;
  const now = options.now ?? Date.now;
  let status: TeamStatus = solo;
  // The last answer of GET /v1/runs, only while the server is online (S5-10). Kept in memory:
  // the server owns its runs, the desktop shows them.
  let overview: TeamOverview | undefined;
  let problem: Problem = null;
  // The cached token belongs to one enrolled device. Enrolling or forgetting bumps the
  // generation, so a keychain read that started before cannot return a token for another server.
  let token: { device: string; value: string } | undefined;
  let generation = 0;
  let changing = false;
  let controller: AbortController | undefined;
  let closed = false;
  let caWarned = false;

  // TODO(open-question-8): the real server certificate comes from the OS trust store. The stand
  // adds its own authority as FLOW_HOME/state/team-ca.pem; a symlink or another file type is ignored.
  function authority() {
    const path = join(options.home, 'state', 'team-ca.pem');
    let fd: number | undefined;
    try {
      if (!lstatSync(join(options.home, 'state')).isDirectory()) throw new Error('Unsafe state folder');
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 65_536) throw new Error('Unsafe authority');
      return teamCa.parse(readFileSync(fd, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !caWarned) {
        caWarned = true;
        logs.log('warn', 'team.ca.invalid', 'Файл сертификата стенда не принят', { source: 'team' });
      }
      return null;
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  function view(): DeploymentView {
    const settings = db.team.get();
    return deploymentView.parse({ mode: settings.mode, server: settings.server, enrolled: !!settings.device, status, problem,
      relayEvents: !!settings.relayEvents });
  }
  function report(next: TeamStatus) {
    const before = status.state;
    status = next.state === 'online' && overview ? { ...next, engine: overview.engine, agents: overview.agents } : next;
    if (next.state !== 'online') forgetRuns();
    options.changed(view());
    if ((before === 'online') !== (next.state === 'online')) options.reachable?.();
  }
  function offline(state: TeamStatus['state']): TeamStatus {
    const settings = db.team.get();
    return settings.mode === 'solo' ? solo : { ...solo, state, server: settings.server };
  }
  async function deviceToken(device: string) {
    if (token?.device === device) return token.value;
    const started = generation;
    const value = await vault.resolve(tokenRef, new Set([tokenName])).catch(() => undefined);
    if (started !== generation || db.team.get().device?.id !== device) return undefined;
    token = typeof value === 'string' && value !== tokenRef ? { device, value } : undefined;
    return token?.value;
  }
  /** One request for the enrolled device; undefined when this desktop is not in team mode. */
  async function call(input: Call): Promise<TeamWorkerResponse | undefined> {
    const settings = db.team.get();
    if (settings.mode !== 'team' || !settings.device || !settings.server || !reachableServer(settings.server)) return undefined;
    const started = generation;
    const secret = await deviceToken(settings.device.id);
    if (started !== generation) return undefined;
    if (!secret) return { type: 'team.reply', id: randomUUID(), status: 401, body: null };
    return options.transport({ ...input, id: randomUUID(), server: settings.server, ca: authority(), token: secret } as TeamWorkerRequest);
  }

  async function check() {
    const settings = db.team.get();
    if (settings.mode === 'solo' || !settings.device || !settings.server) { report(solo); return; }
    const answer = await call({ type: 'team.me' });
    if (closed) return;
    if (!answer || answer.type === 'team.error') {
      report(offline(answer?.type === 'team.error' && answer.reason === 'untrusted' ? 'untrusted' : 'unreachable'));
      return;
    }
    if (answer.status === 401) { token = undefined; report(offline('unauthorized')); return; }
    const me = teamMe.safeParse(answer.body);
    if (answer.status !== 200 || !me.success || me.data.server !== settings.device.server || me.data.deviceId !== settings.device.id) {
      report(offline('incompatible'));
      return;
    }
    report({ state: 'online', server: settings.server, user: me.data.user, checkedAt: new Date(now()).toISOString(),
      version: me.data.version, engine: null, agents: null });
  }
  // The inbox notices a lost or regained server first; it wakes the monitor so a short outage
  // is not shown for a whole online interval (S5-13).
  let nudge = new AbortController();
  async function monitor(signal: AbortSignal) {
    while (!signal.aborted && !closed) {
      await check().catch(() => report(offline('unreachable')));
      if (signal.aborted) return;
      nudge = new AbortController();
      await wait(status.state === 'online' ? 60_000 : 15_000, AbortSignal.any([signal, nudge.signal]));
    }
  }

  function forgetRuns() {
    if (!overview) return;
    overview = undefined;
    options.runs?.();
  }
  /** Asks for the server's slots and runs every few seconds while it is online. */
  async function follow(signal: AbortSignal) {
    while (!signal.aborted && !closed) {
      if (status.state === 'online') await runs(signal).catch(() => undefined);
      if (signal.aborted) return;
      await wait(status.state === 'online' ? 10_000 : 5_000, signal);
    }
  }
  async function runs(signal: AbortSignal) {
    const expected = db.team.get().device?.server;
    const answer = await call({ type: 'team.runs' });
    // An answer for a loop that was stopped, or for a device that changed meanwhile, is dropped.
    if (closed || signal.aborted || status.state !== 'online' || db.team.get().device?.server !== expected) return;
    if (answer?.type === 'team.reply' && answer.status === 401) { await check(); return; }
    const parsed = answer?.type === 'team.reply' && answer.status === 200 ? teamOverview.safeParse(answer.body) : undefined;
    if (!parsed?.success || parsed.data.server !== expected) {
      if (overview) logs.log('warn', 'team.runs.unavailable', 'Прогоны сервера команды недоступны', { source: 'team' });
      forgetRuns();
      return;
    }
    // The check time changes on every answer; only a change of slots or runs is news.
    const content = (value?: TeamOverview) => value && JSON.stringify({ ...value, checkedAt: null });
    const same = content(overview) === content(parsed.data);
    const slots = JSON.stringify([status.engine, status.agents]) !== JSON.stringify([parsed.data.engine, parsed.data.agents]);
    overview = parsed.data;
    if (same) return;
    status = { ...status, engine: overview.engine, agents: overview.agents };
    if (slots) options.changed(view());
    options.runs?.();
  }

  const failure = (answer: TeamWorkerResponse | undefined, map: Partial<Record<number, TeamInboxFailure>>) =>
    ({ failure: answer?.type === 'team.reply' ? map[answer.status] ?? 'unreachable' : 'unreachable' });
  const transport: TeamInboxTransport = {
    async page(after, waitSeconds) {
      const answer = await call({ type: 'team.inbox', after, waitSeconds });
      return answer?.type === 'team.reply' && answer.status === 200 ? answer.body : failure(answer, { 401: 'unauthorized' });
    },
    async decide(decision) {
      const answer = await call({ type: 'team.decide', decision });
      return answer?.type === 'team.reply' && answer.status === 200 ? answer.body
        : failure(answer, { 401: 'unauthorized', 404: 'unknown', 409: 'stale' });
    },
  };
  const inbox = teamInbox({
    db, logs, notify: () => options.cards(),
    status: online => { if (online !== (status.state === 'online')) nudge.abort(); },
    target: async () => {
      const settings = db.team.get();
      return settings.mode === 'team' && settings.device ? { server: settings.device.server, transport } : undefined;
    },
  });

  function start() {
    if (closed || (controller && !controller.signal.aborted)) return;
    const current = new AbortController();
    controller = current;
    void monitor(current.signal).finally(() => { if (controller === current) controller = undefined; });
    void follow(current.signal);
    inbox.restart();
  }
  function stop() {
    controller?.abort();
    controller = undefined;
    inbox.close();
  }
  function restart() {
    stop();
    forgetRuns();
    status = db.team.get().mode === 'solo' ? solo : offline('connecting');
    options.changed(view());
    options.reachable?.();
    options.relay?.();
    start();
  }

  return {
    view,
    /** The server's slots and runs for the overview and activity screens; null outside an online team mode. */
    overview: (): TeamOverview | null => status.state === 'online' && overview && overview.server === db.team.get().device?.server ? overview : null,
    start, restart, close() { closed = true; stop(); },
    suspend: stop,
    resume: start,
    /** Exchanges a one-time code for a device token. The mode stays as it was. */
    async enroll(raw: TeamEnrollInput) {
      const input = teamEnrollInput.parse(raw);
      if (changing) throw new Error('Busy');
      if (!reachableServer(input.server)) { problem = 'unreachable'; return view(); }
      changing = true;
      try {
        const answer = await options.transport({ type: 'team.enroll', id: randomUUID(), server: input.server, ca: authority(),
          enroll: { protocol: teamProtocolVersion, code: input.code, device: options.device.name, platform: options.device.platform,
            appVersion: options.device.version } });
        if (!answer || answer.type === 'team.error') {
          problem = answer?.type === 'team.error' && answer.reason === 'untrusted' ? 'untrusted' : 'unreachable';
          return view();
        }
        if (answer.status === 401 || answer.status === 429) { problem = 'code'; return view(); }
        const enrolled = teamEnrollResponse.safeParse(answer.body);
        if (answer.status !== 200 || !enrolled.success) { problem = 'incompatible'; return view(); }
        generation++;
        token = undefined;
        const credential = await vault.put(tokenName, enrolled.data.token);
        const current = db.team.get();
        db.team.set({ mode: current.mode, server: input.server,
          device: { id: enrolled.data.deviceId, server: enrolled.data.server, credential } }, 'team.enrolled');
        token = { device: enrolled.data.deviceId, value: enrolled.data.token };
        problem = null;
        logs.log('info', 'team.enrolled', 'Устройство подключено к серверу команды', { source: 'team', data: { device: enrolled.data.deviceId } });
        restart();
        return view();
      } finally { changing = false; }
    },
    setMode(mode: DeploymentMode) {
      const current = db.team.get();
      if (mode === 'team' && !current.device) throw new Error('Not enrolled');
      if (current.mode !== mode) {
        db.team.set({ ...current, mode }, 'team.mode');
        logs.log('info', 'team.mode', mode === 'team' ? 'Режим «Команда»' : 'Режим «Соло»', { source: 'team' });
        restart();
      }
      return view();
    },
    /** Forgets the device: the token leaves the keychain and the desktop returns to Solo. */
    async forget() {
      if (changing) throw new Error('Busy');
      changing = true;
      try {
        generation++;
        token = undefined;
        const current = db.team.get();
        // The keychain keeps no orphan silently: a failed removal is logged, the next enrollment overwrites it.
        if (!await vault.remove(tokenName).then(() => true, () => false))
          logs.log('warn', 'team.token.kept', 'Ключ устройства не удалён из хранилища ключей', { source: 'team' });
        problem = null;
        db.team.set({ mode: 'solo', server: current.server, device: null }, 'team.forgotten');
      } finally { changing = false; }
      logs.log('info', 'team.forgotten', 'Устройство отключено от сервера команды', { source: 'team' });
      restart();
      return view();
    },
    /** Relay events for personal workflows through the team core; the device token is the only key. */
    setRelayEvents(enabled: boolean) {
      const current = db.team.get();
      if (enabled && !current.device) throw new Error('Not enrolled');
      if (!!current.relayEvents !== enabled) {
        db.team.set({ ...current, relayEvents: enabled }, 'team.relay');
        logs.log('info', 'team.relay', enabled ? 'События relay для личных процессов включены' : 'События relay для личных процессов выключены', { source: 'team' });
        options.relay?.();
      }
      return view();
    },
    /** The relay feed through the core, only in team mode with an enrolled device that asked for it. */
    relayFeed(): RelayFeed | undefined {
      const settings = db.team.get();
      if (settings.mode !== 'team' || !settings.device || !settings.relayEvents) return undefined;
      const unreachable = (): RelayWorkerResponse => ({ type: 'relay.error', id: randomUUID(), reason: 'unreachable' });
      const refused = (answer: TeamWorkerResponse | undefined): RelayWorkerResponse | undefined =>
        !answer || answer.type === 'team.error' ? unreachable() : answer.status === 200 ? undefined
          : { type: 'relay.error', id: answer.id, reason: relayReason(answer.status) };
      return {
        async pull(after, limit, waitSeconds) {
          const answer = await call({ type: 'team.relay.pull', pull: { protocol: teamProtocolVersion, after, limit, waitSeconds } });
          if (answer?.type === 'team.reply' && answer.status === 401) void check();
          const refusal = refused(answer);
          if (refusal || answer?.type !== 'team.reply') return refusal;
          const page = relayPage.safeParse(answer.body);
          return page.success ? { type: 'relay.page', id: answer.id, page: page.data } : { type: 'relay.error', id: answer.id, reason: 'invalid' };
        },
        async ack(through) {
          const answer = await call({ type: 'team.relay.ack', ack: { protocol: teamProtocolVersion, through } });
          const refusal = refused(answer);
          if (refusal || answer?.type !== 'team.reply') return refusal;
          const acked = (answer.body as { acked?: unknown } | null)?.acked;
          return typeof acked === 'number' && Number.isSafeInteger(acked) && acked >= 0
            ? { type: 'relay.acked', id: answer.id, acked } : { type: 'relay.error', id: answer.id, reason: 'invalid' };
        },
      };
    },
    cards() {
      const device = db.team.get().device;
      return device ? db.teamCards.list(device.server) : [];
    },
    decide: (decision: TeamDecision): Promise<TeamDecisionResult> => inbox.decide(decision),
    /** The S5-06 publisher, only in team mode with an enrolled device. */
    publisher(): TeamPublisher | undefined {
      const settings = db.team.get();
      if (settings.mode !== 'team' || !settings.device) return undefined;
      return {
        async publish(publication) {
          const answer = await call({ type: 'team.publish', publication });
          const result = answer?.type === 'team.reply' && answer.status === 200 ? teamPublicationResult.safeParse(answer.body) : undefined;
          if (!result?.success) throw new Error('Team publication failed');
          return result.data;
        },
        async current(workflowId) {
          const answer = await call({ type: 'team.publication', workflowId });
          if (answer?.type === 'team.reply' && answer.status === 404) return null;
          const state = answer?.type === 'team.reply' && answer.status === 200 ? teamPublicationState.safeParse(answer.body) : undefined;
          if (!state?.success) throw new Error('Team publication status unavailable');
          return state.data.applied ? { version: state.data.applied, status: state.data.status } : null;
        },
      };
    },
  };
}
export type TeamMode = ReturnType<typeof teamMode>;
