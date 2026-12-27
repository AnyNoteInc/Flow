import { z } from 'zod';
import { appBundleId } from './computer.ts';
import { credentialLiteral, sensitiveKey, tokenPattern, userInfoPattern } from './sensitive.ts';
import { unseenIssue } from './unseen.ts';

// S8-10: what an observation follows and when it reports. Only this file and leaf modules, so that a process step may use it.

const line = (max: number) => z.string().min(1).max(max)
  .refine(text => text === text.trim() && !/[\n\t]/.test(text) && !unseenIssue(text) && !credentialLiteral(text));
/** `credentialLiteral` is for texts: it takes the filter `?state=opened` of a list of merge requests for a secret. */
const secretLink = (url: URL) => !!url.username || !!url.password || tokenPattern.test(url.href) || userInfoPattern.test(url.href) ||
  /\/auth\/callback(?:[?#]|$)/i.test(url.href) ||
  [...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()].some(key => sensitiveKey.test(key) || /^(?:code|key|auth|sig)$/i.test(key));
/** This computer: the only place a page without https is read from. */
export const loopbackHost = (host: string) => /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(host);
function linkOf(text: string) {
  if (text.length > 2048 || /[\s\p{Cc}]/u.test(text) || !URL.canParse(text)) return undefined;
  const url = new URL(text);
  return url.protocol === 'https:' || (url.protocol === 'http:' && loopbackHost(url.hostname)) ? url : undefined;
}
export const observedLink = z.string().max(2048).refine(text => {
  const url = linkOf(text);
  // The host as the network reads it: letters of another alphabet show as «xn--», and nothing is hidden inside it.
  return !!url && !secretLink(url) && !unseenIssue(text) && text.toLowerCase().startsWith(url.origin);
});
/** Where a company system lives: its origin, with a folder when it is not at the root. */
const site = observedLink.refine(text => {
  const url = linkOf(text);
  return !!url && !url.search && !url.hash && url.origin + (url.pathname === '/' ? '' : url.pathname) === text && !text.endsWith('/');
});
const ref = z.string().min(1).max(200).refine(text => !/[\s\p{Cc}?#]/u.test(text) && !unseenIssue(text) && !text.split('/').includes('..') && !credentialLiteral(text));
const number = z.string().regex(/^[1-9][0-9]{0,11}$/);
const itemRef = (item: { item: string; ref: string }) =>
  ['branch', 'release'].includes(item.item) || number.safeParse(item.ref).success;
const smallJson = z.record(z.string().max(200), z.json()).refine(value => {
  const text = JSON.stringify(value);
  return text.length <= 4000 && !unseenIssue(text) && !credentialLiteral(text);
});
const place = (max: number) => z.string().min(1).max(max).refine(text => !unseenIssue(text));
const known = {
  page: z.strictObject({ kind: z.literal('page'), url: observedLink, login: z.boolean() }),
  github: z.strictObject({
    kind: z.literal('github'), repository: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/),
    item: z.enum(['pull', 'issue', 'branch', 'release']), ref,
  }).refine(itemRef),
  gitlab: z.strictObject({
    kind: z.literal('gitlab'), origin: site, project: z.string().max(255).regex(/^[\w.-]+(?:\/[\w.-]+)+$/),
    item: z.enum(['merge_request', 'issue', 'pipeline', 'branch']), ref, login: z.boolean(),
  }).refine(itemRef),
  jira: z.strictObject({ kind: z.literal('jira'), origin: site, issue: z.string().regex(/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,11}$/), login: z.boolean() }),
  grafana: z.strictObject({
    kind: z.literal('grafana'), origin: site, dashboard: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
    /** Absent while the person has not chosen one of the dashboard's panels. */
    panel: z.int().positive().optional(),
    variables: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,60}$/), z.array(line(200)).min(1).max(20)),
    /** How far back the link looks, `now-6h`; absent means as the dashboard says. */
    from: z.string().regex(/^now-[1-9][0-9]{0,4}[smhdwMy]$/).optional(), login: z.boolean(),
  }),
  tool: z.strictObject({
    kind: z.literal('tool'), server: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/), tool: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), arguments: smallJson,
  }),
  /** `pick` is the choice of the system dialog. The core alone knows the path; `shown` is what the person sees. */
  path: z.strictObject({ kind: z.literal('path'), pick: z.uuid(), shown: place(1024), type: z.enum(['file', 'folder']) }),
  repository: z.strictObject({
    kind: z.literal('repository'), folder: z.uuid(), node: z.string().regex(/^[0-9a-f]{32}$/), name: place(255), branch: ref.optional(),
  }),
  app: z.strictObject({ kind: z.literal('app'), bundle: appBundleId, name: line(100) }),
};
export const observationSubject = z.discriminatedUnion('kind',
  [known.page, known.github, known.gitlab, known.jira, known.grafana, known.tool, known.path, known.repository, known.app]);
