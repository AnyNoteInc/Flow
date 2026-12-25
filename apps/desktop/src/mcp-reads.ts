import type { ServerSource } from '@flow/config';
import { credentialLiteral, remoteToolName, sensitiveKey, withoutCode, withoutInline } from '@flow/shared';

// Names are exact. A server cannot obtain a new capability with a readOnlyHint,
// a plausible prefix, or by adding a tool after the user reviewed its list.
const reads: Record<string, string[]> = {
  April: ['get_report', 'list_namespaces', 'list_reports', 'read_report'],
  Figma: ['figma_get_node', 'figma_get_subtree', 'figma_list_screens', 'figma_search'],
  blink_mcp: ['get_menu', 'get_page', 'list_menus', 'list_recent_menus', 'list_spaces', 'search_internal'],
  confluence: ['get_comments', 'get_page', 'get_tree', 'search'],
  context7: ['query_docs', 'resolve_library_id'],
  gitlab: ['get_merge_request', 'get_pipeline', 'list_merge_requests', 'list_pipelines'],
  grafana: ['get_dashboard_summary', 'list_datasources', 'search_dashboards', 'search_folders',
    'list_prometheus_metric_names', 'list_prometheus_label_names', 'list_loki_label_names'],
  it_knowledgebase: ['query_knowledgebase', 'search_docs', 'search_messenger'],
  jira: ['get_issue', 'get_issue_history', 'get_workflow', 'list_versions', 'search'],
  litellm: ['confluence_get_page', 'confluence_search', 'jira_get_issue', 'jira_search',
    'gitlab_list_merge_requests', 'sentry_list_projects', 'sl_find_service', 'stash_list_pull_requests'],
  obsidian: ['get_frontmatter', 'get_note_outline', 'get_notes_info', 'get_vault_stats', 'list_all_tags',
    'list_directory', 'read_note', 'read_note_lines', 'search_notes'],
  okno: ['check_connection', 'find_free_time', 'find_person', 'get_event', 'list_events', 'list_folders', 'list_invitations'],
  sentry: ['get_issue', 'list_issues', 'list_projects'],
  sl: ['find_component', 'find_service', 'get_component', 'get_service'],
  stash: ['get_build_status', 'get_pull_request', 'list_build_statuses', 'list_pull_requests'],
  tochka_ui: ['docs_list', 'docs_show', 'docs_show_story'],
};
export function readManifest(name: string) {
  return Object.hasOwn(reads, name) ? reads[name] : undefined;
}

type Data = Record<string, unknown>;
export const record = (item: unknown): item is Data => !!item && typeof item === 'object' && !Array.isArray(item);
const deny = () => new Error('Unsupported MCP operation');

export function liveInventory(source: ServerSource, raw: unknown) {
  const { name, value } = source;
  const manifest = readManifest(name);
  if (!manifest || !Array.isArray(raw)) throw deny();
  // The proxy emits <server>-<tool> over HTTP. Codex also accepts
  // <server>_<tool>. Approval binds the exact wire name in either case.
  const normalize = (remote: string) => {
    const prefixed = remote.startsWith(name + '-') || remote.startsWith(name + '_');
    return (prefixed ? remote.slice(name.length + 1) : remote).replaceAll('-', '_');
  };
  const blocked = new Set([...(value.disabled_tools ?? []), ...(value.flow?.ask ?? [])].map(normalize));
  const found = new Map<string, { name: string; parameters: Data; required: string[] }>();
  for (const item of raw) {
    if (!record(item) || typeof item.name !== 'string' || !record(item.inputSchema)) continue;
    const remote = item.name;
    const local = normalize(remote);
    if (!manifest.includes(local) || !remoteToolName.safeParse(local).success) continue;
    if (item.annotations != null && (!record(item.annotations) || item.annotations.destructiveHint === true ||
        item.annotations.readOnlyHint === false)) continue;
    if ((value.enabled_tools && !value.enabled_tools.includes(remote)) ||
        blocked.has(local)) continue;
    if (found.has(local)) throw deny();
    const schema = item.inputSchema;
    const properties = schema.properties ?? {};
    if (!record(properties) || Object.keys(properties).length > 64) continue;
    // Return only parameter names and primitive types. Instructions, URLs,
    // prompts, executable schemas or examples from upstream are never trusted.
    const parameters = Object.fromEntries(Object.entries(properties).sort(([a],[b]) => a.localeCompare(b, 'en'))
      .filter(([key]) => /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) && !sensitiveKey.test(key))
      .map(([key, spec]) => [key, record(spec) && typeof spec.type === 'string' &&
        ['string','boolean','number','integer','array','object'].includes(spec.type) ? spec.type : 'any']));
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (!required.every(key => typeof key === 'string' && Object.hasOwn(parameters, key))) continue;
    found.set(local, { name: remote, parameters, required: [...required].sort() });
  }
  return found;
}

export function readArguments(args: Data) {
  const text = JSON.stringify(args);
  if (Buffer.byteLength(text) > 24_576 || credentialLiteral(text) || text.includes('$' + '{secret:')) throw deny();
  function inspect(value: unknown, depth = 0) {
    if (depth > 6) throw deny();
    if (record(value)) {
      for (const [k,v] of Object.entries(value)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(k) || sensitiveKey.test(k) ||
            /^(?:constructor|prototype|command|headers|endpoint|env|cwd|script|shell|outputFile|filename|saveTo|write|execute)$/i.test(k)) throw deny();
        inspect(v, depth + 1);
      }
    } else if (Array.isArray(value)) {
      if (value.length > 100) throw deny();
      for (const element of value) inspect(element, depth + 1);
    }
  }
  inspect(args);
  return args;
}

