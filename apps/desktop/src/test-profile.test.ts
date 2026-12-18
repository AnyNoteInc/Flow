import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { consumeTestProfile } from './test-profile';

it('allows a test profile only once, with the exact marker in a fresh temporary folder', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'flow-test-'));
  const token = 'f'.repeat(64);
  const marker = join(home, '.flow-test-run');
  try {
    expect(consumeTestProfile()).toBeUndefined();
    expect(consumeTestProfile(home, token)).toBeUndefined();
    writeFileSync(marker, token);
    expect(consumeTestProfile(home, 'e'.repeat(64))).toBeUndefined();
    expect(consumeTestProfile(home, token)).toBe(home);
    expect(existsSync(marker)).toBe(false);
    expect(consumeTestProfile(home, token)).toBeUndefined();
  } finally { rmSync(home, { recursive: true, force: true }); }
});
