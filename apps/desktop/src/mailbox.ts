import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, mkdtempSync, renameSync, rmSync, linkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { mailItem, memoryText, type MailItem } from '@flow/shared';
import type { Redactor } from '@flow/logging';

// TODO(open-question-6): the only adapter available in a local test build.
// Inputs are compiled from the same .eml examples as the command-line probe.
export interface MailFixture {
  letters: { id: string; data: string }[];
  lesson: string;
  turns: { hash: string; answer: string }[];
}
export const mailHash = (text: string) => createHash('sha256').update(text).digest('hex');
type Folder = 'inbox' | 'trash' | 'incoming';
type Message = { id: string; parent: string | null; subject: string; lines: string[] };
export type MailBatch = { messages: Message[]; files: MailItem[] };

function parse(raw: string): Message | undefined {
  const [headers, body] = raw.split('\r\n\r\n', 2);
  if (!headers || !body) throw new Error('Malformed message');
  const fields = new Map(headers.split('\r\n').map(line => {
    const i = line.indexOf(': ');
    return [line.slice(0, i), line.slice(i + 2)];
  }));
  if (fields.get('Content-Type') !== 'text/plain; charset=utf-8') return;
  const address = (field: string) => /^<(m\d{2})@demo\.invalid>$/.exec(fields.get(field) ?? '')?.[1];
  const id = address('Message-ID');
  if (!id) throw new Error('Missing mail ID');
  return { id, parent: address('In-Reply-To') ?? null, subject: memoryText.parse(fields.get('Subject')),
    lines: body.trimEnd().split('\r\n').map(line => memoryText.parse(line)) };
}

