import { z } from 'zod';
import { readingText, type ObservationSubject, type Reading } from '@flow/shared';
import { ask, oneLine, ReadRefused, type ObserveTransport } from './observe-api.js';

// S8-10: a panel of a Grafana dashboard. Grafana runs the queries as the saved panel defines them. A link may only choose
// values of the dashboard's own variables, and an agent may have written the link: a value goes into a query when the
// dashboard has it saved, or when it is one plain word that cannot be a piece of a query in any language.
type Subject = Extract<ObservationSubject, { kind: 'grafana' }>;
const source = z.union([z.looseObject({ uid: z.string().nullish(), type: z.string().nullish() }), z.string()]).nullish();
const targetBody = z.looseObject({ refId: z.string().max(100).optional(), hide: z.boolean().optional(), datasource: source });
const panelBody = z.looseObject({
  id: z.number().int().optional(), title: z.string().optional(), type: z.string().optional(), datasource: source, targets: z.array(targetBody).optional(),
  panels: z.array(z.unknown()).optional(), timeFrom: z.string().nullish(), libraryPanel: z.looseObject({ uid: z.string().optional() }).nullish(),
});
type Panel = z.infer<typeof panelBody>;
const choice = z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]).nullish();
const dashboardBody = z.looseObject({ dashboard: z.looseObject({
  title: z.string().optional(), panels: z.array(z.unknown()).optional(), time: z.looseObject({ from: z.string().optional() }).nullish(),
  templating: z.looseObject({ list: z.array(z.looseObject({ name: z.string(), type: z.string().optional(), multi: z.boolean().nullish(), allValue: z.string().nullish(),
    query: z.unknown().optional(), current: z.looseObject({ value: choice }).nullish(), options: z.array(z.looseObject({ value: choice })).nullish() })).optional() }).nullish(),
}) });
type Dashboard = z.infer<typeof dashboardBody>['dashboard'];
interface Source { uid: string; type: string }

const flat = (panels: unknown[]): Panel[] => panels.flatMap(raw => {
  const panel = panelBody.safeParse(raw);
  return panel.success ? [panel.data, ...flat(panel.data.panels ?? [])] : [];
});
async function dashboardOf(api: ObserveTransport, subject: Subject) {
  const { dashboard } = await ask(api, { path: 'api/dashboards/uid/' + subject.dashboard }, dashboardBody);
  if (!dashboard.panels) throw new ReadRefused('unsupported');
  return { dashboard, panels: flat(dashboard.panels).filter(panel => panel.type !== 'row' && panel.id && panel.id > 0) };
}
/** The panels to choose from when the link names a whole dashboard. */
export async function grafanaPanels(api: ObserveTransport, subject: Subject) {
  const { dashboard, panels } = await dashboardOf(api, subject);
  return { title: oneLine(dashboard.title, 200) || 'Панель Grafana', panels: panels.filter(panel => panel.type !== 'text').slice(0, 100)
    .map(panel => ({ id: panel.id!, title: oneLine(panel.title, 200) || 'Панель ' + panel.id })) };
}

