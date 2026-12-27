import { randomUUID } from 'node:crypto';
import { ExternalReadError, ToolRefusal, type ExternalOperation, type ToolAudit } from '@flow/mcp';
import {
  failedReading, githubReading, gitlabReading, grafanaPanels, grafanaReading, jiraReading, oneLine, ReadRefused, type ObserveTransport, type Wanted,
} from '@flow/integrations';
import {
  readingText, toolAlias, type ExternalReadFailure, type ObservationRule, type ObservationSubject, type Reading, type ReadFailure, type ToolSubject,
} from '@flow/shared';
import type { ReadResult, ReadTarget } from '@flow/watch';
import type { BrowserReading } from './browser-reader';
import { webApi, webPage } from './watch-web';

// S8-10: reads what an observation names. The core does it, never a model: nothing that was read can choose another address.
type Subject<K extends ObservationSubject['kind']> = Extract<ObservationSubject, { kind: K }>;
export interface ReaderOptions {
  browser: BrowserReading;
  tool: (owner: string, subject: Subject<'tool'>, signal: AbortSignal) => Promise<Reading>;
  path: (path: string, type: 'file' | 'folder', shown: string, signal: AbortSignal) => Promise<Reading>;
  repository: (subject: Subject<'repository'>) => Promise<Reading>;
  /** Whether nothing of this repository may go to Codex. */
  perimeter: (subject: Subject<'repository'>) => Promise<boolean>;
  /** The same for a chosen file or folder, by the repository it lies in. */
  closed: (path: string) => Promise<boolean>;
  app: (subject: Subject<'app'>, signal: AbortSignal) => Promise<Reading>;
  /** What the application must never keep or send on: known secrets and what looks like one. */
  mask: (text: string) => string;
  github?: string;
  now?: () => number;
}

/** Everything for the form and for «any change»; for one rule only what it compares. */
function wanted(rule: ObservationRule | undefined): Wanted {
  if (!rule) return new Set(['review', 'checks']);
  if (rule.kind === 'changed' && !rule.fact) return new Set(['review', 'checks']);
  if (rule.kind === 'changed' || rule.kind === 'status') return new Set([rule.fact!]);
  return new Set(['review', 'checks', 'talk']);
}
/** GitHub gives 60 answers an hour to an address without a sign-in; the check for a new version of «Поток» needs some of them. */
const githubHour = 40;

