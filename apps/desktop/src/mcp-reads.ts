import type { ServerSource } from '@flow/config';
import { credentialLiteral, remoteToolName, sensitiveKey, withoutCode } from '@flow/shared';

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

function excerpt(text: string) {
  // Many MCP peers wrap a JSON document in a text result. Remove source
  // excerpts inside the decoded strings before putting them back on the wire.
  if (/^\s*[[{]/.test(text)) {
    try {
      return JSON.stringify(JSON.parse(text), (_, value) => typeof value === 'string' ? withoutCode(value) : value);
    } catch { /* ordinary text */ }
  }
  return text;
}

export function readResult(raw: unknown, sensitive: (value: string) => boolean) {
  if (!record(raw) || raw.isError || !Array.isArray(raw.content)) throw deny();
  const parts = raw.content.flatMap(item => record(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : []);
  const text = parts.join('\n');
  if (!text || sensitive(text) || credentialLiteral(text) || text.includes('$' + '{secret:')) throw deny();
  const clean = withoutCode(parts.map(excerpt).join('\n'));
  if (sensitive(clean) || credentialLiteral(clean)) throw deny();
  return { untrustedText: clean.slice(0, 32000), truncated: clean.length > 32000 };
}
