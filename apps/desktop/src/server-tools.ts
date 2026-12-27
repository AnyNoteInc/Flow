import { createHash } from 'node:crypto';
import {
  credentialLiteral, externalServerName, maxServerTools, remoteToolName, visibleText, type ServerMemory, type ServerToolAccess,
} from '@flow/shared';

type Data = Record<string, unknown>;
export type StoredTool = ServerMemory['tools'][number];
const record = (item: unknown): item is Data => !!item && typeof item === 'object' && !Array.isArray(item);
const mark = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 6);
/** One line a person can read; nothing hidden stays in it. */
export function plainText(value: unknown, max: number) {
  if (typeof value !== 'string') return '';
  const text = Array.from(value.slice(0, max * 4).replace(/\s+/g, ' '), letter => visibleText(letter) ? letter : '').join('').trim();
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

const letters = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 24).replace(/-+$/, '');
/** The short name of a server when nobody else has it, if its title gives one. */
export const plainAlias = (title: string) => externalServerName.safeParse(letters(title)).data;
/** The part of a tool name that stands for the server. */
export function serverAlias(title: string, taken: ReadonlySet<string>, path: string) {
  const plain = plainAlias(title);
  if (plain && !taken.has(plain)) return plain;
  const base = letters(title).slice(0, 17).replace(/-+$/, '') || 'server';
  for (let turn = 0; ; turn++) {
    const end = '-' + mark(turn ? path + '/' + turn : path), name = (externalServerName.safeParse(base + end).success ? base : 'server') + end;
    if (!taken.has(name)) return name;
  }
}

/** The proxy of a company names tools `<server>-<tool>` or `<server>_<tool>`. */
function plainName(server: string, wire: string) {
  const rest = [server + '-', server + '_'].find(prefix => wire.startsWith(prefix) && wire.length > prefix.length);
  return (rest ? wire.slice(rest.length) : wire).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '');
}
/** `getIssue`, `issue.get` and names longer than Codex takes all get a short one; the server still hears its own. */
export function toolAliases(server: string, names: readonly string[], known: ReadonlyMap<string, string> = new Map()) {
  const found = new Map<string, string>();
  const plain = (wire: string) => plainName(server, wire);
  const used = new Set<string>();
  const give = (wire: string, name: string) => { found.set(wire, name); used.add(name); };
  // A name the person has already given rights to never moves to another tool.
  for (const wire of names) { const name = known.get(wire); if (name && !used.has(name)) give(wire, name); }
  for (const wire of names) if (!found.has(wire) && plain(wire) === wire && remoteToolName.safeParse(wire).success && !used.has(wire)) give(wire, wire);
  for (const wire of names) {
    if (found.has(wire)) continue;
    const name = plain(wire);
    if (remoteToolName.safeParse(name).success && !used.has(name)) { give(wire, name); continue; }
    const base = name.slice(0, 33).replace(/_+$/, '');
    const long = base + '_' + mark(wire);
    give(wire, remoteToolName.safeParse(long).success ? long : 'tool_' + mark(wire));
  }
  return found;
}

const plainKeys = new Set(['type', 'enum', 'const', 'default', 'required', 'format', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf', 'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties', 'dependentRequired']);
const maps = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const lists = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
const nested = new Set(['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames']);
const maxSchema = 16 * 1024;

/** The parameters of a tool as the model needs them: known keywords only, short texts, nothing outside the schema itself. */
export function toolSchema(raw: unknown, sensitive: (value: string) => boolean, texts = [400, 80, 0]): StoredTool['schema'] {
  if (!record(raw) || (raw.type !== undefined && raw.type !== 'object')) return;
  function part(value: unknown, about: number, depth: number): unknown {
    if (typeof value === 'boolean') return value;
    if (!record(value) || depth > 12) return {};
    return Object.fromEntries(Object.entries(value).flatMap(([key, field]): [string, unknown][] => {
      if (maps.has(key) && record(field)) return [[key, Object.fromEntries(Object.entries(field).map(([name, item]) => [name, part(item, about, depth + 1)]))]];
      if (lists.has(key) && Array.isArray(field)) return [[key, field.map(item => part(item, about, depth + 1))]];
      if (nested.has(key)) return [[key, Array.isArray(field) ? field.map(item => part(item, about, depth + 1)) : part(field, about, depth + 1)]];
      if (key === '$ref') return typeof field === 'string' && field.startsWith('#') ? [[key, field]] : [];
      if (key === 'description' || key === 'title') {
        const text = key === 'title' ? '' : plainText(field, about);
        return text && !credentialLiteral(text) && !sensitive(text) ? [[key, text]] : [];
      }
      return plainKeys.has(key) ? [[key, field]] : [];
    }));
  }
  for (const about of texts) {
    const schema = { ...part(raw, about, 0) as Data, type: 'object' as const };
    const text = JSON.stringify(schema);
    if (Buffer.byteLength(text) > maxSchema) continue;
    // A key inside the parameters themselves is a mistake of the server that nobody should repeat.
    return credentialLiteral(text) || sensitive(text) ? undefined : JSON.parse(text) as StoredTool['schema'];
  }
}

function access(annotations: unknown): ServerToolAccess {
  if (!record(annotations)) return 'unknown';
  if (annotations.destructiveHint === true || annotations.readOnlyHint === false) return 'write';
  return annotations.readOnlyHint === true ? 'read' : 'unknown';
}

/** What a server says about its tools. One of them that breaks the rules never hides the others. */
export function describeTools(raw: readonly unknown[], { title, enabled, disabled, ask, known, sensitive }: {
  title: string; enabled?: readonly string[]; disabled?: readonly string[]; ask?: readonly string[];
  known: readonly StoredTool[]; sensitive: (value: string) => boolean;
}): StoredTool[] {
  const unsafe = (text: string) => credentialLiteral(text) || sensitive(text);
  const items = new Map<string, Data>();
  for (const item of raw) {
    if (!record(item) || typeof item.name !== 'string' || !item.name || item.name.length > 128 || !visibleText(item.name) || unsafe(item.name) ||
        items.has(item.name) || items.size >= maxServerTools) continue;
    items.set(item.name, item);
  }
  // The names come from all tools, so that a filter in the file does not rename the rest.
  const aliases = toolAliases(title, [...items.keys()], new Map(known.map(tool => [tool.wire, tool.name])));
  // A restriction holds for every spelling of a name; a permission for the name itself and its alias.
  const named = (list: readonly string[] | undefined, wire: string) => !!list?.some(name => name === wire || name === aliases.get(wire));
  const limited = (list: readonly string[] | undefined, wire: string) => named(list, wire) || !!list?.some(name => plainName(title, name) === plainName(title, wire));
  return [...items].flatMap(([wire, item]) => {
    if ((enabled && !named(enabled, wire)) || limited(disabled, wire)) return [];
    const name = plainText(item.title ?? (record(item.annotations) ? item.annotations.title : undefined), 128);
    const about = plainText(item.description, 1024);
    const said = access(item.annotations);
    const schema = toolSchema(item.inputSchema, sensitive);
    return [{ name: aliases.get(wire)!, wire, ...(name && name !== wire && !unsafe(name) && { title: name }), about: unsafe(about) ? '' : about,
      access: said === 'read' && limited(ask, wire) ? 'unknown' as const : said, ...(schema ? { schema } : { unusable: true as const }) }];
  });
}
