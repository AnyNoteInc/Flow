import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { type BrowserWindow, type Dialog, powerMonitor } from 'electron';
import type { Storage } from '@flow/db';
import { failedReading, ReadRefused } from '@flow/integrations';
import type { Redactor, SessionLogger } from '@flow/logging';
import {
  observationTitle, standardChecks, standardLimits, subjectLink, type ComputerPolicy, type ObservationAction, type ObservationCheck, type ObservationHit, type ObservationPicked, type ObservationPlace,
  type ObservationProbe, type ObservationProgram, type ObservationRefusal, type ObservationResult, type ObservationRule, type ObservationSubject, type ObservationToolChoice, type ObservationView, type WatchVerdict,
} from '@flow/shared';
import { createObserver, type Refused } from '@flow/watch';
import type { Handlers } from './gateway';
import type { ObservedWaits } from './reply-wait';
import { programAt, refusedPlace, shownPath } from './watch-local';
import type { ObservationReader } from './watch-read';

// S8-10: observations of anything. This file knows who asks, what they may name and where a hit goes; when something is
// read and what counts as news is decided in @flow/watch, and how it is read in watch-read.ts.
export interface ObservationServiceOptions {
  db: Storage;
  home: string;
  owner: (generation?: number) => string | undefined;
  /** Whether a change means what the person wrote in their own words, in a sealed Codex thread. */
  ask: (owner: string, input: ObservationCheck, signal: AbortSignal) => Promise<WatchVerdict>;
  reader: ObservationReader;
  slot: () => (() => void) | undefined;
  /** May the program be looked at without a question: the person set it so, and it is not a protected one. */
  looks: (bundle: string) => boolean;
  /** The person chose this program in the form: what they allowed the agent there, or `protected` when nobody may enter it. */
  program: (bundle: string, name: string) => ComputerPolicy | 'protected';
  /** The tools an observation may call, for the form. */
  choices: (owner: string) => ObservationToolChoice[];
  /** Whether the person may start this version of the process on a hit. */
  runnable: (action: Extract<ObservationAction, { kind: 'run' }>) => boolean;
  redactor: Redactor;
  logs: SessionLogger;
  window: () => BrowserWindow | undefined;
  dialog: () => Pick<Dialog, 'showOpenDialog'>;
  changed: () => void;
  hit: (owner: string, hit: ObservationHit) => void;
}
const patience = 90_000;
/** Where it reads, without what the person switches in the form: their sign-in, the panel and the values of a dashboard. */
function addressOf(subject: ObservationSubject) {
  const rest: Record<string, unknown> = { ...subject };
  for (const name of ['login', 'panel', 'variables', 'from']) delete rest[name];
  return rest;
}

