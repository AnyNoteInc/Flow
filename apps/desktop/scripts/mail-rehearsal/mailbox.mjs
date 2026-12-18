import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { createRedactor } from '@flow/logging';
import { runId as validRun } from '@flow/shared';
import { lesson, letters, transcript, wire } from './fixture.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const redactor = createRedactor();
const summaryFile = 'memory/workflows/mail-digest.md';
const lessonFile = 'memory/agents/mail-reviewer.md';
const summaryHeader = '---\nscope: workflow\nworkflow: mail-digest\n---\n\n# Сводка тестовой почты\n\n18 декабря 2026 года · время московское · учебные данные\n';
const lessonHeader = '---\nscope: agent\nagent: mail-reviewer\n---\n\n# Как разбирать переносы сроков\n\nУчебная заметка · решение смоделировано\n\n';
const source = (id, run) => `<!-- id:${id} src:run/${run} by:mail-reviewer ok:simulation 2026-12-18 -->`;

function checkedText(text) {
  if (redactor.containsSecret(text) || redactor.text(text, 16384) !== text) throw new Error('Unsafe mail content');
  return text;
}

// A deliberately narrow reader for our own UTF-8 fixtures. Never parse HTML,
// follow links, open attachments or derive local filenames from mail headers.
function parseLetter(raw) {
  const [headers, body] = raw.split('\r\n\r\n', 2);
  const fields = new Map(headers.split('\r\n').map(line => {
    const at = line.indexOf(': ');
    return [line.slice(0, at), line.slice(at + 2)];
  }));
  if (fields.get('Content-Type') !== 'text/plain; charset=utf-8') return null;
  const id = field => /^<(m\d{2})@demo\.invalid>$/.exec(fields.get(field))?.[1];
  return { id: id('Message-ID'), parent: id('In-Reply-To') ?? null, subject: checkedText(fields.get('Subject')),
    lines: checkedText(body.trimEnd()).split('\r\n') };
}

function summarize(batch, answer, run) {
  // No free-form model output in Markdown. Accept only the reviewed selections
  // for this precise recording and require coverage of every included thread.
  if (!transcript.turns.some(turn => turn.input === batch.input && turn.answer === answer))
    throw new Error('Unexpected replay evidence');
  const threads = new Map();
  for (const msg of batch.messages) {
    const root = msg.parent ?? msg.id;
    if (!threads.has(root)) threads.set(root, []);
    threads.get(root).push(msg);
  }
  const sections = [];
  for (const selection of JSON.parse(answer)) {
    const msg = batch.messages.find(item => item.id === selection.id);
    const root = msg.parent ?? msg.id;
    const group = threads.get(root);
    if (group?.at(-1) !== msg || group[0].id !== root || !selection.lines.length ||
        !selection.lines.every(line => Number.isInteger(line) && msg.lines[line - 1]))
      throw new Error('Missing or stale mail evidence');
    const text = selection.lines.map(line => msg.lines[line - 1]).join(' ');
    const ids = group.map(item => item.id).join(' → ');
    sections.push(`### ${group[0].subject}\n\n${text}\n\n${group.length === 1 ? 'Письмо' : 'Письма'} ${ids}. ${source('mail-' + root, run)}`);
    threads.delete(root);
  }
  if (threads.size || !sections.length) throw new Error('Incomplete mail summary');
  return sections.join('\n\n');
}

function receipt(action, run, payload) {
  const digest = hash(JSON.stringify({ action, run, payload }));
  let decided;
  return {
    card: Object.freeze({ action, run, digest, payload: Object.freeze(payload.map(item => Object.freeze({ ...item }))) }),
    approved(choice) {
      if (choice?.action !== action || choice.run !== run || choice.digest !== digest ||
          !['accept', 'decline'].includes(choice.decision) || (decided && decided !== choice.decision))
        throw new Error('Missing or stale simulated decision');
      decided = choice.decision;
      return decided === 'accept';
    },
  };
}