// MCP peers often return JSON as text, and put more JSON inside its strings. An escaped
// line break or quotation mark hides code and credentials from checks that read plain text.
const nesting = 6;
const escapes: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

// Undoes one level of JSON escaping wherever it occurs, also outside a complete document.
function unescaped(text: string) {
  return text.replace(/\\(?:u([\da-fA-F]{4})|(["\\/bfnrt]))/g, (_, code: string | undefined, mark: string) =>
    code ? String.fromCharCode(parseInt(code, 16)) : escapes[mark] ?? mark);
}

// The end of the string which opens at a quotation mark. A raw line break ends an unfinished one.
function stringEnd(text: string, start: number) {
  let at = start + 1;
  while (at < text.length && !'"\n\r'.includes(text[at]!)) at += text[at] === '\\' && !'\n\r'.includes(text[at + 1] ?? '\n') ? 2 : 1;
  return at;
}

function decoded(raw: string) {
  try { return JSON.parse('"' + raw + '"') as string; } catch { return unescaped(raw); }
}

// Changes only the JSON strings that contain code. Numbers, spacing and every other string stay as they were,
// and a document is recognized after a heading, in a stream of lines or when its end is missing.
function cleanStrings(line: string, depth: number, whole: boolean) {
  let out = '', from = 0;
  for (let open = line.indexOf('"'); open >= 0; open = line.indexOf('"', open)) {
    // A quotation mark after a letter or a digit does not open a string. This keeps 5" from shifting all others.
    if (open && /[\p{L}\p{N}\\]/u.test(line[open - 1]!)) { open++; continue; }
    const end = stringEnd(line, open);
    const value = decoded(line.slice(open + 1, end));
    // Quoted words in prose or in a query, such as "500|502", are not separate texts unless they hide a line or a string.
    if (whole || /[\n"]/.test(value) || /"\s*:\s*$/.test(line.slice(Math.max(0, open - 16), open))) {
      const clean = excerpt(value, depth + 1);
      if (clean !== value) {
        out += line.slice(from, open + 1) + JSON.stringify(clean).slice(1, -1);
        from = end;
      }
    }
    open = end + 1;
  }
  return out + line.slice(from);
}

function isDocument(text: string) {
  if (!/^\s*[[{]/.test(text)) return false;
  try { JSON.parse(text); return true; } catch { return false; }
}

// Indentation of a formatted document looks like source code, and escaped letters take six times the space.
// Join the lines and decode the letters without touching anything else.
function compact(text: string) {
  if (!isDocument(text)) return text;
  const lines = /[\r\n]/.test(text);
  let out = '';
  for (let at = 0; at < text.length;) {
    const string = text[at] === '"';
    const end = string ? stringEnd(text, at) + 1 : at + 1;
    if (string) out += text.slice(at, end).replace(/\\(?:u([\da-fA-F]{4})|.)/g, (escape, code: string | undefined) => {
      const letter = code ? String.fromCharCode(parseInt(code, 16)) : '';
      return letter > '\x7f' && /[\p{L}\p{N}\p{P}\p{S}]/u.test(letter) ? letter : escape;
    });
    else if (!lines || !/\s/.test(text[at]!)) out += text[at];
    at = end;
  }
  return out;
}

function excerpt(text: string, depth = 0): string {
  if (depth > nesting && text.includes('"')) throw deny();
  const plain = depth && !/^(?: {4}|\t)/.test(text) ? compact(text) : text;
  const whole = isDocument(plain);
  // Several parts or lines can each hold a document of their own.
  // Lines are judged as they came: replacing a string first could remove what marks a line as code.
  const clean = withoutCode(plain, line => withoutInline(cleanStrings(line, depth, whole || isDocument(line))));
  // withoutCode normalizes line endings. That alone is not a change.
  return clean === plain.replaceAll('\r\n', '\n') ? text : clean;
}

// Checks every decoded form of a text. A longer run of backslashes than nesting can produce hides nothing.
function checkLevels(text: string, check: (value: string) => void) {
  let current = text.replace(/\\{64,}/g, run => run.slice(0, 62 + run.length % 2));
  if (current !== text) check(text);
  for (let level = 0; ; level++) {
    check(current);
    const next = unescaped(current);
    if (next === current) return;
    if (level === 8) throw deny();
    current = next;
  }
}

export function readResult(raw: unknown, sensitive: (value: string) => boolean) {
  if (!record(raw) || raw.isError || !Array.isArray(raw.content)) throw deny();
  const parts = raw.content.flatMap(item => record(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : []);
  const check = (text: string) => {
    if (sensitive(text) || credentialLiteral(text) || text.includes('$' + '{secret:')) throw deny();
  };
  const text = parts.join('\n');
  if (!text) throw deny();
  check(text);
  // A fence may open in one part and close in another, so the parts are read together.
  const clean = excerpt(parts.map(part => compact(part.replace(/^\uFEFF/, ''))).join('\n')).replaceAll('\r\n', '\n');
  checkLevels(clean, check);
  return { untrustedText: clean.slice(0, 32000), truncated: clean.length > 32000 };
}
