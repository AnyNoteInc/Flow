import { isDeepStrictEqual } from 'node:util';
import { callGateway, noteReceipt, records, type ToolTurn } from '@flow/mcp';
import { watchRef, type McpCall, type ToolLease } from '@flow/shared';

export type RecordedTurn = ToolTurn;

// Bind only declared slots in a verified recording to receipts from the same
// thread. User text and model output are never evaluated as instructions here.
export async function playTools(lease: ToolLease, turn: RecordedTurn, calls: McpCall[], signal: AbortSignal,
  active: () => boolean) {
  let watch: { id: string; revision: number } | undefined;
  /** The lines of the last page the browser read: a recorded `$ref:<name>` names an element there. */
  let page: string[] | undefined;
  for (const call of calls) {
    if (!active()) throw new Error('Expired tool context');
    signal.throwIfAborted();
    const args = { ...call.arguments };
    if (call.name === 'workflow_create' && args.graph && typeof args.graph === 'object' && 'id' in args.graph &&
        args.graph.id === '$new') {
      const id = 'chat-' + lease.threadId.replaceAll('-', '');
      if (turn.target?.id === id) {
        turn.links.push({ kind: 'draft', ...turn.target });
        continue;
      }
      args.graph = { ...args.graph, id };
    }
    if (args.id === '$workflow') {
      if (!turn.target) throw new Error('Missing workflow context');
      args.id = turn.target.id;
      for (const key of ['expected', 'version']) if (args[key] === '$version') args[key] = turn.target.version;
    }
    if (call.name==='watch_get' && args.id==='$watch') {
      if (!watch) throw new Error('No watch selected');
      args.id=watch.id;
    }
    if (call.name==='watch_update' && args.id==='$watch') {
      if (!watch || !args.patch || typeof args.patch!=='object' || !('revision' in args.patch) ||
          args.patch.revision!=='$revision') throw new Error('Missing watch revision');
      args.id=watch.id;
      args.patch={...args.patch,revision:watch.revision};
    }
    if (call.name === 'watch_cancel' && args.id === '$watch' && args.revision === '$revision') {
      if (!watch) throw new Error('Ambiguous observation');
      Object.assign(args, watch);
    }
    if (call.name.startsWith('browser_')) {
      if (args.tabId === '$tab') {
        const listed = await callGateway(lease, { name: 'browser_tabs', arguments: {} }, signal);
        const chosen = Array.isArray(listed.tabs) ? listed.tabs.find(item => item?.active) : undefined;
        if (!chosen || typeof chosen.id !== 'string') throw new Error('No browser tab');
        args.tabId = chosen.id;
      }
      if (typeof args.ref === 'string' && args.ref.startsWith('$ref:')) {
        const label = JSON.stringify(args.ref.slice(5)) + ' [';
        const found = /\[(e[0-9]{1,5})\]/.exec(page?.find(line => line.includes(label)) ?? '');
        if (!found) throw new Error('No such element');
        args.ref = found[1];
      }
    }
    if (call.name.startsWith('ext_')) {
      const catalog = await callGateway(lease, undefined, signal);
      if (!active() || !Array.isArray(catalog.tools) || !catalog.tools.some(row => row?.name === call.name))
        throw new Error('Tool unavailable');
    }
    const result = await callGateway(lease, { name: call.name, arguments: args }, signal);
    signal.throwIfAborted();
    if (!active()) throw new Error('Expired tool context');
    if (call.name === 'browser_read' && Array.isArray(result.lines)) page = result.lines.filter(line => typeof line === 'string');
    if (call.name.startsWith('ext_')) {
      const expected = call.name === 'ext_docs__search' && args.query === records.billing.id ? { items: [records.billing] } :
        call.name === 'ext_docs__add_comment' && args.target === records.billing.id ? { target: records.billing.id, simulated: true } : null;
      if (!expected || !isDeepStrictEqual(expected, result)) throw new Error('Unexpected training response');
      continue;
    }
    if (!result.cardId && call.name === 'watch_list') {
      const items = Array.isArray(result.items) ? result.items : [];
      const matches = items.filter(item => item.creator === 'agent' && item.status === 'waiting');
      if (matches.length === 1 && result.count === items.length)
        watch = watchRef.parse({ id: matches[0].id, revision: matches[0].revision });
    } else if (!result.cardId && call.name === 'watch_get') {
      if (!watch || result.id !== watch.id || result.revision !== watch.revision) throw new Error('Changed watch');
    } else if (noteReceipt(turn, call.name, args, result)) return;
  }
}