export function createMailbox(keep = false) {
  const root = keep ? resolve(import.meta.dirname, '../../../../.flow-dev') : realpathSync(tmpdir());
  if (keep) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error('Unsafe demo directory');
  const home = mkdtempSync(join(realpathSync(root), 'mail-rehearsal-'));
  const declined = new Set();
  for (const path of ['state/mail/inbox', 'state/mail/trash', 'state/n8n', 'state/codex', 'workspace/review',
    'workflows', 'memory/workflows', 'memory/agents']) mkdirSync(join(home, path), { recursive: true, mode: 0o700 });

  function pathFor(relative) {
    const file = join(home, relative);
    if (!file.startsWith(home + sep)) throw new Error('Invalid mail path');
    if (realpathSync(dirname(file)) !== dirname(file)) throw new Error('Unsafe mail directory');
    return file;
  }
  function read(relative) {
    const file = pathFor(relative);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isFile() || info.nlink !== 1 || info.size > 16384) throw new Error('Unsafe mail file');
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const now = fstatSync(fd);
      if (now.dev !== info.dev || now.ino !== info.ino || now.nlink !== 1 || now.size !== info.size)
        throw new Error('Replaced mail file');
      return readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  }
  const path = (folder, id) => `state/mail/${folder}/${id}.eml`;
  function deliver(...ids) {
    for (const id of ids) {
      const item = letters.find(letter => letter.id === id);
      if (!item || read(path('trash', id)) !== null) throw new Error('Unknown or duplicate fixture');
      writeFileSync(pathFor(path('inbox', item.id)), wire(item), { flag: 'wx', mode: 0o600 });
    }
  }
  function inventory() {
    const result = { inbox: [], trash: [] };
    for (const letter of letters) for (const folder of ['inbox', 'trash']) {
      const raw = read(path(folder, letter.id));
      if (raw === null) continue;
      if (raw !== wire(letter)) throw new Error('Changed fixture');
      result[folder].push(letter.id);
    }
    return result;
  }
  function collect() {
    const before = inventory();
    const messages = [];
    const skipped = [];
    const files = [];
    for (const id of before.inbox) {
      if (declined.has(id)) { skipped.push(id); continue; }
      const raw = read(path('inbox', id));
      if (raw !== wire(letters.find(letter => letter.id === id))) throw new Error('Changed fixture');
      const msg = parseLetter(raw);
      if (!msg) { skipped.push(id); continue; }
      if (msg.id !== id || before.trash.includes(id)) throw new Error('Unexpected message');
      messages.push(msg);
      files.push({ id, subject: msg.subject, digest: hash(raw) });
    }
    const prior = read(lessonFile);
    let context = null;
    if (prior !== null) {
      const run = prior.match(/src:run\/([0-9a-f-]{36}) /)?.[1];
      if (!validRun.safeParse(run).success || prior !== roleNote(run)) throw new Error('Unreviewed lesson');
      context = prior.slice(lessonHeader.length, prior.indexOf(' <!--'));
    }
    return { before, files, messages, skipped, context, input: JSON.stringify({ context, messages }) };
  }
  function roleNote(run) {
    return lessonHeader + lesson + ' ' + source('mail-deadlines', run) + '\n';
  }
  function propose(run, input, answer) {
    validRun.parse(run);
    const batch = collect();
    if (input !== batch.input) throw new Error('Stale mail batch');
    const summary = summarize(batch, answer, run);
    const previous = read(summaryFile);
    const part = batch.messages[0].id === 'm06' ? 'Сводка в 09:10' : 'Сводка в 09:00';
    const changes = [{ file: summaryFile, before: previous,
      after: checkedText(`${previous ?? summaryHeader}\n## ${part}\n\n${summary}\n`) }];
    if (!batch.context) changes.push({ file: lessonFile, before: null, after: checkedText(roleNote(run)) });
    const memory = receipt('remember', run, changes);
    const trash = receipt('trash', run, batch.files);
    let written = false;
    function decline() {
      for (const { id } of batch.files) declined.add(id);
      return false;
    }

    function pending() {
      return batch.files.filter(({ id, digest }) => {
        const inbox = read(path('inbox', id));
        const moved = read(path('trash', id));
        if (written && inbox === null && moved && hash(moved) === digest) return false;
        if (!inbox || hash(inbox) !== digest || moved !== null) throw new Error('Stale message or occupied trash');
        return true;
      });
    }
    function saved() {
      return changes.every(change => read(change.file) === change.after);
    }
    return {
      remember: memory.card, trash: trash.card,
      save(choice) {
        if (!memory.approved(choice)) return decline();
        pending();
        for (const { file, before, after } of changes) {
          const actual = read(file);
          if (actual !== before && actual !== after) throw new Error('Memory conflict');
        }
        for (const { file, before, after } of changes) {
          if (read(file) === after) continue;
          const temporary = pathFor(file + '.' + randomUUID() + '.tmp');
          try {
            writeFileSync(temporary, after, { mode: 0o600, flag: 'wx', flush: true });
            if (read(file) !== before) throw new Error('Memory conflict');
            renameSync(temporary, pathFor(file));
          } finally { rmSync(temporary, { force: true }); }
        }
        written = saved();
        if (!written) throw new Error('Memory not saved');
        return true;
      },
      move(choice) {
        if (!written || !saved()) throw new Error('Unconfirmed memory');
        if (!trash.approved(choice)) return decline();
        const remaining = pending();
        for (const { id } of remaining) renameSync(pathFor(path('inbox', id)), pathFor(path('trash', id)));
        return true;
      },
    };
  }
  return { home, deliver, collect, inventory, propose };
}
