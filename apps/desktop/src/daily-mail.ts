import { randomUUID } from 'node:crypto';
import type { Storage } from '@flow/db';
import type { createScreenLock } from '@flow/screen';
import {
  computerMailAnswer, dailyMailId, defaultPresets, isDailyMail, isExchangeMail, sameRevision,
  type ComputerMailAnswer, type ComputerMailTask, type ComputerUseStatus, type GraphNode, type PublicationCard, type RunSummary,
} from '@flow/shared';
import { knownMail, proposeMailNotes } from './daily-mail-notes';
import type { ExchangeMail } from './exchange-mail';
import type { ProcessMemories } from './process-memory';
import { dailyMailOwner } from './publication';
import type { WorkflowCatalog } from './workflow-catalog';

export type MailReader = (task: ComputerMailTask, signal: AbortSignal, authorized: () => boolean) => Promise<ComputerMailAnswer>;
export type MailSession = { owner: (generation?: number) => string | undefined; sessionId: () => string | undefined };
interface Options {
  db: Storage;
  catalog: WorkflowCatalog;
  account: MailSession;
  memories: ProcessMemories;
  withScreen: ReturnType<typeof createScreenLock>;
  status: () => Promise<ComputerUseStatus>;
  read: MailReader;
  exchange?: ExchangeMail;
  warn: (run: string, message: string) => void;
  now?: () => number;
}

const day = 86_400_000;
const minute = (time: number) => Math.floor(time / 60_000) * 60_000;
const canRead = (state: ComputerUseStatus) => !state.simulated && state.reason === 'ready';

function unavailable({ reason }: ComputerUseStatus) {
  return 'Почта не открывалась: ' + (reason === 'off' ? 'работа в программах выключена в «Настройки → Права и безопасность».' :
    'Computer Use сейчас недоступен. Причина — в «Расширения → Codex».');
}

// A missed deadline is delivered once, with its original timestamp. Include the
// time spent asleep, and never let a manual invocation request an arbitrary range.
export function mailWindow(run: RunSummary, now: number) {
  const end = minute(now);
  const due = run.event.source === 'schedule' ? minute(Date.parse(run.event.time)) : end;
  if (!Number.isFinite(due) || due > end) throw new Error('Invalid mail deadline');
  return { since: new Date(due - day).toISOString(), until: new Date(end).toISOString() };
}

