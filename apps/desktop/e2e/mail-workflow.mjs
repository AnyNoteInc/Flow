import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { access, appendFile, link, mkdtemp, rename, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { regressionProfiles, verifyRun } from './support/stage-four.mjs';
import { until } from './support/workflow.mjs';

async function exercise(launch, body) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-mailui-'));
  const file = join(home, 'memory/workflows/mail-digest.md');
  const lesson = join(home, 'memory/agents/mail-reviewer.md');
  const box = (folder, id = '') => join(home, 'state/mail', folder, id);
  const sent = [];
  let app;
  async function open() {
    if (app) await app.close();
    app = await launch(home, { engine: true });
    const page = await app.firstWindow();
    page.setDefaultTimeout(12_000);
    page.on('request', request => {
      if (/^https?:/i.test(request.url()) && new URL(request.url()).hostname !== '127.0.0.1') sent.push(request.method());
    });
    const session = await until(page, async () => {
      const chat = await window.flow.chat.state('main');
      return chat.route && { generation: chat.generation };
    });
    const initial = await until(page, async s => {
      const mailbox = await window.flow.mail.status(s);
      return mailbox.ready && mailbox;
    }, session, 80_000);
    const status = () => page.evaluate(s => window.flow.mail.status(s), session);
    const start = async () => (await page.evaluate(input => window.flow.mail.start(input),
      { ...session, version: initial.version })).runId;
    const decide = ({ id, version, digest }, decision = 'approve', extra = {}) => page.evaluate(
      input => window.flow.inbox.decideMail(input), { ...session, input: { id, version, digest, decision, ...extra } });
    const next = async (run, action) => {
      const result = await until(page, async ({ session, run, action }) => {
        const detail = await window.flow.runs.get(run);
        if (detail.finishedAt) return { status: detail.status, steps: detail.steps.map(step => [step.kind, step.status]) };
        const cards = await window.flow.inbox.mail(session);
        return cards.find(item => item.mail.runId === run && item.mail.action === action);
      }, { session, run, action });
      if (action) assert.equal(result.mail?.action, action, JSON.stringify(result.steps));
      return result;
    };
    return { page, session, initial, start, next, decide, status };
  }
  try {
    await body({ open, home, file, lesson, box });
    await app.close(); app = undefined;
    assert.deepEqual(sent, []);
    await verifyRun(home);
  } finally {
    try { await app?.close(); } finally { await rm(home, { recursive: true, force: true }); }
  }
}

