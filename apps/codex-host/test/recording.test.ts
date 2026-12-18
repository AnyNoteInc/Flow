import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { parseRecording } from '../src/recording.js';

it('does not substitute a different recording with a valid structure', () => {
  const original = Buffer.from('{"turns":[]}');
  const expected = createHash('sha256').update(original).digest('hex');
  expect(parseRecording(original, expected)).toEqual({ turns: [] });
  expect(() => parseRecording(Buffer.from('{"turns":[{"input":"one","answer":"two"}]}'), expected))
    .toThrow('Unverified recording');
});
