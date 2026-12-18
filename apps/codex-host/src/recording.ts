import { createHash } from 'node:crypto';
export function parseRecording(source: Buffer, expected: string): unknown {
  if (createHash('sha256').update(source).digest('hex') !== expected) throw new Error('Unverified recording');
  return JSON.parse(source.toString('utf8')) as unknown;
}
