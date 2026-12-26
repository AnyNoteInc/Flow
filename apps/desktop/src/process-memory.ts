import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { cleanupFindings, memoryLibrary, selectContext } from '@flow/memory';
import {
  memoryEntry, memoryProposal, memoryText, type MemoryQuery, type MemoryRef, type MemoryUpdate, type MemoryPacket, type MemoryCard, type MemoryDecision, type MemoryOutcome,
  type MemoryProposal, type MemoryScope, type SuggestMemory,
} from '@flow/shared';
import type { RunAccess, Storage } from '@flow/db';
import type { Redactor, SessionLogger } from '@flow/logging';
import { trainingFiles } from '@flow/config';
import { checkedRoot } from './project-workspaces';
import { localProject } from './access';
import { processScope, repoAvailability, repositoryTargets } from './repositories';
import type { Handlers } from './gateway';

type Account = { personalNotes?(generation: number): Promise<string[]>; owner(expected?: number): string | undefined; sessionId(): string | undefined };
type Index = ReturnType<Storage['memory']>;

function emptyLibrary(home: string) {
  const root = join(home, 'memory');
  return ['', 'agents', 'workflows', 'repos'].every(name => {
    const folder = join(root, name);
    return lstatSync(folder).isDirectory() && !readdirSync(folder).some(file => /\.md$/i.test(file));
  });
}
export function processMemories(home: string, db: Storage, account: Account, redactor: Redactor, logs: Pick<SessionLogger, 'query'>, changed: () => void,access:()=>RunAccess=()=>[]) {
  let active: ReturnType<typeof create> | undefined;
  const sensitive = (text: string) => redactor.containsSecret(text);
  function project(key: string) {
    // Outside the test profile only a repository whose code may reach Codex lends its notes.
    if (db.runs.mode !== 'replay') {
      const item = db.repos.get(key);
      return !!item && repoAvailability(item, repositoryTargets(db)) === 'available';
    }
    if (key === localProject.id) return db.access.repo(key);
    const item = db.repos.get(key);
    return !!item && !!checkedRoot(home, db, item);
  }
  /**
   * The repository whose notes a run may read and leave (S8-09). Outside the test profile an event names a project of
   * Sentry or Jira, so only the repository linked to the process counts. `null`: there is one, but it is closed.
   */
  function repositoryOf(workflowId: string, named: string): string | null | undefined {
    if (db.runs.mode !== 'replay') {
      const scope = processScope(db, workflowId);
      return scope.code ? scope.repository : scope.reason === 'none' ? undefined : null;
    }
    const key = workflowId === 'sentry-fix' ? localProject.id :
      workflowId === 'engine-check' || (workflowId === 'mail-digest' && named === 'mail') ? undefined : named;
    return key && !project(key) ? null : key;
  }
  function teams() {
    const teams = new Map<string, string>();
    for (const item of db.repos.list()) {
      const available = checkedRoot(home, db, item);
      if (available) teams.set(item.id, available.root);
    }
    return teams;
  }
  function allowed(scope: MemoryScope) {
    return scope.kind !== 'repo' && scope.kind !== 'team' || project(scope.key);
  }
  function safe(input: MemoryProposal) {
    return !input.source.internal && (!input.source.repo || project(input.source.repo)) &&
      allowed(input.scope) && !sensitive(JSON.stringify(input));
  }
  function create(owner: string, index: Index) {
    if (!index.bound() && emptyLibrary(home)) index.claim();
    if (!index.bound()) throw new Error('Память принадлежит другому профилю.');
    const current = () => account.owner() === owner;
    const library = memoryLibrary({ home, index, current, sensitive, project, teams, verifiesRule: index.inbox.verifiesRule,
      teamContent: (key, data) => trainingFiles(key)['.flow/memory.md'] === data });
    // The legacy three-file question example has no .flow directory.
    function snapshot(scope: MemoryScope) {
      if (scope.kind === 'team' && scope.key === localProject.id && allowed(scope)) return { scope, entries: [], revision: null };
      return library.snapshot(scope);
    }
    function targetValid(card: MemoryCard, matches = cleanupFindings(library.list().items, Date.now())) {
      const { target, proposal } = card;
      return !!target && matches.some(({ item, issue, keep }) => item.entry.id === target.id &&
        item.entry.text === target.before && item.revision === card.fileRevision && issue === target.issue &&
        isDeepStrictEqual(item.entry.scope, proposal.scope) && item.entry.source.repo === proposal.source.repo &&
        target.keep?.id === keep?.entry.id && target.keep?.text === keep?.entry.text);
    }
    function sourceStatus({source}:MemoryProposal) {
      try {
        if (source.kind==='message') {
          const store=db.comms(owner), {target}=store.get(source.id);
          if (!source.decision || !store.editProof(source.id,source.decision)) return 'stale';
          return access().some(g=>g.owner===owner && g.channel===target.channel &&
            g.connection===target.connection && g.enabled)?'valid':'unavailable';
        }
        if (source.kind==='step' || source.kind==='log') {
          if (db.runs.visible(source.id,access())) return 'valid';
          const {event}=db.runs.get(source.id);
          const original=event.externalId && db.comms(owner).events.read(event.externalId);
          if (!original) return 'stale';
          const grant=db.comms(owner).access(original.post.target);
          return grant.enabled && grant.revision===original.revision?'unavailable':'stale';
        }
        return 'valid';
      } catch { return 'stale'; }
    }
    function available(input:MemoryProposal) {
      return current() && safe(input) && sourceStatus(input)==='valid';
    }
    function discardStale(card:MemoryCard) {
      if (card.target || sourceStatus(card.proposal)!=='stale') return false;
      if (card.status==='pending') index.inbox.invalidateSource(card);
      else index.inbox.finish(card.id,false);
      return true;
    }
    function apply(card: MemoryCard, reconcileOnly = false): MemoryOutcome {
      if (!available(card.proposal) || card.status !== 'applying') throw new Error('Нет доступа к памяти.');
      const { scope } = card.proposal;
      const { confirmedAt, confirmedBy } = index.inbox.approval(card.id, card.version, card.digest);
      const document = snapshot(scope);
      if (scope.kind === 'team') {
        const valid = document.revision === card.fileRevision;
        index.inbox.finish(card.id, valid);
        return valid ? 'draft' : 'conflict';
      }
      const id = card.target?.id ?? 'm-' + card.id;
      const previous = document.entries.find(item => item.id === id);
      const entry = card.target?.operation === 'forget' ? null : memoryEntry.parse({
        ...card.proposal, id, confirmedBy, confirmedAt,
        pinned: card.target ? previous?.pinned ?? false : false, expiresAt: card.target ? previous?.expiresAt ?? null : null,
      });
      // A power loss can leave the file committed but the index and receipt
      // unfinished. Reconcile only the exact approved contents.
      let written: string | undefined;
      if (document.revision === card.fileRevision) {
        if (reconcileOnly || card.target && !targetValid(card)) {
          index.inbox.finish(card.id, false);
          return 'conflict';
        }
        if (!card.target && previous) throw new Error('Different entry');
        written = library.change(scope, card.fileRevision, id, entry);
      } else if (entry ? !previous || !isDeepStrictEqual(JSON.parse(JSON.stringify(previous)), JSON.parse(JSON.stringify(entry))) : !!previous) {
        index.inbox.finish(card.id, false);
        return 'conflict';
      } else library.refresh();
      index.inbox.finish(card.id, true, written);
      return 'accepted';
    }
    function decide(command: MemoryDecision): MemoryOutcome {
      const card = index.inbox.get(command.id);
      if (!available(card.proposal) || sensitive(command.text ?? '')) throw new Error('Нет доступа к памяти.');
      if (card.status === 'applying') {
        if (card.digest !== command.digest || card.version !== command.version || command.decision !== 'approve')
          throw new Error('Different receipt');
        return apply(card);
      }
      const file = command.decision === 'reject' ? null : snapshot(card.proposal.scope);
      if (card.target && file && !targetValid(card)) return index.inbox.invalidateTarget(command);

      const result = index.inbox.decide(command, file?.revision ?? null);
      if (result === 'duplicate' || result === 'conflict') return result;
      if (result === 'reject') return 'rejected';
      if (result === 'edit') return 'pending';
      return apply(index.inbox.get(card.id));
    }
    function submit(input: MemoryProposal, reason: string, diagnosticRevision?: number, sourceIdentity?: string): MemoryOutcome {
      const parsed = memoryProposal.parse(input);
      if (!available(parsed) || sensitive(reason)) throw new Error('Недопустимая заметка.');
      const file = snapshot(parsed.scope);
      if (file.entries.some(entry => entry.text === parsed.text)) return 'duplicate';
      if (!index.inbox.hasCapacity()) index.inbox.list().forEach(discardStale);
      const data = { proposal: parsed, reason: memoryText.parse(reason), fileRevision: file.revision };
      const card = diagnosticRevision === undefined ? index.inbox.propose(data, sourceIdentity) : index.inbox.diagnostic(data, diagnosticRevision);
      if (!card) return 'duplicate';
      try { return card.status === 'applying' ? apply(card) : 'pending'; }
      finally { changed(); }
    }
    function propose(input: MemoryProposal, reason: string, sourceIdentity?: string) {
      return submit(input, reason, undefined, sourceIdentity);
    }
    // Capture the current user and policy when the user starts the local
    // n8n diagnostic. Never derive a fact from a title, log or agent output.
    function observeDiagnostic(id: string) {
      const initial = db.runs.get(id);
      if (initial.workflowId !== 'engine-check' || !['queued', 'running'].includes(initial.status)) throw new Error('Not a new check');
      const auth = account.sessionId();
      const { revision } = index.preferences();
      return () => {
        if (!auth || auth !== account.sessionId() || !current()) return;
        const run = db.runs.detail(id);
        const [step] = run.steps;
        if (run.status !== 'completed' || run.workflowId !== 'engine-check' || run.retryOf || run.event.source !== 'manual' ||
            run.event.project !== 'demo' || run.event.issue || run.event.externalId || run.event.change ||
            run.steps.length !== 1 || step?.kind !== 'dispatch' || step.status !== 'completed' || step.threadId ||
            !db.runs.binding(id).executionId) return;
        return submit({ scope: { kind: 'workflow', key: 'engine-check' }, category: 'fact', by: 'engine',
          source: { kind: 'step', id, step: step.id, internal: false, external: 'no' },
          text: 'Локальная проверка n8n проходит через тестовый вебхук без внешних сервисов.' },
        'Встроенная проверка завершилась успешно. Участвовал только локальный движок.', revision);
      };
    }
    async function suggest({ origin, text, generation }: SuggestMemory): Promise<MemoryOutcome> {
      if (origin.kind === 'codex') {
        const notes = await account.personalNotes?.(generation);
        if (!notes?.includes(text) || account.owner(generation) !== owner) throw new Error('Список записей изменился.');
        return propose({ text, by: 'user', category: 'preference', scope: { kind: 'user' },
          source: { kind: 'chat', id: 'personal', internal: false, external: 'unknown' } }, 'Вы выбрали строку из памяти Codex.');
      }
      if (origin.kind === 'manual') return propose({ text, by: 'user', category: 'lesson', scope: origin.scope,
        source: { kind: 'chat', id: 'manual', internal: false, external: 'unknown' } }, 'Вы предложили сохранить эту заметку.');
      if (origin.kind==='message') {
        const store=db.comms(owner),item=store.get(origin.id);
        if (item.digest!==origin.digest || item.version!==origin.version || sensitive(JSON.stringify(item)))
          throw new Error('Беседа изменилась.');
        return propose({text,by:'user',category:'preference',scope:{kind:'people'},
          source:{kind:'message',id:item.id,decision:origin.decision,external:'yes',internal:false}},
          'Рабочее правило из вашей правки ответа. Исходная переписка в заметку не включена.');
      }
      if (!db.runs.visible(origin.run,access())) throw new Error('Unknown source');
      const run = db.runs.detail(origin.run);
      const normalize = (value?: string | null) => value?.trim().replace(/\s+/g, ' ');
      if (run.event.source === 'chat') {
        const original = db.chats.input(run.id, owner);
        if (origin.kind === 'chat' && normalize(original) !== text) throw new Error('Wrong message');
      } else if (origin.kind === 'chat') throw new Error('Missing conversation');
      if (origin.kind === 'step') {
        const step = run.steps.find(item => item.id === origin.step && item.status === 'completed');
        if (!step || normalize(step.summary) !== text) throw new Error('Unknown step');
      } else if (origin.kind === 'log') {
        const [line] = await logs.query({ source: origin.session, run: run.id, seq: origin.seq });
        if (!line || line.session !== origin.session || line.seq !== origin.seq || line.run !== run.id ||
          normalize(line.msg) !== text || account.owner(generation) !== owner || !db.runs.visible(origin.run,access())) throw new Error('Unknown log line');
      }
      const repo = repositoryOf(run.workflowId, run.event.project);
      if (repo === null) return 'closed';
      return propose({ text, by: 'user', category: 'lesson', scope: { kind: 'workflow', key: run.workflowId },
        source: { kind: origin.kind, id: origin.run, external: 'yes', internal: false, repo,
          ...(origin.kind === 'step' ? { step: origin.step } : origin.kind === 'log' ? { seq: origin.seq, session: origin.session } : {}) } },
      origin.kind === 'chat' ? 'Ваше сообщение процессу.' : origin.kind === 'step' ? 'Вы выбрали результат шага процесса.' : 'Вы выбрали строку журнала прогона.');
    }
    function cards() {
      if (!current()) return [];
      const pending = index.inbox.list();
      const matches = pending.some(card => card.target) ? cleanupFindings(library.list().items, Date.now()) : [];
      return pending.filter(card => {
        if (discardStale(card)) return false;
        const visible = available(card.proposal) && !sensitive(card.reason) && !sensitive(card.target?.before ?? '') &&
          !sensitive(card.target?.keep?.text ?? '');
        if (!card.target || (visible && targetValid(card, matches))) return visible;
        if (card.status === 'pending') index.inbox.invalidateTarget(card);
        else if (visible) {
          try { apply(card, true); }
          catch { index.inbox.finish(card.id, false); }
        } else index.inbox.finish(card.id, false);
        return false;
      });
    }
    function page({ kind, id, offset = 0 }: MemoryQuery, query?: string) {
      const { items, errors } = library.list(query);
      const rows = items.filter(row => (!kind || row.entry.scope.kind === kind) && (!id || row.entry.id === id))
        .sort((a, b) => Number(b.entry.pinned) - Number(a.entry.pinned));
      return { items: rows.slice(offset, offset + 500), total: rows.length, errors: errors.slice(0, 200), pending: cards().length };
    }
    const recover = () => index.recoverChanges(scope => library.snapshot(scope).revision);
    function change(input: MemoryRef | MemoryUpdate) {
      library.refresh();
      const { entry, revision } = index.get(input.id);
      if (!current() || input.revision !== revision || !safe(entry) || entry.scope.kind === 'team')
        throw new Error('Запись недоступна.');
      const update = 'text' in input;
      const next = update ? memoryEntry.parse({ ...entry, text: input.text, pinned: input.pinned, expiresAt: input.expiresAt,
        ...(entry.text !== input.text && { confirmedBy: 'user', confirmedAt: new Date().toISOString() }) }) : null;
      try {
        library.change(entry.scope, revision, entry.id, next, expected =>
          index.beginChange(update ? 'update' : 'forget', entry.id, entry.scope, revision, expected));
        recover();
        cards(); // purge obsolete previews, including the text of a forgotten copy
      } finally { changed(); }
      return null;
    }
    return { owner, current, index, library, observeDiagnostic, propose, suggest, decide, cards, page, change, recover };
  }
  function session(generation?: number) {
    const owner = account.owner(generation);
    if (!owner) throw new Error('Нужен подтверждённый профиль.');
    if (!active || owner !== active.owner) active = create(owner, db.memory(owner));
    active.recover();
    return active;
  }
  // The caller chooses the task, never the memory owner or allowed scopes.
  // Draft tests have no run and receive no real process memory.
  async function execute<T extends { threadId: string }>(runId: string, role: string, work: (context?: MemoryPacket) => Promise<T>) {
    const owner = account.owner();
    const sessionId = account.sessionId();
    const rights = db.access.epoch();
    const run = db.runs.get(runId);
    const registered = db.repos.get(run.event.project);
    if (db.runs.mode === 'replay' && registered && !checkedRoot(home, db, registered)) throw new Error('Project unavailable');
    if (!sessionId || !owner || !db.memory(owner).bound()) return work();
    const flow = session();
    if (run.event.source === 'chat') db.chats.input(runId, owner);
    // The notes of a closed repository stay out; those of the process, the role and the person still apply.
    const repo = repositoryOf(run.workflowId, run.event.project) ?? undefined;
    const context = selectContext(flow.library.list().items, {
      role, repo, workflow: run.workflowId, title: run.event.title, now: Date.now(), budget: flow.index.settings().budget,
    });
    if (!context.length) return work();
    const record = flow.index.capture(context.map(({ id, revision }) => ({ id, revision })));
    const result = await work(context);
    if (!flow.current() || (repo && repositoryOf(run.workflowId, run.event.project) !== repo) || account.sessionId() !== sessionId || db.access.epoch() !== rights)
      throw new Error('Memory access expired');
    record(runId, result.threadId);
    changed();
    return result;
  }
  let onSettingsChange: (() => void) | undefined;
  const handlers: Handlers = {
    'memory.settings': input => session(input.generation).index.preferences(),
    'memory.configure': ({ generation, value, revision }) => {
      const { index } = session(generation);
      index.configure(value, revision);
      onSettingsChange?.();
      changed();
      return index.preferences();
    },
    'memory.codex.notes': ({ generation }) => account.personalNotes?.(generation) ?? [],
    'memory.list': input => session(input.generation).page(input),
    'memory.search': input => session(input.generation).page(input, input.text),
    'memory.update': input => session(input.generation).change(input.input),
    'memory.forget': input => session(input.generation).change(input.input),
    'memory.used': ({ generation, run }) => {
      const flow = session(generation);
      flow.library.refresh();
      return flow.index.usedEntries(run).filter(item => safe(item.entry));
    },
    'memory.suggest': input => session(input.generation).suggest(input),
    'inbox.memoryDrafts': ({ generation }) => session(generation).index.inbox.drafts().filter(safe),
    'inbox.memory': ({ generation }) => session(generation).cards(),
    'inbox.decideMemory': ({ input, generation }) => {
      try { return session(generation).decide(input); }
      finally { changed(); }
    },
  };
  return { handlers, session, safe, execute, repositoryOf, onSettings(fn?: () => void) { onSettingsChange = fn; }, authorized: (id: string) => !!id && account.sessionId() === id };
}
export type ProcessMemories = ReturnType<typeof processMemories>;