// The approved publication is the grant to read this one mailbox. A browser
// permission, a draft, a role binding or an agent's prompt cannot grant it.
export function dailyMail({ db, catalog, account, memories, withScreen, status, read, exchange, warn, now = Date.now }: Options) {
  // n8n may restore its schedule before ChatGPT has reported the account.
  // Leave overdue slots untouched until the approving owner can actually use them.
  function ready({ content }: PublicationCard) {
    const okno = content.connections.includes('okno');
    const source = okno ? exchange?.fingerprint() : 'com.apple.mail';
    const owner = source && dailyMailOwner(account.owner(), source);
    const model = content.report?.profiles?.find(profile => profile.id === 'mail-summary')?.model;
    return db.runs.mode === 'live' && !!owner && !!account.sessionId() && (okno || db.access.application()) &&
      content.workflowId === dailyMailId && content.action === 'publish' && content.commGrant === owner &&
      !!model && model === (db.getSettings('codex').presets ?? defaultPresets).analyst.model;
  }
  // Probe metadata only. An unavailable plugin must not consume the day's
  // scheduled event. The actual read repeats this check under the screen lock.
  async function scheduleReady() {
    const owner = account.owner(), session = account.sessionId();
    if (!owner || !session) return false;
    const current = db.publications.latest(dailyMailId);
    if (current?.card.content.connections.includes('okno')) return current.stage === 'applied' && ready(current.card);
    const state = await status();
    return owner === account.owner() && session === account.sessionId() && canRead(state);
  }
  function grant(run: RunSummary) {
    if (run.workflowId !== dailyMailId || !run.version || run.event.project !== 'mail') return;
    const latest = db.publications.latest(dailyMailId);
    if (latest?.stage !== 'applied' || !ready(latest.card)) return;
    const { id, content } = latest.card;
    if (!sameRevision(run.version, content.version) || content.rights !== db.publications.rights(dailyMailId)) return;
    const record = catalog.get(dailyMailId);
    if (record.conflict || !record.published || record.applied?.status !== 'active' || !sameRevision(record.published, run.version) ||
        !isDailyMail(record.published.graph)) return;
    if (run.event.source === 'schedule') {
      const plan = db.schedules.get(dailyMailId);
      if (!plan?.enabled || plan.activation !== id || !sameRevision(plan.version, run.version) ||
          run.event.key !== 'schedule.' + id + '.' + Date.parse(run.event.time)) return;
    } else if (run.event.source !== 'manual') return;
    const model = content.report?.profiles?.find(profile => profile.id === 'mail-summary')?.model;
    const okno = isExchangeMail(record.published.graph);
    return model && okno === content.connections.includes('okno') ? { id, model, okno } : undefined;
  }
  function permitted(run: RunSummary) {
    try { return !!grant(run); } catch { return false; }
  }
  function forRun(run: RunSummary) {
    const activation = grant(run);
    const session = account.sessionId();
    if (!activation || !session) throw new Error('Mail publication required');
    const { id, model, okno } = activation;
    let done = false;
    const barred = () => !okno && db.computer.policy('com.apple.mail') === 'deny';
    function authorized() {
      try {
        const active = grant(run);
        return account.sessionId() === session && active?.id === id && active.model === model && !barred();
      } catch { return false; }
    }
    function check(signal: AbortSignal) {
      signal.throwIfAborted();
      if (!authorized()) throw new Error('Mail access revoked');
    }
    async function collect(signal: AbortSignal): Promise<ComputerMailAnswer> {
      check(signal);
      if (!okno) {
        const state = await status();
        check(signal);
        // S8-08: the person's rule for a program counts here too.
        if (barred()) {
          warn(run.id, 'Почта не открывалась: для неё выбрано правило «Никогда» в «Расширения → Codex».');
          throw new Error('Mail closed');
        }
        if (!canRead(state)) {
          warn(run.id, unavailable(state));
          throw new Error('Mail unavailable');
        }
      }
      // Do not send letters to the model when their summaries cannot be saved. Reading the cards discards stale ones.
      const session = memories.session();
      session.cards();
      if (!session.index.inbox.hasCapacity()) {
        warn(run.id, 'Во «Входящих» слишком много неразобранных предложений памяти. Почта не читалась. Разберите их и запустите сводку снова.');
        throw new Error('Memory inbox full');
      }
      const task = { runId: run.id, threadId: randomUUID(), model, ...mailWindow(run, now()) };
      if (!okno) {
        const answer = computerMailAnswer.parse(await read(task, signal, authorized));
        if (!answer.complete && !answer.items.length) {
          warn(run.id, 'Не удалось распознать прочитанные письма за период. В Apple Mail выберите «Входящие» в разделе Exchange. ' +
            'Для сводки нужны видимые строки с датой, временем и фрагментом письма. Общая папка в «Избранном» не подходит.');
          throw new Error('Mail not read');
        }
        return answer;
      }
      if (!exchange) throw new Error('Exchange unavailable');
      const batch = await exchange.search(task, signal, authorized, knownMail(memories)).catch(() => {
        warn(run.id, 'Не удалось прочитать «Входящие» Exchange. Проверьте подключение okno и доступ к сети.');
        throw new Error('Exchange unavailable');
      });
      check(signal);
      if (!batch.items.length) {
        if (batch.unreadable) {
          warn(run.id, 'Поиск Exchange не вернул безопасных фрагментов для сводки. Часть писем пропущена.');
          throw new Error('Incomplete Exchange result');
        }
        return { threadId: task.threadId, complete: batch.complete, items: [] };
      }
      const answer = computerMailAnswer.parse(await read({ ...task, exchange: batch.items }, signal, authorized));
      // A summary can be missing, but each one belongs to a letter of the batch, in the same order.
      let next = 0;
      for (const { date, sender, subject } of answer.items) {
        while (next < batch.items.length) {
          const row = batch.items[next]!;
          if (date === row.date && sender === row.sender && subject === row.subject) break;
          next++;
        }
        if (next++ >= batch.items.length) throw new Error('Unexpected Exchange result');
      }
      return { ...answer, complete: batch.complete && answer.items.length === batch.items.length };
    }
    async function apply(node: GraphNode, signal: AbortSignal) {
      if (done || node.type !== 'agent' || node.id !== 'mail-summary') throw new Error('Unexpected mail step');
      const answer = await (okno ? collect(signal) : withScreen(signal, () => collect(signal)));
      check(signal);
      // One unusable note must not cost the others. Exchange finds the letters without a note again tomorrow.
      let count = 0, saved = 0;
      let fault: unknown;
      for (const item of answer.items) {
        try { count += proposeMailNotes(memories, run.id, [item], okno); saved++; }
        catch (error) { fault ??= error; }
      }
      if (fault) warn(run.id, 'Не все сводки попали во «Входящие». Проверьте, не накопились ли там неразобранные предложения.');
      if (fault && !saved) throw fault;
      done = true;
      // Only counts reach the run history, logs and n8n. Text is confined to the owner's candidates.
      const summary = (answer.complete && !fault ? '' : 'Обработана часть писем. ') +
        (okno ? 'Новых прочитанных писем — ' : 'Прочитанных писем за период — ') + answer.items.length + '. Новых сводок во «Входящих» — ' + count + '.';
      return { model, threadId: answer.threadId, summary };
    }
    function result() {
      if (!done) throw new Error('Missing mail result');
      return { sent: 0 as const };
    }
    return { apply, result };
  }
  return { ready, scheduleReady, permitted, forRun };
}