const textual = new Set(['prometheus', 'loki', 'grafana-amazonprometheus-datasource', 'grafana-azureprometheus-datasource']);
const escapeRegex = (value: string) => value.replace(/[\\^$*+?.()|[\]{}/]/g, '\\$&');
const inQuotes = (value: string) => value.replace(/\\/g, '\\\\\\\\').replace(/[$^*{}[\]'+?.()|]/g, '\\\\$&').replace(/"/g, '\\"');
/** One word without spaces, quotes, brackets or the beginning of a comment. */
const plainWord = (value: string, type: string) => /^[\p{L}\p{N}_.:/-]+$/u.test(value) && !value.includes('--') && (textual.has(type) || !value.includes('//'));
function written(values: string[], type: string, format: string | undefined, many: boolean) {
  const list = (each: (value: string) => string, separator: string) => values.map(each).join(separator);
  const quoted = (mark: string) => list(value => mark + value + mark, ',');
  switch (format) {
    case 'raw': case 'csv': return values.join(',');
    case 'pipe': return values.join('|');
    case 'regex': return values.length === 1 ? escapeRegex(values[0]!) : '(' + list(escapeRegex, '|') + ')';
    case 'singlequote': case 'sqlstring': return quoted("'");
    case 'doublequote': return quoted('"');
    case 'json': return JSON.stringify(values);
    case undefined: break;
    // A format Flow does not know would run another query than the dashboard's.
    default: throw new ReadRefused('unsupported');
  }
  // As Grafana itself writes them into PromQL: a plain value inside quotes, several as an expression.
  if (textual.has(type)) return !many ? values[0]!.replace(/["\\]/g, '\\$&') :
    values.length === 1 ? inQuotes(values[0]!) : '(' + list(inQuotes, '|') + ')';
  if (/sql|postgres|clickhouse|oracle|mssql/i.test(type) && many) return quoted("'");
  if (/elasticsearch|opensearch/.test(type) && many) return '(' + list(value => '"' + value + '"', ' OR ') + ')';
  return values.length === 1 ? values[0]! : '{' + values.join(',') + '}';
}
function variables(dashboard: Dashboard, subject: Subject) {
  const known = new Map((dashboard.templating?.list ?? []).map(item => [item.name, item]));
  return (name: string, type: string, format?: string): string | undefined => {
    const item = known.get(name);
    if (!item) return undefined;
    const texts = (value: z.infer<typeof choice>) => value === null || value === undefined ? [] : (Array.isArray(value) ? value : [value]).map(String);
    const linked = Object.hasOwn(subject.variables, name);
    let values = linked ? subject.variables[name]! : texts(item.current?.value);
    if (!values.length && ['constant', 'textbox'].includes(item.type ?? '') && typeof item.query === 'string') values = [item.query];
    if (values.includes('$__all') || (values.length === 1 && values[0] === 'All')) {
      // The dashboard's own expression for «everything» goes in as it is written there.
      if (item.allValue) return item.allValue;
      values = (item.options ?? []).flatMap(option => texts(option.value)).filter(value => value !== '$__all');
      if (!values.length) {
        if (textual.has(type)) return '.*';
        throw new ReadRefused('unsupported');
      }
    }
    if (!values.length) return '';
    const saved = new Set([item.current, ...item.options ?? []].flatMap(option => texts(option?.value)));
    if (linked && values.some(value => !saved.has(value) && !plainWord(value, type))) throw new ReadRefused('variable');
    return written(values, type, format, !!item.multi || values.length > 1);
  };
}
type Lookup = ReturnType<typeof variables>;
function filled(value: unknown, type: string, lookup: Lookup): unknown {
  if (typeof value === 'string') return value.replace(/\$\{(\w+)(?::(\w+))?\}|\[\[(\w+)(?::(\w+))?\]\]|\$(\w+)/g,
    (whole, braced?: string, format?: string, square?: string, other?: string, plain?: string) => lookup((braced ?? square ?? plain)!, type, format ?? other) ?? whole);
  if (Array.isArray(value)) return value.map(item => filled(item, type, lookup));
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, filled(item, type, lookup)])) : value;
}

const known = z.looseObject({ defaultDatasource: z.string().optional(),
  datasources: z.record(z.string(), z.looseObject({ uid: z.string().optional(), type: z.string().optional(), isDefault: z.boolean().optional() })) });
/** A panel names its source by uid, by name, through a variable or not at all: the list Grafana gives every user settles it. */
function sources(api: ObserveTransport, lookup: Lookup) {
  let list: Promise<z.infer<typeof known>> | undefined;
  return async (value: z.infer<typeof source>): Promise<Source> => {
    const uid = filled(typeof value === 'string' ? value : value?.uid ?? undefined, '', lookup) as string | undefined;
    const type = typeof value === 'object' ? value?.type ?? undefined : undefined;
    if (uid === '__expr__' || type === '__expr__') return { uid: '__expr__', type: '__expr__' };
    // Other panels' results and Grafana's own live data have no saved query to run.
    if (uid?.startsWith('--') || uid === 'grafana' || type === 'datasource') throw new ReadRefused('unsupported');
    if (uid && type && uid !== 'default') return { uid, type };
    const { datasources, defaultDatasource } = await (list ??= ask(api, { path: 'api/frontend/settings' }, known));
    const wanted = uid && uid !== 'default' ? uid : undefined;
    const found = wanted ? Object.entries(datasources).find(([name, item]) => item.uid === wanted || name === wanted)?.[1] :
      Object.values(datasources).find(item => item.isDefault) ?? datasources[defaultDatasource ?? ''];
    if (!found?.uid || !found.type) throw new ReadRefused('unsupported');
    return { uid: found.uid, type: found.type };
  };
}

const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800, M: 2_592_000, y: 31_536_000 };
function interval(from: string) {
  const [, amount, unit] = /^now-(\d+)([smhdwMy])/.exec(from) ?? [];
  const seconds = amount ? Number(amount) * units[unit!]! : 3600;
  return Math.max(1000, Math.round(seconds / 500 / 5) * 5000);
}
const cell = z.union([z.number(), z.string(), z.boolean(), z.null()]).catch(null);
const frames = z.looseObject({ results: z.record(z.string(), z.looseObject({ error: z.string().optional(), status: z.number().optional(), frames: z.array(z.looseObject({
  schema: z.looseObject({ name: z.string().optional(), fields: z.array(z.looseObject({ name: z.string().optional(), type: z.string().optional(),
    labels: z.record(z.string(), z.string()).nullish(), config: z.looseObject({ displayName: z.string().optional(), displayNameFromDS: z.string().optional() }).nullish() })).optional() }),
  data: z.looseObject({ values: z.array(z.array(cell)).optional() }).optional(),
})).optional() })) });
const shownNumber = (value: number) => String(Number(value.toPrecision(12)));