export function sampleMailbox(home: string, fixture: MailFixture, redactor: Redactor,
  journal: { transfer: (intent: string | null) => void; unfinished: () => string | null }) {
  const root = join(realpathSync(home), 'state', 'mail');
  const known = new Map(fixture.letters.map(item => [item.id, item.data]));
  function directory(folder: Folder) {
    const path = join(root, folder);
    if (realpathSync(path) !== path || !lstatSync(path).isDirectory()) throw new Error('Unsafe mail directory');
    return path;
  }
  function file(folder: Folder, id: string) {
    if (!known.has(id) || !/^m\d{2}$/.test(id)) throw new Error('Unknown example');
    return join(directory(folder), id + '.eml');
  }
  function read(folder: Folder, id: string, links = 1) {
    const path = file(folder, id);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile() || info.size > 16_384 || info.nlink !== links) throw new Error('Unsafe mail');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      if (stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size || stat.nlink !== links)
        throw new Error('Replaced mail');
      const data = readFileSync(fd, 'utf8');
      if (known.get(id) !== data || redactor.containsSecret(data)) throw new Error('Changed mail');
      return data;
    } finally { closeSync(fd); }
  }
  function seed() {
    if (lstatSync(root, { throwIfNoEntry: false })) return;
    if (realpathSync(join(root, '..')) !== join(root, '..')) throw new Error('Changed profile');
    const temporary = mkdtempSync(root + '.seed-');
    try {
      for (const folder of ['inbox', 'incoming', 'trash']) mkdirSync(join(temporary, folder), { mode: 0o700 });
      for (const { id, data } of fixture.letters) {
        if (!/^m\d{2}$/.test(id) || redactor.containsSecret(data)) throw new Error('Unsafe mail');
        const folder = ['m06', 'm07'].includes(id) ? 'incoming' : 'inbox';
        writeFileSync(join(temporary, folder, id + '.eml'), data, { flag: 'wx', mode: 0o600 });
      }
      if (lstatSync(root, { throwIfNoEntry: false })) throw new Error('Occupied mailbox');
      renameSync(temporary, root);
    } finally { rmSync(temporary, { force: true, recursive: true }); }
  }
  function intent(from: Folder, to: Folder, id: string) {
    const { dev, ino } = lstatSync(file(from, id));
    return mailHash(JSON.stringify([from, to, id, dev, ino, known.get(id)]));
  }
  function transfer(from: Folder, to: Folder, id: string) {
    if (!read(from, id)) throw new Error('Missing source');
    // An atomic no-replace link prevents overwriting even a racing destination.
    if (journal.unfinished()) throw new Error('Transfer interrupted');
    journal.transfer(intent(from, to, id));
    try { linkSync(file(from, id), file(to, id)); }
    catch (error) { journal.transfer(null); throw error; }
    if (!read(from, id, 2) || !read(to, id, 2)) throw new Error('Changed letter');
    unlinkSync(file(from, id));
    journal.transfer(null);
  }
  function rollback(from: Folder, to: Folder, id: string, pending: string) {
    const src = lstatSync(file(from, id), { throwIfNoEntry: false });
    const copy = lstatSync(file(to, id), { throwIfNoEntry: false });
    // A crash in transfer can leave a second name for the same test inode.
    // Roll back only that name after checking both paths and the original EML.
    if (src && copy && src.nlink === 2 && src.dev === copy.dev && src.ino === copy.ino && intent(from, to, id) === pending &&
        read(from, id, 2) && read(to, id, 2)) unlinkSync(file(to, id));
  }
  function recover() {
    if (!lstatSync(root, { throwIfNoEntry: false })) return;
    const pending = journal.unfinished();
    if (pending) {
      for (const id of ['m06', 'm07']) rollback('incoming', 'inbox', id, pending);
      for (const { id, data } of fixture.letters) if (parse(data)) rollback('inbox', 'trash', id, pending);
      journal.transfer(null);
    }
    if (!!read('incoming', 'm06') !== !!read('incoming', 'm07')) deliver();
  }
  function collect(held: Set<string>) {
    seed();
    const files: MailItem[] = [];
    const messages: Message[] = [];
    let inbox = 0, trash = 0, ignored = 0;
    for (const { id } of fixture.letters) {
      const raw = read('inbox', id);
      const moved = read('trash', id);
      const later = read('incoming', id);
      if ([raw, moved, later].filter(Boolean).length !== 1) throw new Error('Missing or duplicated mail');
      if (moved) trash++;
      if (!raw) continue;
      inbox++;
      const message = parse(raw);
      const digest = mailHash(raw);
      if (!message || held.has(digest)) { ignored++; continue; }
      if (message.id !== id) throw new Error('Unexpected source');
      const wave = ['m06', 'm07'].includes(id);
      if (wave && messages.some(row => row.id < 'm06')) continue;
      messages.push(message);
      files.push(mailItem.parse({ id, subject: message.subject, digest }));
    }
    // Reproduce a recording after an interrupted batch. Only the remaining
    // inbox IDs enter the new decision. No old approval carries over.
    if (files.length) {
      const later = files[0]!.id >= 'm06';
      for (const { id } of fixture.letters) {
        if ((id >= 'm06') !== later) continue;
        const original = read('trash', id);
        const message = original && parse(original);
        if (message) messages.push(message);
      }
      messages.sort((a, b) => a.id.localeCompare(b.id));
    }
    return { files, messages, inbox, trash, ignored };
  }
  function deliver() {
    for (const id of ['m06', 'm07']) if (read('incoming', id)) {
      if (read('inbox', id) || read('trash', id)) throw new Error('Occupied mailbox');
      transfer('incoming', 'inbox', id);
    }
  }
  function verify(items: MailItem[]) {
    for (const { id, digest } of items) {
      const raw = read('inbox', id);
      if (!raw || mailHash(raw) !== digest || read('trash', id)) throw new Error('Mail revision changed');
    }
  }
  function move(items: MailItem[]) {
    verify(items);
    for (const item of items) {
      verify([item]);
      transfer('inbox', 'trash', item.id);
    }
  }
  function summarize(batch: MailBatch, context: string | null, answer?: string) {
    const input = JSON.stringify({ context, messages: batch.messages });
    const turn = fixture.turns.find(item => item.hash === mailHash(input));
    if (!turn || (answer !== undefined && turn.answer !== answer)) throw new Error('Unknown recording');
    const lines: string[] = [];
    if (answer) {
      // Only line references present in the reviewed recording are accepted.
      for (const selection of JSON.parse(turn.answer) as { id: string; lines: number[] }[]) {
        const message = batch.messages.find(item => item.id === selection.id);
        const first = message?.parent ? batch.messages.find(item => item.id === message.parent) : message;
        if (!first || !message || !selection.lines.every(index => message.lines[index - 1])) throw new Error('Invalid summary');
        const text = selection.lines.map(index => message.lines[index - 1]).join(' ');
        lines.push(memoryText.parse(first.subject + '. ' + text));
      }
    }
    return { input, lines };
  }
  return { collect, recover, deliver, verify, move, summarize, lesson: fixture.lesson };
}
