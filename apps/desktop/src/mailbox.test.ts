import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, expect, it } from 'vitest';
import { createRedactor } from '@flow/logging';
import { mailHash, sampleMailbox } from './mailbox';

const home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-mailbox-'));
const root = join(home, 'state/mail');
const letters = ['m01', 'm06', 'm07'].map(id => ({
  id, data: ['Message-ID: <' + id + '@demo.invalid>', 'Subject: Test', 'Content-Type: text/plain; charset=utf-8', '', 'Text.'].join('\r\n'),
}));
const samples = { letters, lesson: '', turns: [] };
let pending: string | null = null;
const journal = { transfer: (value: string | null) => { pending = value; }, unfinished: () => pending };
const mailbox = sampleMailbox(home, samples, createRedactor(), journal);

afterAll(() => rmSync(home, { recursive: true, force: true }));
afterEach(() => { pending = null; rmSync(join(home, 'state'), { recursive: true, force: true }); });
it('rejects a failed seed, mismatched digest and occupied destination before moving any file', () => {
  mkdirSync(join(home, 'state'));
  const invalid = sampleMailbox(home, { ...samples, letters: [...letters, ...letters] }, createRedactor(), journal);
  expect(() => invalid.collect(new Set())).toThrow();
  expect(existsSync(root)).toBe(false);
  const { files } = mailbox.collect(new Set());
  expect(() => mailbox.move([{ ...files[0]!, digest: mailHash('other') }])).toThrow();
  const target = join(root, 'trash/m01.eml');
  writeFileSync(target, 'occupied');
  expect(() => mailbox.move(files)).toThrow();
  expect(readFileSync(target, 'utf8')).toBe('occupied');
  expect(readFileSync(join(root, 'inbox/m01.eml'), 'utf8')).toBe(letters[0]!.data);
});
it('rolls back only the exact interrupted link and never consumes an unrecorded hard link', () => {
  mkdirSync(join(home, 'state'));
  mailbox.collect(new Set());
  const src = join(root, 'inbox/m01.eml'), target = join(root, 'trash/m01.eml');
  linkSync(src, target);
  mailbox.recover();
  expect(existsSync(target)).toBe(true);
  expect(() => mailbox.collect(new Set())).toThrow();
  const info = lstatSync(src);
  pending = mailHash(JSON.stringify(['inbox', 'trash', 'm01', info.dev, info.ino, letters[0]!.data]));
  mailbox.recover();
  expect(existsSync(target)).toBe(false);
  expect(mailbox.collect(new Set()).files).toHaveLength(1);
  expect(pending).toBeNull();
});