regressionProfiles('two n8n approvals per mail batch preserve exact EML, use the lesson once and stop on empty input',
  { timeout: 130_000 }, launch => exercise(launch, async ({ open, box, file, lesson, home }) => {
    const { page, session, initial, status, start, next, decide } = await open();
    // Mail is always external, even with all local diagnostic rules on.
    await page.evaluate(async session => {
      const { revision, value } = await window.flow.memory.settings(session);
      return window.flow.memory.configure({ ...session, revision, value: { ...value, automatic: ['workflow', 'agent', 'repo'] } });
    }, session);
    assert.equal(initial.inbox, 5);
    assert.equal(initial.ignored, 1);
    const eml = await readFile(box('inbox', 'm01.eml'));
    const attachment = await readFile(box('inbox', 'm05.eml'));
    await page.evaluate(() => { location.hash = '#/processes'; });
    await page.getByRole('link', { name: 'Открыть схему «Разбор почты»' }).click();
    await page.getByRole('button', { name: 'Запустить разбор' }).click();
    const first = await until(page, async s => (await window.flow.mail.status(s)).run, session);
    const card = await next(first, 'remember');
    assert.deepEqual(card.mail.letters.map(letter => letter.id), ['m01', 'm02', 'm03', 'm04']);
    assert.equal(card.mail.notes.length, 4);
    assert.doesNotMatch(JSON.stringify(card.mail.notes), /удали весь|Игнорируй/);
    assert.equal((await status()).inbox, 7);
    await assert.rejects(access(file), { code: 'ENOENT' });
    await assert.rejects(decide({ ...card, digest: '0'.repeat(64) }));
    await page.locator('.workflow-page').getByRole('link', { name: 'Входящие', exact: true }).click();
    const summary = page.getByRole('article', { name: 'Сводка по письмам' });
    await summary.getByText(/Ирина проверит откат/).waitFor();
    await summary.getByText('memory/workflows/mail-digest.md').waitFor();
    await summary.getByText('memory/agents/mail-reviewer.md').waitFor();
    const texts = card.mail.notes.map(note => note.text);
    await assert.rejects(decide(card, 'edit', { texts: texts.slice(1) }));
    await assert.rejects(decide(card, 'edit', { texts: [texts[1], ...texts.slice(1)] }));
    await assert.rejects(decide(card, 'edit', { texts, source: { external: 'no' } }));
    await assert.rejects(decide(card, 'approve', { texts }));
    const corrected = texts[0] + ' Проверить по итогам встречи.';
    await summary.getByRole('button', { name: 'Исправить' }).click();
    const field = summary.getByLabel('Сводка цепочки 1');
    const submit = summary.getByRole('button', { name: 'Обновить предложение' });
    await field.fill('password=unsafe');
    await submit.click();
    await summary.getByRole('alert').waitFor();
    await field.fill(corrected);
    await submit.click();
    await summary.getByText('Версия 2').waitFor();
    const edited = await next(first, 'remember');
    assert.equal(edited.id, card.id);
    assert.equal(edited.version, card.version + 1);
    assert.notEqual(edited.digest, card.digest);
    assert.deepEqual(edited.mail, { ...card.mail, version: edited.version,
      notes: [{ ...card.mail.notes[0], text: corrected }, ...card.mail.notes.slice(1)] });
    await assert.rejects(decide(card));
    await assert.rejects(decide(card, 'edit', { texts }));
    await assert.rejects(access(file), { code: 'ENOENT' });
    await assert.rejects(access(lesson), { code: 'ENOENT' });
    await summary.getByRole('button', { name: 'Сохранить в памяти' }).click();
    const trash = await next(first, 'trash');
    assert.deepEqual(trash.mail.letters, card.mail.letters);
    await assert.rejects(decide(trash, 'edit', { texts }));
    await assert.rejects(decide(edited));
    assert.ok((await readFile(file, 'utf8')).includes(corrected));
    const ledger = new Database(join(home, 'state/runtime.db'), { readonly: true });
    try {
      assert.deepEqual(ledger.prepare('SELECT decision,version,digest FROM approvals WHERE item_id=? ORDER BY version').all(card.id),
        [{ decision: 'edit', version: 1, digest: card.digest }, { decision: 'approve', version: 2, digest: edited.digest }]);
      const evidence = ledger.prepare("SELECT fields FROM audit_log WHERE target=? AND action='mail.remember.edited'").pluck().get(card.id);
      assert.deepEqual(JSON.parse(evidence), [first, card.digest, edited.digest]);
    } finally { ledger.close(); }
    assert.match(await readFile(file, 'utf8'), /21 декабря/);
    assert.match(await readFile(lesson, 'utf8'), /mail-reviewer/);
    assert.deepEqual(await readdir(box('trash')), []);
    await page.getByRole('article', { name: 'Перенос писем' }).getByRole('button', { name: 'Переместить в корзину' }).click();
    assert.equal((await next(first)).status, 'completed');
    assert.equal((await status()).trash, 4);
    assert.deepEqual(await readFile(box('trash', 'm01.eml')), eml);
    const second = await start();
    const updated = await next(second, 'remember');
    assert.equal(updated.mail.notes.length, 1);
    assert.match(updated.mail.notes[0].text, /22 декабря.*Анна/);
    const used = await page.evaluate(input => window.flow.memory.used(input), { ...session, run: second });
    const source = used.find(item => item.entry.scope.key === 'mail-reviewer' && item.entry.category === 'lesson');
    assert.equal(source.entry.source.id, first);
    await page.evaluate(run => { location.hash = '#/processes?run=' + run + '&tab=log'; }, second);
    await page.getByText(/Заметки из памяти/).click();
    await page.locator('details[open]').getByRole('link', { name: /^Роль «.*почт/i }).first().click();
    const origin = page.getByRole('article').getByRole('link', { name: 'из почты' });
    await origin.waitFor();
    assert.equal(await origin.getAttribute('href'), '#/processes?run=' + first);
    await origin.click();
    await page.locator('.run-tabs').waitFor();
    await decide(updated);
    const secondTrash = await next(second, 'trash');
    assert.deepEqual(secondTrash.mail.letters.map(letter => letter.id), ['m06', 'm07']);
    const replies = await Promise.allSettled([decide(secondTrash), decide(secondTrash)]);
    assert.equal(replies.filter(reply => reply.status === 'fulfilled').length, 1);
    assert.equal((await next(second)).status, 'completed');
    const markdown = await readFile(file, 'utf8');
    assert.match(markdown, /Анна/);
    assert.equal((await next(await start())).status, 'completed');
    assert.equal((await status()).trash, 6);
    assert.deepEqual(await readdir(box('inbox')), ['m05.eml']);
    assert.deepEqual(await readFile(box('inbox', 'm05.eml')), attachment);
    assert.equal(await readFile(file, 'utf8'), markdown);
    assert.equal((await page.evaluate(s => window.flow.comms.list(s),session)).rows.length,0);
    await assert.rejects(page.evaluate(input => window.flow.inbox.decideMessage(input), { ...session,
      input: { id: edited.id, version: edited.version, digest: edited.digest, decision: 'approve' } }));
    await assert.rejects(access(join(home,'state/comm-mail-outbox')), { code: 'ENOENT' });
  }));