export function observationService(options: ObservationServiceOptions) {
  const { db, reader, redactor, changed } = options;
  const observer = createObserver({
    store: db.observations,
    limits() {
      const limits = db.getSettings('watches').watchLimits ?? standardLimits;
      return { ...limits, checks: { each: standardChecks.each, day: limits.checksPerDay ?? standardChecks.day } };
    },
    current: () => options.owner(),
    read: reader.read,
    async check(owner, input, { id, subject }, signal) {
      // The person may have closed the repository since it was read.
      if (await reader.inside(subject, db.observations.one(owner, id).place.path)) throw new Error('Closed repository');
      signal.throwIfAborted();
      return options.ask(owner, input, signal);
    },
    slot: options.slot,
    sensitive: text => redactor.containsSecret(text),
    failed: () => options.logs.log('error', 'watch.failed', 'Не удалось проверить наблюдения'),
    notify(owner, hit) {
      if (owner && hit) options.hit(owner, hit);
      changed();
    },
  });
  powerMonitor.on('suspend', observer.suspend);
  powerMonitor.on('resume', observer.resume);

  function user(generation: number) {
    const owner = options.owner(generation);
    if (!owner) throw new Error('Session changed');
    return owner;
  }
  const refuse = (reason: ObservationRefusal) => ({ ok: false as const, reason });
  const settled = (result: ObservationView | Refused): ObservationResult => typeof result === 'string' ? refuse(result) : { ok: true, item: result };
  /** What only the core knows of the subject. The form belongs to the person: an address in it is one they typed. */
  function placed(owner: string, subject: ObservationSubject): ObservationPlace | undefined {
    if (subject.kind !== 'path') return subjectLink(subject) ? { own: true } : {};
    const found = db.observations.picked(owner, subject.pick);
    return found?.type === subject.type ? { path: found.path } : undefined;
  }
  async function barred(subject: ObservationSubject, rule: ObservationRule, path?: string): Promise<ObservationRefusal | undefined> {
    if (subject.kind === 'app' && !options.looks(subject.bundle)) return 'protected';
    return rule.kind === 'words' && await reader.inside(subject, path) ? 'perimeter' : undefined;
  }
  // The form reads one thing at a time: the next question ends the one before.
  let probing: AbortController | undefined, picking = false;

  const handlers: Handlers = {
    'watches.probe': async ({ generation, subject, rule }): Promise<ObservationProbe> => {
      const owner = user(generation), place = placed(owner, subject);
      probing?.abort();
      const own = probing = new AbortController();
      if (!place) return { ok: false, reason: 'gone' };
      const signal = AbortSignal.any([own.signal, AbortSignal.timeout(patience)]);
      try {
        if (subject.kind === 'grafana' && !subject.panel) {
          const found = await reader.panels(subject, true, signal);
          return 'failed' in found ? { ok: false, reason: found.failed } :
            { ok: true, title: found.title, facts: {}, start: '', value: null, holds: null, restless: false, panels: found.panels };
        }
        const found = await observer.probe({ owner, subject, rule, place }, signal);
        return found.ok && await reader.inside(subject, place.path) ? { ...found, closed: true } : found;
      } catch (error) {
        if (!signal.aborted && !(error instanceof ReadRefused)) options.logs.log('warn', 'watch.probe.failed', 'Не удалось прочитать адрес для формы наблюдения');
        return { ok: false, reason: error instanceof ReadRefused ? failedReading(error).failed : 'offline' };
      } finally { if (probing === own) probing = undefined; }
    },
    'watches.observe': async ({ generation, input }) => {
      const owner = user(generation), { subject, rule, action } = input, place = placed(owner, subject);
      if (!place) return refuse('pick');
      if (action.kind === 'run' && !options.runnable(action)) return refuse('stale');
      const reason = await barred(subject, rule, place.path);
      if (reason) return refuse(reason);
      // The perimeter was asked for outside the store; the person may be another one by now.
      return settled(observer.create(user(generation), input, { creator: 'user' }, place));
    },
    'watches.change': async ({ generation, id, patch }) => {
      const owner = user(generation);
      if (!observer.has(owner, id)) return refuse('stale');
      if (patch.action?.kind === 'run' && !options.runnable(patch.action)) return refuse('stale');
      const reason = patch.rule && await barred(observer.get(owner, id).subject, patch.rule, db.observations.one(owner, id).place.path);
      return reason ? refuse(reason) : settled(observer.update(user(generation), id, patch));
    },
    'watches.check': async ({ generation, id }) => {
      const owner = user(generation);
      if (!observer.has(owner, id)) return refuse('stale');
      await observer.check(owner, id);
      return { ok: true, item: observer.get(user(generation), id) };
    },
    'watches.readings': ({ generation, id }) => {
      const owner = user(generation);
      return observer.has(owner, id) ? observer.readings(owner, id) : [];
    },
    'watches.pick': async ({ generation, type }): Promise<ObservationPicked> => {
      const owner = user(generation), window = options.window();
      if (!window || picking) return null;
      picking = true;
      try {
        const { canceled, filePaths: [chosen] } = await options.dialog().showOpenDialog(window, {
          title: type === 'file' ? 'За каким файлом следить' : 'За какой папкой следить', buttonLabel: 'Выбрать',
          properties: [type === 'file' ? 'openFile' : 'openDirectory'],
        });
        if (canceled || !chosen || options.owner(generation) !== owner) return null;
        const path = await realpath(chosen).catch(() => undefined);
        if (!path) return null;
        const refused = await refusedPlace(path, options.home);
        if (refused) return { refused: refused === 'flow' ? 'flow' : 'system' };
        const shown = await shownPath(path);
        return { pick: db.observations.pick(user(generation), path, type, Date.now()), shown, type };
      } finally { picking = false; }
    },
    'watches.program': async ({ generation }): Promise<ObservationProgram> => {
      const owner = user(generation), window = options.window();
      if (!window || picking) return null;
      picking = true;
      try {
        const { canceled, filePaths: [chosen] } = await options.dialog().showOpenDialog(window, {
          title: 'За какой программой следить', buttonLabel: 'Выбрать', defaultPath: '/Applications',
          properties: ['openFile'], filters: [{ name: 'Программы', extensions: ['app'] }],
        });
        if (canceled || !chosen || options.owner(generation) !== owner) return null;
        const found = await programAt(chosen);
        if (!found) return { refused: 'unreadable' };
        user(generation);
        const policy = options.program(found.bundle, found.name);
        return policy === 'protected' ? { refused: policy } : { ...found, allowed: policy === 'look' };
      } finally { picking = false; }
    },
    'watches.tools': ({ generation }) => options.choices(user(generation)).map(({ server, tool, label, about, inputs }) => ({ server, tool, label: label.slice(0, 200), about: about.slice(0, 500), inputs })),
  };

  const waits: ObservedWaits = {
    /** A step of a process waits for the same things. The run fails when the wait cannot begin. */
    start(owner, run, name, { subject, rule, everyMinutes, timeoutMinutes }) {
      if (!run.version) throw new Error('No version to wait for');
      const path = subject.kind === 'path' ? db.observations.picked(owner, subject.pick) : undefined;
      if (subject.kind === 'path' && path?.type !== subject.type) throw new Error('Chosen place is gone');
      if (subject.kind === 'app' && !options.looks(subject.bundle)) throw new Error('Closed program');
      const author = subjectLink(subject) && db.graphs.writer(run.workflowId, run.version.revision, graph => graph.nodes.some(node =>
        node.type === 'wait' && 'subject' in node.parameters && isDeepStrictEqual(addressOf(node.parameters.subject), addressOf(subject))));
      const made = observer.create(owner, { version: 2, title: observationTitle.safeParse(name.trim().slice(0, 120).trim()).data ?? 'Ожидание в процессе', subject, rule, everyMinutes,
        repeat: false, action: { kind: 'notify' }, expiresAt: new Date(Date.now() + timeoutMinutes * 60_000).toISOString() },
      { creator: 'process', runId: run.id }, { ...(author && author.by === 'user' && { own: true }), ...(path && { path: path.path }) });
      if (typeof made === 'string') throw new Error('Wait refused: ' + made);
      return made;
    },
    cancelRun: (owner, id, run) => observer.cancelRun(owner, id, run),
  };
  return {
    observer, handlers, waits,
    session() { probing?.abort(); observer.session(); },
    async close() {
      probing?.abort();
      powerMonitor.off('suspend', observer.suspend);
      powerMonitor.off('resume', observer.resume);
      await observer.close();
    },
  };
}
export type ObservationService = ReturnType<typeof observationService>;