export type ObservationSubject = z.infer<typeof observationSubject>;
export type ObservationKind = ObservationSubject['kind'];
export const observationKinds = Object.keys(known) as [ObservationKind, ...ObservationKind[]];

/** Facts of a request, a task or a build; everything else is read as text. */
export const observedFact = z.enum(['state', 'review', 'checks', 'status', 'comments', 'commit']);
export type ObservedFact = z.infer<typeof observedFact>;
export const observationRule = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('changed'), fact: observedFact.optional() }),
  z.strictObject({ kind: z.literal('contains'), text: line(120), gone: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('number'), after: line(120).optional(), op: z.enum(['above', 'below']), value: z.number() }),
  z.strictObject({ kind: z.literal('status'), fact: observedFact.extract(['state', 'review', 'checks', 'status']), is: line(120) }),
  z.strictObject({ kind: z.literal('words'), text: line(500) }),
]);
export type ObservationRule = z.infer<typeof observationRule>;

const factsOf: Record<string, readonly ObservedFact[]> = {
  'github.pull': ['state', 'review', 'checks', 'comments', 'commit'], 'github.issue': ['state', 'comments'], 'github.branch': ['commit', 'checks'], 'github.release': ['state'],
  'gitlab.merge_request': ['state', 'review', 'checks', 'comments', 'commit'], 'gitlab.issue': ['state', 'comments'],
  'gitlab.pipeline': ['checks', 'status', 'commit'], 'gitlab.branch': ['commit', 'checks'], jira: ['status', 'comments'],
};
/** The facts a rule may name for this subject: the others are never there, and such a rule would only report that. */
export const observableFacts = (subject: ObservationSubject): readonly ObservedFact[] => factsOf[subject.kind + ('item' in subject ? '.' + subject.item : '')] ?? [];
/** Minutes between two readings: the least, and what the form proposes. A page read with a login loads whole. */
export function observationPace(subject: Pick<ObservationSubject, 'kind'> & { login?: boolean }) {
  switch (subject.kind) {
    case 'path': case 'repository': return { minimum: 1, usual: 5 };
    case 'tool': return { minimum: 10, usual: 30 };
    case 'app': return { minimum: 30, usual: 60 };
    case 'page': return subject.login ? { minimum: 15, usual: 30 } : { minimum: 5, usual: 15 };
    default: return { minimum: 5, usual: 15 };
  }
}
export const everyMinutes = z.int().min(1).max(10_080);
/** Whether the rule can be checked on this subject at this pace. */
export function observationFits({ subject, rule, everyMinutes: pace }: { subject: ObservationSubject; rule: ObservationRule; everyMinutes: number }) {
  const fact = rule.kind === 'status' || rule.kind === 'changed' ? rule.fact : undefined;
  return pace >= observationPace(subject).minimum && (!fact || observableFacts(subject).includes(fact)) &&
    (subject.kind !== 'grafana' || subject.panel !== undefined);
}

/** Why nothing was read. `variable`: the link gives a variable of the dashboard a value that is not saved there. `sends`: the page
 * shows itself only after it sent something, and an observation only looks. */
export const readFailure = z.enum(['signin', 'access', 'offline', 'quota', 'gone', 'variable', 'sends', 'unsupported']);
export type ReadFailure = z.infer<typeof readFailure>;
export const observedFacts = z.record(z.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/), z.union([z.string().max(300), z.number(), z.boolean()]))
  .refine(facts => Object.keys(facts).length <= 24);
export type ObservedFacts = z.infer<typeof observedFacts>;
/** What every kind of subject comes down to, so there is one rule engine, one history and one card. */
export interface Reading {
  /** Up to 300 characters. */
  title: string;
  /** Up to 16 000 characters. */
  text: string;
  facts: ObservedFacts;
  /** The server's mark of this version of a page: the next request asks only for a newer one. */
  tag?: string;
}
export const readingText = 16_000;
export interface FailedReading { failed: ReadFailure; /** Seconds the server asks to wait. */ retryAfter?: number }

export type SubjectOfText = { subject: ObservationSubject } | { refused: 'secret' | 'address' };
/**
 * What a pasted link names. Nothing here opens it. The person's own sign-in is never assumed: they turn it on for the
 * observation when the address cannot be read without it.
 */