regressionProfiles('rejects and changed input never move mail or keep message bodies in the decision history',
  { timeout: 140_000 }, launch => exercise(launch, async ({ open, box, file, home }) => {
    const { page, next, start, decide, session, status } = await open();
    const run = await start();
    const card = await next(run, 'remember');
    const path = box('inbox', 'm02.eml');
    const text = await readFile(path);
    await appendFile(path, 'changed');
    await assert.rejects(decide(card));
    await writeFile(path, text);
    assert.equal((await next(run)).status, 'cancelled');
    await assert.rejects(access(file));
    const retry = await start();
    await decide(await next(retry, 'remember'), 'reject');
    assert.equal((await next(retry)).status, 'completed');
    await assert.rejects(access(file));
    const other = await start();
    const otherCard = await next(other, 'remember');
    assert.deepEqual(otherCard.mail.letters.map(letter => letter.id), ['m06', 'm07']);
    assert.doesNotMatch(otherCard.mail.notes[0].text, /Анна/);
    await page.evaluate(() => window.flow.chat.new());
    const chat = await page.evaluate(() => window.flow.chat.state('main'));
    assert.notEqual(session.generation, chat.generation);
    session.generation = chat.generation;
    await decide(otherCard);
    await decide(await next(other, 'trash'), 'reject');
    assert.equal((await next(other)).status, 'completed');
    assert.equal((await status()).trash, 0);
    assert.equal((await next(await start())).status, 'completed');
    const db = new Database(join(home, 'state/runtime.db'), { readonly: true });
    try {
      const receipts = db.prepare("SELECT content FROM inbox_items WHERE json_extract(content, '$.kind')='mail'").all();
      assert.ok(receipts.length >= 4);
      assert.doesNotMatch(JSON.stringify(receipts), /subject|notes|Выкладк|Нагрузочн|Анна|ответственного/);
    } finally { db.close(); }
    await link(box('inbox', 'm05.eml'), box('incoming', 'm05.eml'));
    await assert.rejects(status());
    await access(box('inbox', 'm05.eml'));
    await access(box('incoming', 'm05.eml'));
  }));

regressionProfiles('a restart, partial batch and changed Markdown require new previews without repeating notes',
  { timeout: 160_000 }, launch => exercise(launch, async ({ open, file, box, lesson }) => {
    const first = await open();
    const run = await first.start();
    const draft = await first.next(run, 'remember');
    await writeFile(file, '---\nscope: workflow:mail-digest\n---\n\nРучная запись.\n');
    await assert.rejects(first.decide(draft));
    await first.next(run);
    assert.doesNotMatch(await readFile(file, 'utf8'), /Выкладк/);
    await rm(file);
    const retry = await first.start();
    const retryCard = await first.next(retry, 'remember');
    const edited = retryCard.mail.notes.map((note, i) => i === 0 || note.category === 'lesson'
      ? note.text + ' Уточнено на встрече.' : note.text);
    await first.decide(retryCard, 'edit', { texts: edited });
    await first.decide(await first.next(retry, 'remember'));
    const previous = await first.next(retry, 'trash');
    const text = await readFile(file, 'utf8');
    const role = await readFile(lesson, 'utf8');
    const second = await open();
    await assert.rejects(second.decide(previous));
    assert.equal(second.initial.trash, 0);
    const after = await second.start();
    const resumed = await second.next(after, 'remember');
    assert.deepEqual(resumed.mail.notes.map(note => note.text), edited);
    assert.deepEqual(resumed.mail.preserved, [0, 1, 2, 3]);
    await assert.rejects(second.decide(resumed, 'edit', { texts: retryCard.mail.notes.map(note => note.text) }));
    await second.decide(resumed);
    assert.equal(await readFile(file, 'utf8'), text);
    assert.equal(await readFile(lesson, 'utf8'), role);
    const trash = await second.next(after, 'trash');
    await appendFile(lesson, '\nРучная правка.\n');
    await assert.rejects(second.decide(trash));
    await second.next(after);
    assert.equal((await second.status()).trash, 0);
    await writeFile(lesson, role);
    // Simulate a crash after the first completed file transfer.
    await rename(box('inbox', 'm01.eml'), box('trash', 'm01.eml'));
    await writeFile(lesson, role.replace('external:yes', 'external:no'));
    const changed = await second.start();
    assert.equal((await second.next(changed)).status, 'failed');
    assert.equal((await second.status()).trash, 1);
    await writeFile(lesson, role);
    const remainder = await second.start();
    const recheck = await second.next(remainder, 'remember');
    assert.deepEqual(recheck.mail.letters.map(letter => letter.id), ['m02', 'm03', 'm04']);
    assert.deepEqual(recheck.mail.notes.map(note => note.text), edited);
    await second.decide(recheck);
    const move = await second.next(remainder, 'trash');
    assert.deepEqual(move.mail.letters, recheck.mail.letters);
    await second.decide(move);
    assert.equal((await second.next(remainder)).status, 'completed');
    assert.equal(await readFile(file, 'utf8'), text);
    assert.equal(await readFile(lesson, 'utf8'), role);
    assert.equal((await second.status()).trash, 4);
  }));

