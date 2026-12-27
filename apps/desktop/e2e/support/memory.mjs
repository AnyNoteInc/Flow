import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openStorage } from '@flow/db';

const files = { user: () => 'user.md', people: () => 'people.md', workflow: key => 'workflows/' + key + '.md', agent: key => 'agents/' + key + '.md' };

/**
 * Leaves a note for the person's decision, as a step of a process does with `memory_propose`: without a run and a model.
 * The window hears of it when the page is loaded again.
 */
export async function proposeNote(page, home, text, scope = { kind: 'user' }) {
  // The first question binds the notes to the recorded account.
  const generation = await page.evaluate(async () => (await window.flow.chat.state('main')).generation);
  await page.evaluate(generation => window.flow.memory.areas({ generation }), generation);
  const file = await readFile(join(home, 'memory', files[scope.kind](scope.key))).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const library = new Database(join(home, 'flow.db'), { readonly: true });
  const owner = library.prepare('SELECT owner FROM memory_library').pluck().get();
  library.close();
  const db = await openStorage(home, { migrationsFolder: join(import.meta.dirname, '../../../../packages/db/migrations'), mode: 'replay' });
  try {
    const card = db.memory(owner).inbox.propose({ reason: 'Проверка предложения.', fileRevision: file ? createHash('sha256').update(file).digest('hex') : null,
      proposal: { text, scope, by: 'user', category: 'lesson', source: { kind: 'chat', id: 'manual', internal: false, external: 'unknown' } } });
    return card ? 'pending' : 'duplicate';
  } finally { db.close(); }
}