export function observationReader(options: ReaderOptions) {
  const { browser, now = Date.now } = options;
  const asked: number[] = [];
  function github(signal: AbortSignal): ObserveTransport {
    const send = webApi(options.github ?? 'https://api.github.com', !!options.github, signal, { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' });
    return request => {
      const time = now();
      while (asked.length && asked[0]! <= time - 3_600_000) asked.shift();
      if (asked.length >= githubHour) throw new ReadRefused('quota', Math.ceil((asked[0]! + 3_600_000 - time) / 1000));
      asked.push(time);
      return send(request);
    };
  }
  async function api(subject: { origin: string; login: boolean }, own: boolean, signal: AbortSignal) {
    return subject.login || await browser.proxied(subject.origin) ? browser.api(subject.origin, { login: subject.login, own, signal }) : webApi(subject.origin, own, signal);
  }
  async function page(subject: Subject<'page'>, own: boolean, signal: AbortSignal, tag?: string): Promise<Reading | 'same'> {
    const { url, login } = subject;
    if (!login && !await browser.proxied(url)) {
      const found = await webPage(url, own, signal, tag);
      if (found === 'same') return found;
      const { password, empty, ...reading } = found.page;
      if (password && elsewhere(url, found.url)) throw new ReadRefused('signin');
      // Only its scripts draw it, and Chromium runs them, in a profile where nobody is signed in.
      if (!empty) return reading;
    }
    const seen = await browser.page(url, { login, own, signal });
    if (seen.password && (elsewhere(url, seen.url) || login)) throw new ReadRefused('signin');
    return { title: seen.title, text: seen.text, facts: {} };
  }
  async function one({ owner, subject, rule, place, tag }: ReadTarget, signal: AbortSignal): Promise<Reading | 'same'> {
    const own = !!place.own;
    switch (subject.kind) {
      case 'page': return page(subject, own, signal, tag);
      case 'github': return githubReading(github(signal), subject, wanted(rule));
      case 'gitlab': return gitlabReading(await api(subject, own, signal), subject, wanted(rule));
      case 'jira': return jiraReading(await api(subject, own, signal), subject, wanted(rule));
      case 'grafana': {
        const transport = await api(subject, own, signal);
        if (subject.panel) return grafanaReading(transport, subject);
        return { title: (await grafanaPanels(transport, subject)).title, text: '', facts: {} };
      }
      case 'tool': return options.tool(owner, subject, signal);
      case 'path':
        if (!place.path) throw new ReadRefused('gone');
        if (rule?.kind === 'words' && await options.closed(place.path)) throw new ReadRefused('access');
        return options.path(place.path, subject.type, subject.shown, signal);
      case 'repository':
        // The setting may have changed since: what stays inside is not read for a question to Codex at all.
        if (rule?.kind === 'words' && await options.perimeter(subject)) throw new ReadRefused('access');
        return options.repository(subject);
      case 'app': return options.app(subject, signal);
    }
  }
  /** Line by line: a page that shows one token somewhere can still be watched, and the token is kept nowhere. */
  const masked = (text: string) => options.mask(text);
  return {
    async read(target: ReadTarget, signal: AbortSignal): Promise<ReadResult> {
      try {
        const found = await one(target, signal);
        if (found === 'same') return found;
        return { ...found, title: oneLine(masked(found.title), 300) || 'Без названия', text: masked(found.text).slice(0, readingText),
          facts: Object.fromEntries(Object.entries(found.facts).map(([name, value]) => [name, typeof value === 'string' ? masked(value).slice(0, 300) : value])) };
      } catch (error) {
        if (error instanceof ReadRefused) return failedReading(error);
        throw error;
      }
    },
    /** The panels of a dashboard, for the person to choose one. */
    async panels(subject: Subject<'grafana'>, own: boolean, signal: AbortSignal) {
      try {
        const { title, panels } = await grafanaPanels(await api(subject, own, signal), subject);
        return { title: oneLine(masked(title), 300) || 'Без названия',
          panels: panels.slice(0, 100).map(panel => ({ ...panel, title: oneLine(masked(panel.title), 200) || 'Панель ' + panel.id })) };
      } catch (error) {
        if (error instanceof ReadRefused) return failedReading(error);
        throw error;
      }
    },
    perimeter: options.perimeter,
    /** Whether what this subject shows must stay on this computer. */
    async inside(subject: ObservationSubject, path?: string) {
      return subject.kind === 'repository' ? options.perimeter(subject) : subject.kind === 'path' && (!path || options.closed(path));
    },
  };
}
export type ObservationReader = ReturnType<typeof observationReader>;
/** The site answered with another page of its own, and it asks for a password. */
function elsewhere(asked: string, shown: string) {
  const [from, to] = [new URL(asked), new URL(shown)];
  return from.origin !== to.origin || from.pathname.replace(/\/$/, '') !== to.pathname.replace(/\/$/, '');
}
/** A multi-line text with every line that holds a secret replaced as a whole or in part. */
export function maskLines(text: string, containsSecret: (text: string) => boolean, redact: (text: string) => string) {
  if (!containsSecret(text)) return text;
  const closed = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, '***');
  const lines = closed.split('\n').map(line => containsSecret(line) ? redact(line) : line);
  return lines.map(line => containsSecret(line) ? '***' : line).join('\n');
}

/** `label`: the server and the tool as the person named them. */
export type ScheduledOperation = ExternalOperation & { label: string };
interface ToolSource {
  /** What may be called without a turn: tools that only read, with the right «Разрешить», asked again on every call. */
  operations: (subject: ToolSubject) => ScheduledOperation[];
  /** The gateway answers. While it starts again nothing is lost, only late. */
  ready: () => boolean;
  /** The server has such a tool, whatever its right is. */
  known: (owner: string, name: string) => boolean;
}
/** Tools of the servers the person connected, called by the clock (S8-10). Every call is written down like the others. */
export function toolReader({ operations, ready, known }: ToolSource, audit: (entry: ToolAudit) => void) {
  const caller = (owner: string): ToolSubject => ({ role: 'chat', area: 'mcp', account: owner, session: randomUUID(), threadId: randomUUID() });
  return {
    readable(owner: string) {
      return operations(caller(owner)).flatMap(({ label, description: { name, description: about, inputSchema: inputs } }) => {
        const [, server, tool] = /^ext_(.+?)__(.+)$/.exec(name) ?? [];
        return server && tool ? [{ name, server, tool, label, about, inputs }] : [];
      });
    },
    async read(owner: string, { server, tool, arguments: args }: Subject<'tool'>, signal: AbortSignal): Promise<Reading> {
      const name = toolAlias(server, tool), subject = caller(owner);
      const operation = operations(subject).find(item => item.description.name === name);
      if (!operation) throw new ReadRefused(!ready() ? 'offline' : known(owner, name) ? 'access' : 'gone');
      const note = (status: ToolAudit['status']) => audit({ subject: { role: subject.role, threadId: subject.threadId }, name, status });
      const check = () => { signal.throwIfAborted(); if (operation.policy() !== 'allow') throw new ReadRefused('access'); };
      try { check(); } catch (error) { note('denied'); throw error; }
      note('allowed');
      try {
        const result = await operation.run(operation.parse(structuredClone(args)), { subject, signal, decision: 'allow', check });
        check();
        // The server's word about its own error is not what the tool reads: it must never look like a change.
        if (result.failed === true) throw new ReadRefused('unsupported');
        note('completed');
        const text = typeof result.untrustedText === 'string' ? result.untrustedText : JSON.stringify(result, null, 1);
        return { title: operation.label, text: text.slice(0, readingText), facts: {} };
      } catch (error) {
        note(signal.aborted ? 'cancelled' : 'failed');
        if (signal.aborted || error instanceof ReadRefused) throw error;
        // The right went away between the look at it and the call.
        if (error instanceof ToolRefusal && error.reason === 'denied') throw new ReadRefused('access');
        const reasons: Partial<Record<ExternalReadFailure, ReadFailure>> = { authorization: 'signin', credentialStore: 'signin', offline: 'offline', timeout: 'offline' };
        throw new ReadRefused(error instanceof ExternalReadError ? reasons[error.reason] ?? 'unsupported' : 'offline');
      }
    },
  };
}

interface AppReader {
  /** The person let the agent look at this program without a question, and it is not a protected one. */
  looks: (bundle: string) => boolean;
  withScreen: <T>(signal: AbortSignal, work: () => Promise<T>) => Promise<T>;
  view: (bundle: string, signal: AbortSignal) => Promise<string>;
}
/** How long a reading waits while a chat or a check works in the programs. Then it is put off, and nobody is to blame. */
const screenPatience = 60_000;
/** The window of a program as Computer Use sees it. Only looks: there is no way from here to a click. */
export function appReader({ looks, withScreen, view }: AppReader, patience = screenPatience) {
  return async ({ bundle, name }: Subject<'app'>, signal: AbortSignal): Promise<Reading> => {
    const check = () => { signal.throwIfAborted(); if (!looks(bundle)) throw new ReadRefused('access'); };
    check();
    let started = false;
    const waiting = new AbortController(), timer = setTimeout(() => waiting.abort(), patience);
    try {
      const text = await withScreen(AbortSignal.any([signal, waiting.signal]), () => { started = true; clearTimeout(timer); check(); return view(bundle, signal); });
      check();
      // The number and the role of an element belong to one look, not to what the window shows.
      const lines = text.split('\n').map(line => oneLine(line.replace(/^\s*\[?\d+\]?\s+/, '').replace(/^AX[A-Z]\w*\s*/, '').replace(/^"(.*)"$/, '$1'), 500)).filter(Boolean);
      if (!lines.length) throw new ReadRefused('unsupported');
      return { title: name, text: lines.join('\n').slice(0, readingText), facts: {} };
    } catch (error) {
      if (signal.aborted || error instanceof ReadRefused) throw error;
      throw started ? new ReadRefused('offline') : new ReadRefused('quota', 300);
    } finally { clearTimeout(timer); }
  };
}
