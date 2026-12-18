import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { prepareQuestionProject, questionProject, readCitation } from '../src/index.js';

it('only opens the fixed read-only sample and ignores arbitrary paths or edited content', () => {
  const home = mkdtempSync(join(tmpdir(), 'flow-question-'));
  const ref = { file: 'src/RefundService.ts', line: 4 } as const;
  try {
    mkdirSync(join(home, 'workspace/repos'), { recursive: true });
    const cwd = prepareQuestionProject(home);
    expect(questionProject(home)).toBe(cwd);
    expect(readCitation(home, ref).lines[3]).toContain('paymentId');
    expect(() => readCitation(home, { ...ref, line: 21 })).toThrow();
    expect(() => readCitation(home, { ...ref, file: '../outside' as typeof ref.file })).toThrow();
    const path = join(cwd, ref.file);
    chmodSync(path, 0o600);
    if (process.platform !== 'win32') expect(() => readCitation(home, ref)).toThrow();
    writeFileSync(path, 'changed');
    chmodSync(path, 0o400);
    expect(() => prepareQuestionProject(home)).toThrow();
    if (process.platform !== 'win32') {
      unlinkSync(path);
      symlinkSync(join(cwd, 'src/orders.ts'), path);
      expect(() => readCitation(home, ref)).toThrow();
      rmSync(cwd, { recursive: true });
      symlinkSync(home, cwd, 'dir');
      expect(() => prepareQuestionProject(home)).toThrow();
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
