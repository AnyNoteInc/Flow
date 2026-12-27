import type { RunStep, WorkflowBlock } from '@flow/shared'

/** Why a published process does not start and what to do about it. */
export const blockTexts: Record<WorkflowBlock, string> = {
  rights: 'Права процесса изменились. Подтвердите его ещё раз.',
  unavailable: 'Процессу закрыт доступ к тому, чем он пользуется. Проверьте вход в ChatGPT и «Настройки → Права и безопасность».',
  file: 'Файл процесса изменён не в «Потоке». Проверьте схему и опубликуйте её снова.',
  check: 'Прошлая проверка больше не подходит. Проверьте процесс и опубликуйте его снова.',
  draft: 'Черновик изменился, пока применялось решение. Опубликуйте нужную версию снова.',
  decision: 'Прежнее решение больше не действует. Опубликуйте процесс снова.',
}
export function recordedStep<T extends Pick<RunStep, 'nodeId' | 'kind'>>(steps: T[], id: string, versioned: boolean) {
  return steps.findLast(item => versioned ? item.nodeId === id :
    item.kind === id || (id === 'ack' && item.kind === 'dispatch'))
}
