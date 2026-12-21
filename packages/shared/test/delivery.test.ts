import { describe, expect, it } from 'vitest';
import { binaryFiles, changedFiles, visible, deliveryTarget, fileAction, inertText, mergeRequest, testOutcome } from '../src/index.js';

describe('company delivery', () => {
  it('keeps GitLab from acting on the words of an agent', () => {
    expect(inertText('Готово.\n/merge\n/approve', 500)).toBe('Готово. /merge /approve');
    expect(inertText('/merge', 500)).toBe('merge');
    expect(inertText('Closes #12 and !7, cc @all ~"bug" &3', 500)).toBe('Closes # 12 and ! 7, cc @ all ~ "bug" & 3');
    expect(inertText('Closes PAY-12', 500)).toBe('Closes PAY\u201112');
    expect(inertText('<img src=x> [a](https://evil.test) `x`', 500)).not.toMatch(/[<>`[\]]|:\/\//);
    expect(inertText('a\u200b\u202eb', 500)).toBe('a b');
    expect(inertText('x'.repeat(600), 500)).toHaveLength(500);
  });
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
  it('keeps every file inside the repository', () => {
    for (const file_path of ['../a', '/a', '.git/config', 'a/.GIT/config', '']) expect(fileAction.safeParse({ action: 'delete', file_path }).success, file_path).toBe(false);
    expect(fileAction.safeParse({ action: 'delete', file_path: 'src/.gitignore' }).success).toBe(true);
    expect(deliveryTarget.safeParse({ repository: 'shop/checkout', branch: 'flow/fix-1', base: 'main' }).success).toBe(true);
  });
});
