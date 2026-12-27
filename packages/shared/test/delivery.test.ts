import { describe, expect, it } from 'vitest';
import { binaryFiles, changedFiles, visible, mergeRequest, testOutcome } from '../src/index.js';

describe('delivery', () => {
  it('takes a merge request on a host without a dot and refuses other links', () => {
    expect(mergeRequest.safeParse({ iid: 1, title: 'Fix', url: 'https://gitlab/shop/checkout/-/merge_requests/1' }).success).toBe(true);
    for (const url of ['http://gitlab/a', 'https://u:p@gitlab/a', 'https://gitlab/a?b', 'javascript:alert(1)'])
      expect(mergeRequest.safeParse({ iid: 1, title: 'Fix', url }).success, url).toBe(false);
  });
  it('never reports failed or missing tests as passed', () => {
    expect(testOutcome(['pnpm test · пройдены за 3 с'])).toBe('passed');
    expect(testOutcome(['Повторная отправка не создаёт второй платёж'])).toBe('passed');
    expect(testOutcome(['pnpm test · не пройдены, код 1', 'expected 6'])).toBe('failed');
    expect(testOutcome(['pnpm test · не завершились'])).toBe('failed');
    expect(testOutcome(['Команда тестов не задана'])).toBe('missing');
    expect(testOutcome([])).toBe('missing');
  });
  it('names the files a diff changes', () => {
    expect(changedFiles(['diff --git a/src/total.ts b/src/total.ts', '--- a/src/total.ts', '+++ b/src/total.ts', '@@ -1 +1 @@', '-a', '+++ b/fake.ts',
      'diff --git a/old.ts b/old.ts', 'deleted file mode 100644', '--- a/old.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-x',
      'diff --git a/logo.png b/logo.png', 'index 1..2 100644', 'GIT binary patch'].join('\n'))).toEqual(['src/total.ts', 'old.ts', 'logo.png']);
    expect(changedFiles('')).toEqual([]);
    expect(binaryFiles(['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '+GIT binary patch', '+Binary files x', 'diff --git a/logo.png b/logo.png',
      'new file mode 100644', 'GIT binary patch', 'literal 4', 'x', ''].join('\n'))).toEqual(['logo.png']);
    expect(visible('+if (admin\u202e) \u200b{')).toBe('+if (admin⟨U+202E⟩) ⟨U+200B⟩{');
  });
});