export function subjectFromText(text: string): SubjectOfText {
  const typedAddress = text.trim();
  // «github.com/owner/repo» as people copy it from a message.
  const bare = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}(?:[/?#]\S*)?$/i.test(typedAddress);
  const url = linkOf(bare ? 'https://' + typedAddress : typedAddress);
  if (!url) return { refused: 'address' };
  if (secretLink(url)) return { refused: 'secret' };
  const found = recognized(url);
  const parsed = observationSubject.safeParse(found);
  if (parsed.success) return { subject: parsed.data };
  const page = observationSubject.safeParse({ kind: 'page', url: url.href, login: false });
  return page.success ? { subject: page.data } : { refused: 'address' };
}
function recognized(url: URL): unknown {
  const path = decoded(url.pathname);
  if (!path) return undefined;
  const parts = path.split('/').filter(Boolean);
  if (/^(?:www\.)?github\.com$/.test(url.hostname) && parts.length >= 2 && !githubPages.has(parts[0]!)) return github(parts);
  const gitlab = /^\/(.+?)\/-\/(merge_requests|issues|pipelines|tree|commits|work_items)\/(.+?)\/?$/.exec(path);
  if (gitlab) {
    const [, project, group, rest] = gitlab as unknown as [string, string, string, string];
    const item = { merge_requests: 'merge_request', issues: 'issue', work_items: 'issue', pipelines: 'pipeline' }[group] ?? 'branch';
    return { kind: 'gitlab', origin: url.origin, project, item, ref: item === 'branch' ? rest : rest.split('/')[0], login: false };
  }
  const folder = (index: number) => url.origin + path.slice(0, index);
  const key = /^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,11}$/;
  const browse = path.search(/\/browse\/[A-Z][A-Z0-9_]+-\d+\/?$/);
  if (browse >= 0) return { kind: 'jira', origin: folder(browse), issue: parts.at(-1), login: false };
  const selected = url.searchParams.get('selectedIssue');
  const board = path.search(/\/(?:secure\/RapidBoard|jira\/software)/);
  if (selected && key.test(selected) && board >= 0) return { kind: 'jira', origin: folder(board), issue: selected, login: false };
  const grafana = /\/d(?:-solo)?\/([A-Za-z0-9_-]{1,40})(?:\/[^/]*)?\/?$/.exec(path);
  if (grafana) {
    const panel = /^(?:panel-)?([1-9][0-9]{0,9})$/.exec(url.searchParams.get('viewPanel') ?? url.searchParams.get('panelId') ?? '')?.[1];
    // Only a dashboard says what it shows and for how long; a page of another site may live under /d/ too.
    const own = panel || path.includes('/d-solo/') || url.searchParams.has('orgId') || [...url.searchParams.keys()].some(name => name.startsWith('var-')) ||
      /(?:^|[.-])grafana(?:[.-]|$)/.test(url.hostname) || /\/grafana$/.test(path.slice(0, grafana.index));
    if (!own) return undefined;
    const variables: Record<string, string[]> = {};
    for (const [name, value] of url.searchParams) if (name.startsWith('var-') && value) (variables[name.slice(4)] ??= []).push(value);
    const from = url.searchParams.get('from') ?? '';
    return { kind: 'grafana', origin: folder(grafana.index), dashboard: grafana[1], variables, login: false,
      ...(panel && { panel: Number(panel) }), ...(/^now-[1-9][0-9]{0,4}[smhdwMy]$/.test(from) && { from }) };
  }
  return undefined;
}
function decoded(path: string) {
  try { return decodeURIComponent(path); } catch { return undefined; }
}
const githubPages = new Set(['orgs', 'settings', 'features', 'marketplace', 'topics', 'search', 'notifications', 'sponsors', 'login', 'about',
  'explore', 'collections', 'trending', 'apps', 'users', 'enterprise', 'security', 'solutions', 'customer-stories']);
function github([owner, name, section, ...rest]: string[]) {
  const base = { kind: 'github', repository: owner + '/' + name!.replace(/\.git$/, '') };
  switch (section) {
    case undefined: return { ...base, item: 'branch', ref: 'HEAD' };
    case 'pull': return { ...base, item: 'pull', ref: rest[0] };
    case 'issues': return { ...base, item: 'issue', ref: rest[0] };
    case 'tree': case 'commits': return { ...base, item: 'branch', ref: rest.join('/') || 'HEAD' };
    case 'releases': return { ...base, item: 'release', ref: rest[0] === 'tag' ? rest.slice(1).join('/') : 'latest' };
    default: return undefined;
  }
}

