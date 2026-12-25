import { computerMailReport, dailyMailId, runId as runKey, type ComputerMailAnswer } from '@flow/shared';
import type { ProcessMemories } from './process-memory';

// Each memory document is limited to 1,000 entries and 1 MiB. Group by the Monday
// of the message's local week, independent of the run date and the Mac's time zone.
function week(date: string) {
  const day = new Date(date.slice(0, 10) + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
  return day.toISOString().slice(0, 10);
}

const normalize = (text: string) => text.normalize().toLowerCase().replace(/\s+/gu, ' ');

type Envelope = Pick<ComputerMailAnswer['items'][number], 'date' | 'sender' | 'subject'>;
// Apple Mail's list exposes no stable Message-ID. A new paraphrase of the same
// envelope must not revive a rejected suggestion or an already approved note.
function origin({ date, sender, subject }: Envelope) {
  return { scope: { kind: 'workflow', key: dailyMailId + '-' + week(date) } as const, by: 'mail-reviewer' as const,
    identity: JSON.stringify([date, normalize(sender), normalize(subject)]) };
}

/** Recognizes letters which already have a summary, before they take a place in a batch or reach the model. */
export function knownMail(memories: ProcessMemories) {
  const { inbox } = memories.session().index;
  return (letter: Envelope) => {
    const { identity, ...source } = origin(letter);
    return inbox.known(source, identity);
  };
}

export function proposeMailNotes(memories: ProcessMemories, runId: string, items: ComputerMailAnswer['items'], exchange = false): number {
  const messages = computerMailReport.shape.items.parse(items);
  const source = { kind: 'run', id: runKey.parse(runId), external: 'yes', internal: false } as const;
  if (!messages.length) return 0;
  const session = memories.session();
  let count = 0;
  for (const { date, sender, subject, summary } of messages) {
    const { scope, by, identity } = origin({ date, sender, subject });
    const outcome = session.propose({
      scope, source, by, category: 'fact',
      text: `${date} МСК · ${sender} · ${subject} — ${summary}`,
    }, 'Прочитанное письмо из ' + (exchange ? 'Exchange через okno' : 'Apple Mail') + '. Проверьте сводку перед сохранением в память.', identity);
    if (outcome === 'pending') count++;
  }
  return count;
}
