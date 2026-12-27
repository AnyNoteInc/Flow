import { Button } from '@flow/design-system'
import { isExchangeMail, stepCatalog, type StepInfo, type WorkflowDocument } from '@flow/shared'
import { Copy } from './icons'

/** The only block of the built-in mail summary reads the mailbox itself, unlike the agent of an ordinary process. */
export const mailInfo = (graph: WorkflowDocument): StepInfo => ({ ...stepCatalog.agent, title: 'Сводка почты',
  does: 'Codex собирает сводку по темам и видимым фрагментам прочитанных писем. Письма не открываются и не меняются.',
  takes: isExchangeMail(graph) ? 'До 50 писем за неделю, по которым ещё не было сводки. Ящик Exchange через okno, Apple Mail можно закрыть.' :
    'До 50 писем за сутки из Apple Mail. Откройте в нём «Входящие» рабочего ящика: берутся только видимые строки списка.',
  gives: 'Сводку в память процессов.', asks: 'Каждая сводка ждёт решения во «Входящих».', test: 'Почта не открывается, Codex не отвечает.' })

/** Why it cannot be edited, and the two things a person can do. */
export function MailBlock({ graph, busy, copy, change }: { graph: WorkflowDocument; busy: boolean; copy: () => void; change?: () => void }) {
  return <>
    <p>Этот процесс встроенный: доступ к почте разрешён только ему в таком виде, поэтому блок не меняется. В копии можно менять всё.</p>
    <Button variant="tonal" disabled={busy} onClick={copy}><Copy size={18} />Скопировать и изменить</Button>
    {change && <Button variant="text" disabled={busy} onClick={change}>{isExchangeMail(graph) ? 'Перейти на Apple Mail' : 'Перейти на Exchange через okno'}</Button>}
  </>
}
