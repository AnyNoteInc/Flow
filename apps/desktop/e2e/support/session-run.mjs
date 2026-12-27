import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { until } from './workflow.mjs';
import { becomes } from './becomes.mjs';

/** The Inbox card of the PAY-241 fix the test Sentry starts: its run keeps the working copy until the decision. */
export const fixCard = page => until(page, async () => {
  if ((await window.flow.runs.list()).some(run => run.status === 'failed')) throw new Error('PAY-241 failed');
  return (await window.flow.inbox.list({ status: 'pending' }))[0];
}, null, 90_000);

/**
 * A test seam: a session of this person that started the run is written into runtime.db by the test, since no
 * recorded chat starts the fix. Then the Overview opens it. Returns the list of sessions.
 */
export async function runSession(page, home, runId, title = 'Исправление PAY-241') {
  await page.getByRole('link', { name: 'Чат', exact: true }).click();
  await page.getByRole('button', { name: 'Проверка связи', exact: true }).click();
  await page.getByRole('button', { name: 'Отправить сообщение' }).click();
  await becomes(page, async () => (await window.flow.chat.state('main')).messages.length === 2);
  const db = new Database(join(home, 'state', 'runtime.db'), { fileMustExist: true });
  try {
    const { owner } = db.prepare("SELECT owner FROM threads WHERE source='chat' LIMIT 1").get();
    const id = randomUUID(), now = Date.now();
    db.prepare(`INSERT INTO threads(id,owner,mode,source,route,created_at,updated_at,title) VALUES(?,?,'replay','chat','{"kind":"personal"}',?,?,?)`)
      .run(id, owner, now, now, title);
    const link = { kind: 'run', id: 'night-errors', version: { revision: 1, digest: 'd'.repeat(64) }, runId };
    for (const message of [{ role: 'user', text: 'Исправь двойное списание' }, { role: 'assistant', text: 'Запустил исправление.', links: [link] }])
      db.prepare('INSERT INTO messages(id,thread_id,role,content,ts) VALUES(?,?,?,?,?)').run(randomUUID(), id, message.role, JSON.stringify(message), now);
  } finally { db.close(); }
  const sessions = page.getByRole('region', { name: 'Сессии' });
  await sessions.getByRole('button', { name: 'Новая сессия' }).click();
  await sessions.getByRole('button', { name: new RegExp('^' + title) }).click();
  await becomes(page, async () => (await window.flow.chat.state('main')).messages.length === 2);
  return sessions;
}