export async function grafanaReading(api: ObserveTransport, subject: Subject): Promise<Reading> {
  const { dashboard, panels } = await dashboardOf(api, subject);
  let panel = panels.find(item => item.id === subject.panel);
  if (!panel) throw new ReadRefused('gone');
  if (panel.libraryPanel?.uid && !panel.targets) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(panel.libraryPanel.uid)) throw new ReadRefused('unsupported');
    const shared = await ask(api, { path: 'api/library-elements/' + panel.libraryPanel.uid }, z.looseObject({ result: z.looseObject({ model: panelBody }) }));
    panel = { ...shared.result.model, id: panel.id, title: panel.title || shared.result.model.title };
  }
  const targets = panel.targets ?? [];
  if (!targets.length || targets.length > 26) throw new ReadRefused('unsupported');
  const lookup = variables(dashboard, subject), resolve = sources(api, lookup);
  const mixed = (value: z.infer<typeof source>) => (typeof value === 'string' ? value : value?.uid) === '-- Mixed --';
  const queries = await Promise.all(targets.map(async (target, index) => {
    const place = await resolve(target.datasource ?? (mixed(panel.datasource) ? undefined : panel.datasource));
    return { ...filled(target, place.type, lookup) as typeof target, refId: target.refId ?? String.fromCharCode(65 + index), datasource: place, hide: !!target.hide };
  }));
  // A hidden query matters only to an expression that counts from it.
  const counted = queries.some(query => query.datasource.type === '__expr__');
  const asked = queries.filter(query => !query.hide || counted);
  const range = panel.timeFrom && /^\d+[smhdwMy]$/.test(panel.timeFrom) ? 'now-' + panel.timeFrom : subject.from ?? dashboard.time?.from ?? 'now-1h';
  const from = range.startsWith('now') ? range : String(Date.parse(range));
  if (from === 'NaN') throw new ReadRefused('unsupported');
  const step = interval(range);
  const answer = await ask(api, { path: 'api/ds/query', body: { from, to: 'now', queries: asked.map(query => ({ ...query, intervalMs: step, maxDataPoints: 500 })) } }, frames);

  const lines: string[] = [], last: number[] = [];
  for (const { refId, hide } of asked) {
    const result = answer.results[refId];
    if (hide || !result) continue;
    if (result.error) throw new ReadRefused(result.status === 401 || result.status === 403 ? 'access' : 'offline');
    for (const frame of result.frames ?? []) {
      const fields = frame.schema.fields ?? [], values = frame.data?.values ?? [];
      const time = fields.findIndex(field => field.type === 'time');
      const numeric = fields.flatMap((field, index) => field.type === 'number' ? [index] : []);
      if (time >= 0 || (numeric.length === fields.length && values.every(column => column.length <= 1))) {
        for (const index of numeric) {
          const field = fields[index]!;
          const labels = Object.entries(field.labels ?? {}).filter(([name]) => name !== '__name__').map(([name, value]) => name + '=' + value).join(', ');
          const name = oneLine(field.config?.displayNameFromDS || field.config?.displayName || labels || (field.name && !/^value$/i.test(field.name) ? field.name : '') ||
            frame.schema.name || refId, 200);
          const column = (values[index] ?? []).filter(value => typeof value === 'number');
          const value = column.at(-1);
          lines.push(name + ': ' + (value === undefined ? 'нет данных' : shownNumber(value)));
          if (value !== undefined) last.push(value);
        }
      } else {
        lines.push(fields.map(field => oneLine(field.name, 60)).join(' | '));
        for (let row = 0; row < Math.min(50, values[0]?.length ?? 0); row++)
          lines.push(values.map(column => {
            const value = column[row];
            return typeof value === 'number' ? shownNumber(value) : oneLine(String(value ?? ''), 200);
          }).join(' | '));
      }
      if (lines.length > 200) break;
    }
  }
  const title = [oneLine(panel.title, 150), oneLine(dashboard.title, 140)].filter(Boolean).join(' · ') || 'Панель Grafana';
  return { title, text: (lines.length ? lines.join('\n') : 'Нет данных').slice(0, readingText),
    facts: { series: lines.length, ...(last.length === 1 && { last: last[0]! }), ...(last.length > 1 && { highest: Math.max(...last), lowest: Math.min(...last) }) } };
}
