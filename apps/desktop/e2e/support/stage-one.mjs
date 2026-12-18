import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openStorage } from '@flow/db';
import { createSessionLogger } from '@flow/logging';

// Build a disposable pre-upgrade fixture from the actual Stage 1 migration
// prefixes. No installed profiles or account credentials are read or copied.
export async function copyStageOne(home) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'flow-compat-'));
  const profile = join(dir, 'synthetic');
  const migrationsFolder = join(dir, 'migrations');
  try {
    await cp(join(import.meta.dirname, '../../../../packages/db/migrations'), migrationsFolder, { recursive: true });
    for (const [db, last] of [['flow', '0001_sources'], ['runtime', '0004_delivery']]) {
      const file = join(migrationsFolder, db, 'meta', '_journal.json');
      const journal = JSON.parse(await readFile(file, 'utf8'));
      const until = journal.entries.findIndex(entry => entry.tag === last);
      if (until < 0) throw new Error('Stage 1 migrations unavailable');
      journal.entries = journal.entries.slice(0, until + 1);
      await writeFile(file, JSON.stringify(journal));
    }
    await Promise.all(['backups', 'state', ...['sessions', 'archive', 'runs', 'codex', 'processes'].map(key => 'logs/' + key)]
      .map(name => mkdir(join(profile, name), { recursive: true })));
    const legacy = await openStorage(profile, { migrationsFolder, mode: 'replay' });
    legacy.setSettings('codex', { slots: 2 });
    legacy.setSettings('general', { theme: 'dark' });
    legacy.close();
    await writeFile(join(profile, '.gitignore'), 'flow.db*\nbackups/\nlogs/\nstate/\nworkspace/\n');
    await writeFile(join(profile, 'AGENTS.md'), 'Учебный профиль первого этапа.\n');
    const runId = randomUUID();
    const itemId = randomUUID();
    const start = Date.now() - 2 * 86_400_000;
    const runtime = new Database(join(profile, 'state/runtime.db'), { fileMustExist: true });
    try {
      const payload = { source: 'sentry', key: 'archive-pay-241', title: 'PAY-241 · Первый этап', project: 'billing',
        time: new Date(start).toISOString(), issue: { type: 'issue.created', externalId: '241', shortId: 'PAY-241',
          fingerprint: '9'.repeat(64), link: 'https://sentry.invalid/issues/241/' } };
      const item = { id: itemId, runId, version: 1, status: 'pending', createdAt: new Date(start + 1000).toISOString(),
        title: payload.title, content: { kind: 'change', project: 'billing', issue: 'PAY-241', round: 1,
          diff: '+ test', report: 'Учебное исправление', review: 'Проверено', tests: ['Пример'],
          verification: { mode: 'skipped', message: 'Проверка пропущена', screenshots: [] }, draft: 'Черновик первого этапа' } };
      const snapshot = JSON.stringify(item);
      const hash = createHash('sha256').update(snapshot).digest('hex');
      runtime.transaction(() => {
        runtime.prepare("INSERT INTO events (id,source,dedup_key,payload) VALUES (?,'sentry','fixture:v1',?)")
          .run(runId, JSON.stringify(payload));
        runtime.prepare(`INSERT INTO runs (id,workflow_id,event_id,mode,status,started_at,dispatched_at,finished_at)
          VALUES (?,'sentry-fix',?,'replay','completed',?,?,?)`).run(runId, runId, start, start + 1, start + 4000);
        runtime.prepare(`INSERT INTO steps(id,run_id,kind,status,started_at,finished_at)
          VALUES (?,?,'approval','completed',?,?)`).run(randomUUID(), runId, start + 1000, start + 3000);
        runtime.prepare(`INSERT INTO inbox_items(id,run_id,title,status,created_at,content,version)
          VALUES (?,?,?,'rejected',?,?,2)`).run(itemId, runId, item.title, start + 1000, JSON.stringify(item.content));
        runtime.prepare(`INSERT INTO approvals(id,item_id,decision,ts,snapshot,digest,version)
          VALUES (?,?,'reject',?,?,?,1)`).run(randomUUID(), itemId, start + 3000, snapshot, hash);
        runtime.prepare("INSERT INTO audit_log(ts,actor,action,target,fields) VALUES (?,'user','inbox.reject',?,?)")
          .run(start + 3000, itemId, JSON.stringify([runId, '1', hash]));
      })();
    } finally { runtime.close(); }
    const logs = createSessionLogger(profile, { now: () => new Date(start + 4000) });
    logs.log('info', 'run.completed', 'Проверка первого этапа завершена', {
      source: 'engine', run: runId, data: { workflowId: 'sentry-fix', repo: 'billing' },
    });
    await logs.close();
    for (const entry of await readdir(profile)) {
      await cp(join(profile, entry), join(home, entry), { recursive: true, force: false, errorOnExist: true });
    }
    return { runId, itemId, session: logs.session };
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
