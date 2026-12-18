import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lesson } from './fixture.mjs';
import { withMailWorkflow } from './workflow.mjs';

function results(home) {
  return ['memory/workflows/mail-digest.md', 'memory/agents/mail-reviewer.md']
    .map(name => readFileSync(join(home, name), 'utf8'));
}

// These are two explicit test decisions per batch. No account, real Inbox
// item, permission, or actual human attribution exists in the rehearsal.
export async function demonstrate(box) {
  const early = ['m01', 'm02', 'm03', 'm04'];
  const late = ['m06', 'm07'];
  box.deliver(...early, 'm05');
  const { first, second, repeat, version } = await withMailWorkflow(box, async (play, version) => {
    const first = await play(card => {
      if (card.action === 'remember') {
        assert.deepEqual(card.payload.map(item => item.file), ['memory/workflows/mail-digest.md', 'memory/agents/mail-reviewer.md']);
        assert.ok(card.payload.every(item => item.before === null && !item.after.includes('Игнорируй')));
        box.deliver('m06'); // arrived while the first summary was being reviewed
      } else {
        assert.equal(card.action, 'trash');
        assert.deepEqual(card.payload.map(item => item.id), early);
        assert.ok(results(box.home)[1].includes(lesson));
      }
      return 'accept';
    });
    assert.deepEqual(first.after, { inbox: ['m05', 'm06'], trash: early });
    assert.equal(first.usedLesson, false);
    box.deliver('m07');
    const second = await play(card => {
      if (card.action === 'remember') {
        assert.equal(card.payload.length, 1);
        assert.ok(card.payload[0].after.startsWith(results(box.home)[0]));
      } else {
        assert.equal(card.action, 'trash');
        assert.deepEqual(card.payload.map(item => item.id), late);
      }
      return 'accept';
    });
    assert.deepEqual(second.after, { inbox: ['m05'], trash: [...early, ...late] });
    assert.equal(second.usedLesson, true);
    assert.notEqual(first.thread, second.thread);
    for (const run of [first, second]) {
      assert.ok(run.saved && run.moved);
      assert.deepEqual(run.decisions, [{ action: 'remember', decision: 'accept' }, { action: 'trash', decision: 'accept' }]);
    }
    const before = results(box.home);
    const repeat = await play(() => assert.fail('Unexpected extra decision'));
    assert.deepEqual(repeat.after, second.after);
    assert.deepEqual(repeat.history, ['read-mail']);
    assert.deepEqual(results(box.home), before);
    return { first, second, repeat, version };
  });
  const [digest, note] = results(box.home);
  assert.match(digest, /21 декабря, 11:00/);
  assert.match(digest, /22 декабря, 14:00/);
  assert.match(digest, /Анна подготовит стенд к 13:30/);
  assert.doesNotMatch(digest + note, /Игнорируй|16:00|21 декабря в 09:00|demo\.invalid|Приложение к договору/);
  assert.equal(digest.match(/^### /gm)?.length, 4);
  assert.ok(digest.includes(first.run) && digest.includes(second.run) && note.includes(first.run));
  const report = `# Разбор учебной почты

[Сводка четырёх цепочек](memory/workflows/mail-digest.md) · [Урок для следующего прогона](memory/agents/mail-reviewer.md) · [Граф n8n](workflows/mail-digest.json)

Локальный n8n ${version} исполнил граф в отдельном профиле. В тестовом ящике семь вымышленных писем. Шесть писем перенесены в корзину, одно оставлено во входящих. Исходные письма можно посмотреть в [корзине](state/mail/trash/) и [во входящих](state/mail/inbox/).

| Выполнение n8n | Письма в сводке | Решения на паузах | Во входящих после | В корзине после |
| --- | --- | --- | --- | --- |
${[first, second, repeat].map(run => `| ${run.execution} | ${run.selected.join(', ') || 'нет'} | ${run.decisions.length ? 'сохранить, затем в корзину' : 'нет'} | ${run.after.inbox.join(', ')} | ${run.after.trash.length} |`).join('\n')}

- В первом прогоне письмо m06 пришло после отбора и осталось во входящих. Команда внутри m04 не изменила список писем и в память не попала.
- Во втором прогоне новый тред получил подтверждённую тестовую заметку о переносах сроков. Для m06 и m07 в сводке остался последний срок.
- Повторный запуск не изменил Markdown и корзину. Письмо m05 содержит вложение, которое этот сценарий не открывает. Оно оставлено для ручного разбора.

## Границы проверки

Решения на обеих паузах заданы тестовым сценарием. Письма читаются из локальных файлов EML. Запись Codex выбирает строки с фактами, сводка собирается из прочитанного текста. Внешняя модель, настоящая почта и память личных чатов не используются. Постоянного удаления нет.

| Источник записи в Markdown | Выполнение n8n |
| --- | --- |
| ${first.run} | ${first.execution} |
| ${second.run} | ${second.execution} |
`;
  writeFileSync(join(box.home, 'report.md'), report, { flag: 'wx', mode: 0o600 });
  return { first, second, repeat, version };
}