const escaped = (value: string) => value.split('/').map(encodeURIComponent).join('/');
/** The link a person opens to see the same thing, when there is one. */
export function subjectLink(subject: ObservationSubject): string | undefined {
  switch (subject.kind) {
    case 'page': return subject.url;
    case 'github': {
      const base = 'https://github.com/' + subject.repository;
      if (subject.item === 'release') return base + '/releases' + (subject.ref === 'latest' ? '/latest' : '/tag/' + escaped(subject.ref));
      return subject.item === 'branch' ? base + (subject.ref === 'HEAD' ? '' : '/tree/' + escaped(subject.ref)) :
        base + (subject.item === 'pull' ? '/pull/' : '/issues/') + subject.ref;
    }
    case 'gitlab': return subject.origin + '/' + subject.project + '/-/' +
      { merge_request: 'merge_requests', issue: 'issues', pipeline: 'pipelines', branch: 'tree' }[subject.item] + '/' + escaped(subject.ref);
    case 'jira': return subject.origin + '/browse/' + subject.issue;
    case 'grafana': {
      const query = new URLSearchParams();
      for (const [name, values] of Object.entries(subject.variables)) for (const value of values) query.append('var-' + name, value);
      if (subject.from) { query.append('from', subject.from); query.append('to', 'now'); }
      if (subject.panel) query.append('viewPanel', String(subject.panel));
      return subject.origin + '/d/' + subject.dashboard + (query.size ? '?' + query.toString() : '');
    }
    default: return undefined;
  }
}
/** The whole address, tool or place as the person reads it on a card before they allow it. */
export function subjectText(subject: ObservationSubject): string {
  switch (subject.kind) {
    case 'tool': return 'сервер ' + subject.server + ', инструмент ' + subject.tool +
      (Object.keys(subject.arguments).length ? ', данные ' + JSON.stringify(subject.arguments) : ', без данных');
    case 'path': return subject.shown;
    case 'repository': return subject.name + (subject.branch ? ', ветка ' + subject.branch : '');
    case 'app': return subject.name + ' (' + subject.bundle + ')';
    default: return subjectLink(subject)!;
  }
}
export const usesLogin = (subject: ObservationSubject) => 'login' in subject && subject.login;
const factNames: Record<string, string> = {
  state: 'Состояние', review: 'Проверка людьми', checks: 'Автоматические проверки', status: 'Статус', comments: 'Комментарии', commit: 'Последний коммит',
  draft: 'Черновик', updated: 'Обновлено', tag: 'Метка', assignee: 'Исполнитель', resolution: 'Решение', priority: 'Приоритет',
  series: 'Рядов', last: 'Последнее значение', highest: 'Наибольшее', lowest: 'Наименьшее',
  size: 'Размер', changed: 'Изменён', digest: 'Содержимое', entries: 'Файлов и папок', branch: 'Ветка', branches: 'Веток',
};
const factValues: Record<string, Record<string, string>> = {
  state: { open: 'открыт', closed: 'закрыт', merged: 'влит', locked: 'закрыт для изменений', none: 'ещё нет', published: 'опубликован' },
  review: { approved: 'одобрено', changes: 'просят исправить', pending: 'решения нет' },
  checks: { success: 'прошли', failure: 'не прошли', running: 'идут', none: 'нет' },
};
export const factName = (name: string) => factNames[name] ?? name;
/** A fact in words; a status keeps the name its own system gives it. */
export function factText(name: string, value: string | number | boolean) {
  if (typeof value === 'boolean') return value ? 'да' : 'нет';
  if (typeof value === 'number') return String(value).replace('.', ',');
  return (Object.hasOwn(factValues, name) ? factValues[name]![value] : undefined) ?? (name === 'commit' || name === 'digest' ? value.slice(0, 12) : value);
}
export function ruleText(rule: ObservationRule): string {
  switch (rule.kind) {
    case 'changed': return rule.fact ? 'изменится: ' + factName(rule.fact).toLowerCase() : 'любое изменение';
    case 'contains': return (rule.gone ? 'пропадёт текст «' : 'появится текст «') + rule.text + '»';
    case 'number': return 'число' + (rule.after ? ' после «' + rule.after + '»' : '') + (rule.op === 'above' ? ' станет больше ' : ' станет меньше ') +
      String(rule.value).replace('.', ',');
    case 'status': return factName(rule.fact).toLowerCase() + ' станет «' + factText(rule.fact, rule.is) + '»';
    case 'words': return 'своими словами: «' + rule.text + '»';
  }
}