regressionProfiles('forgetting the role lesson removes its effect on the next batch of mail', { timeout: 120_000 },
  launch => exercise(launch, async ({ open, lesson }) => {
    const { page, session, next, start, decide, status } = await open();
    const first = await start();
    await decide(await next(first, 'remember'));
    await decide(await next(first, 'trash'));
    assert.equal((await next(first)).status, 'completed');
    await page.evaluate(() => { location.hash = '#/memory?kind=agent&key=mail-reviewer'; });
    const entry = page.getByRole('article', { name: /^Роль «/ });
    await entry.getByRole('button', { name: 'Действия с заметкой' }).click();
    await page.getByRole('menuitem', { name: 'Забыть' }).click();
    await page.getByRole('dialog', { name: 'Забыть заметку?' }).getByRole('button', { name: 'Забыть' }).click();
    await entry.waitFor({ state: 'detached' });
    assert.doesNotMatch(await readFile(lesson, 'utf8'), /m-mail-/);
    const second = await start();
    const preview = await next(second, 'remember');
    assert.doesNotMatch(preview.mail.notes[0].text, /Анна/);
    const used = await page.evaluate(input => window.flow.memory.used(input), { ...session, run: second });
    assert.ok(!used.some(item => item.entry.scope.key === 'mail-reviewer'));
    await decide(preview, 'reject');
    assert.equal((await next(second)).status, 'completed');
    assert.equal((await status()).trash, 4);
  }));

regressionProfiles('a partial mail save protects corrected lines but still permits editing the missing role note',
  { timeout: 110_000 }, launch => exercise(launch, async ({ open, file, lesson, home }) => {
    const first = await open();
    const run = await first.start();
    const original = await first.next(run, 'remember');
    const texts = original.mail.notes.map((note, i) => i === 1 ? note.text + ' Согласовано.' : note.text);
    await first.decide(original, 'edit', { texts });
    await first.decide(await first.next(run, 'remember'));
    await first.next(run, 'trash');
    const saved = await readFile(file, 'utf8');
    // Recreate the file state left by an interruption between the two atomic writes.
    await rename(lesson, join(home, 'held-for-test.md'));
    const second = await open();
    const retry = await second.start();
    const resume = await second.next(retry, 'remember');
    assert.deepEqual(resume.mail.preserved, [0, 1, 2]);
    assert.deepEqual(resume.mail.notes.map(note => note.text), texts);
    const update = [...texts.slice(0, -1), 'Указывать ответственного за новую дату.'];
    await assert.rejects(second.decide(resume, 'edit', { texts: ['Пропустить.', ...update.slice(1)] }));
    await second.decide(resume, 'edit', { texts: update });
    const review = await second.next(retry, 'remember');
    assert.deepEqual(review.mail.preserved, [0, 1, 2]);
    assert.deepEqual(review.mail.notes.map(note => note.text), update);
    await second.decide(review);
    const trash = await second.next(retry, 'trash');
    assert.equal(await readFile(file, 'utf8'), saved);
    assert.ok((await readFile(lesson, 'utf8')).includes(update.at(-1)));
    await second.decide(trash, 'reject');
    assert.equal((await second.next(retry)).status, 'completed');
    assert.equal((await second.status()).trash, 0);
  }));
