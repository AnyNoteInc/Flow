import type { StepKind } from '@flow/shared'

/** What a run is doing. */
export const states = {
  queued: 'В очереди', running: 'В работе', waiting: 'Нужно решение', completed: 'Завершён',
  failed: 'Ошибка', cancelled: 'Отменён', interrupted: 'Прерван',
}
/** What a block is doing, in a run or a check. */
export const blockStates = {
  queued: 'В очереди', running: 'Выполняется…', waiting: 'Ждёт решения', completed: 'Готово',
  failed: 'Ошибка', cancelled: 'Отменено', interrupted: 'Прервано',
}
export type BlockState = keyof typeof blockStates
export const names: Record<StepKind, string> = {
  communicate:'Связь', collect: 'Сбор событий', agent: 'Агент Codex', compose: 'Черновик', wait: 'Ожидание ответа',
  dispatch: 'Запуск процесса', checkout: 'Рабочая копия', develop: 'Разработка', review: 'Ревью',
  permission: 'Доступ к браузеру', verify: 'Проверка интерфейса', approval: 'Одобрение', decision: 'Решение', publish: 'Создание MR',
  draft: 'Черновик ответа', cleanup: 'Удаление рабочей копии', browser: 'Браузер',
}
