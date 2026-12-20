import { describe, expect, it } from 'vitest';
import { graphAgentTask, sealedNotice, threadScope, withoutCode, workflowScope } from '../src/index.ts';

const repo = (id: string, patch: Partial<{ perimeter: boolean; enabled: boolean; workflows: string[] }> = {}) => ({
  id, perimeter: false, enabled: true, workflows: ['payment-incident'], location: 'workspace/repos/' + id, ...patch,
});

describe('workflowScope', () => {
  it('opens code only for one enabled repository without the perimeter flag', () => {
    expect(workflowScope('payment-incident', [repo('catalog-api')]))
      .toEqual({ code: true, repository: 'catalog-api', location: 'workspace/repos/catalog-api' });
    expect(workflowScope('payment-incident', [repo('catalog-api', { perimeter: true })])).toEqual({ code: false, reason: 'perimeter' });
    expect(workflowScope('payment-incident', [repo('catalog-api', { enabled: false })])).toEqual({ code: false, reason: 'disabled' });
    expect(workflowScope('payment-incident', [repo('catalog-api'), repo('shipping-api')])).toEqual({ code: false, reason: 'several' });
    expect(workflowScope('payment-incident', [repo('catalog-api', { workflows: [] })])).toEqual({ code: false, reason: 'none' });
    // One closed repository closes the process even if another is open.
    expect(workflowScope('payment-incident', [repo('catalog-api'), repo('shipping-api', { perimeter: true })]))
      .toEqual({ code: false, reason: 'perimeter' });
    expect(Object.keys(sealedNotice).sort()).toEqual(threadScope.options[0].shape.reason.options.slice().sort());
  });

  it('rejects a scope that names a path outside the repositories folder', () => {
    const task = { threadId: crypto.randomUUID(), model: 'default', prompt: 'Опиши.', role: 'analyst', input: 'Ошибка.' };
    expect(graphAgentTask.safeParse({ ...task, scope: { code: true, repository: 'x', location: 'workspace/repos/x' } }).success).toBe(true);
    for (const location of ['../repos/x', 'workspace/worktrees/x', '/Users/x', 'workspace/repos/../x'])
      expect(graphAgentTask.safeParse({ ...task, scope: { code: true, repository: 'x', location } }).success).toBe(false);
    expect(graphAgentTask.safeParse({ ...task, scope: { code: false, reason: 'perimeter', repository: 'x' } }).success).toBe(false);
  });
});

describe('withoutCode', () => {
  const hidden = '[код скрыт: репозиторий не покидает периметр]';
  it('drops fences, diffs and source frames but keeps prose and lists', () => {
    const text = [
      'Ошибка оплаты.', '~~~', 'secret()', '~~~', '- Шаг первый (вручную)', '+ Итог: повтор',
      'diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -1 +1 @@', '-a();', '+b();', '', 'После диффа.',
      '  > 41 | charge(order);', '    if (paid) { return; }', '    просто отступ', 'Вызов `charge(order)` и ``a`b``.',
    ].join('\n');
    expect(withoutCode(text).split('\n')).toEqual([
      'Ошибка оплаты.', hidden, '- Шаг первый (вручную)', '+ Итог: повтор', hidden, 'После диффа.', hidden, '    просто отступ', 'Вызов [код скрыт] и [код скрыт].',
    ]);
  });
  it('hides everything after an unclosed fence', () => {
    expect(withoutCode('Начало\n```js\nrun()\nтекст\n~~~\n``` js\nещё')).toBe('Начало\n' + hidden);
    expect(withoutCode('Начало\n```\nrun()\n````\nдальше')).toBe('Начало\n' + hidden + '\nдальше');
  });
});
