import { type PollableConnection } from './services.ts';
import { type WatchCondition, type WatchInput } from './watches.ts';
import { projectName, referenceName } from './workflows.ts';

// S6-17.3e3: what a watch may follow outside the test profile, and the names the readers of the
// company systems give to objects, statuses and people. The form and the core share them.

const cyrillic: Record<string, string> = Object.fromEntries(([
  ['а', 'a'], ['б', 'b'], ['в', 'v'], ['г', 'g'], ['д', 'd'], ['е', 'e'], ['ё', 'e'], ['ж', 'zh'], ['з', 'z'], ['и', 'i'], ['й', 'y'],
  ['к', 'k'], ['л', 'l'], ['м', 'm'], ['н', 'n'], ['о', 'o'], ['п', 'p'], ['р', 'r'], ['с', 's'], ['т', 't'], ['у', 'u'], ['ф', 'f'],
  ['х', 'h'], ['ц', 'ts'], ['ч', 'ch'], ['ш', 'sh'], ['щ', 'sch'], ['ъ', ''], ['ы', 'y'], ['ь', ''], ['э', 'e'], ['ю', 'yu'], ['я', 'ya'],
] as const).flatMap(([letter, latin]) => [[letter, latin], [letter.toUpperCase(), latin.slice(0, 1).toUpperCase() + latin.slice(1)]]));

/**
 * A name for rules and watches: the system's own when it fits, else a stable ASCII form.
 * «В работе» becomes V-rabote, so a status a person types matches the one Jira sends.
 */
export function referenceOf(value: unknown, fallback: string) {
  const text = typeof value === 'string' ? value.normalize('NFC').trim() : '';
  if (referenceName.safeParse(text).success) return text;
  const ascii = text.replace(/[а-яё]/gi, letter => cyrillic[letter] ?? '')
    .replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9]+|-+$/g, '').slice(0, 80);
  if (referenceName.safeParse(ascii).success) return ascii;
  const spare = fallback.slice(0, 80).replace(/[^A-Za-z0-9]+$/, '');
  return referenceName.safeParse(spare).success ? spare : 'unknown';
}
/** What a person typed as such a name, or undefined when nothing of it is left. */
export function typedReference(text: string) {
  const name = referenceOf(text, '');
  return name === 'unknown' && text.trim() !== 'unknown' ? undefined : name;
}

export function gitlabProjectName(path: string) {
  const slug = path.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '');
  return projectName.parse(slug.length > 64 ? slug.slice(-64).replace(/^[^a-z0-9]+/, '') : slug);
}
export const gitlabBranchObject = (branch: string) => referenceOf('branch-' + branch, 'branch');

/** The projects of a connection as events name them, with the name people know. */
export function watchedProjects(connection: PollableConnection): { project: string; title: string }[] {
  if (connection.kind === 'gitlab') return connection.projects.map(path => ({ project: gitlabProjectName(path), title: path }));
  return connection.projects.map(key => ({ project: key.toLowerCase(), title: key }));
}
/** The project an issue key belongs to: PAY-12 is an issue of pay. */
export const jiraProjectOf = (key: string) => /^([A-Z][A-Z0-9_]{1,19})-[1-9][0-9]{0,11}$/.exec(key)?.[1]?.toLowerCase();

/** Company events a connection delivers for these conditions. A JQL result and the error frequency are not read there. */
export const companyWatchEvents: Record<PollableConnection['kind'], WatchCondition['event'][]> = {
  jira: ['issue.status', 'issue.assignee', 'issue.field', 'issue.comment'],
  gitlab: ['mr.comment', 'mr.review', 'pipeline.status'],
  sentry: [],
};
/** Whether a saved connection reads this object. Everything else would wait for an event that never comes. */
export function companyWatchable(connections: readonly PollableConnection[], item: Pick<WatchInput, 'source' | 'project' | 'target' | 'condition'>) {
  const connection = connections.find(entry => entry.kind === item.source);
  if (!connection || !companyWatchEvents[connection.kind].includes(item.condition.event) ||
      !watchedProjects(connection).some(entry => entry.project === item.project)) return false;
  if (connection.kind === 'jira') return jiraProjectOf(item.target) === item.project;
  return connection.kind === 'gitlab' && (/^mr-[1-9][0-9]{0,9}$/.test(item.target) ||
    item.condition.event === 'pipeline.status' && /^branch-/.test(item.target));
}
