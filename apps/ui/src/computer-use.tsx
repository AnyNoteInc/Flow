import { useEffect, useRef, useState } from 'react'
import { Button, Card, Chip, Notice, Option, Row, Rows, Select } from '@flow/design-system'
import type { ComputerPolicy, ComputerReason, ComputerRule, ComputerUseStatus } from '@flow/shared'
import type { AccountControl } from './account'

// S8-08: Computer Use is the one that ships with Codex in the ChatGPT app. Flow starts it, and says what is missing.
export const reasons: Record<ComputerReason, string> = {
  ready: 'Агент в чате может читать программы на этом Mac и работать в них. О каждой программе он спросит.',
  offline: 'Codex не отвечает.',
  signedOut: 'Войдите через ChatGPT.',
  apiKey: 'Нужен вход через ChatGPT: по ключу API Computer Use не работает.',
  unsupported: 'Computer Use работает только на Mac.',
  app: 'Установите приложение ChatGPT для Mac в папку «Программы»: Computer Use входит в него.',
  runtime: 'В этой версии ChatGPT нет подходящего Computer Use. Обновите приложение ChatGPT.',
  signature: 'Подпись приложения ChatGPT не подтверждена. Переустановите его с сайта OpenAI.',
  failed: 'Computer Use не запустился. Откройте ChatGPT один раз и проверьте снова.',
  off: 'Работа в программах выключена в настройках.',
}

/** The status, kept up to date; undefined while it is unknown. */
export function useComputer(on = true) {
  const [status, set] = useState<ComputerUseStatus>()
  /** How many states the core has sent by itself: counted as they come, not as they are drawn. */
  const news = useRef(0)
  useEffect(() => {
    const api = window.flow
    if (!api || !on) return
    let initial = true
    const stop = api.on('computerUse.changed', value => { initial = false; news.current++; set(value) })
    api.computerUse.status().then(value => { if (initial) set(value) }, () => {})
    return () => { initial = false; stop() }
  }, [on])
  return [status, set, news] as const
}

const policies: Record<ComputerPolicy, string> = { ask: 'Спрашивать', look: 'Смотреть без вопроса', deny: 'Никогда' }
/** The programs the agent has been in, and what the person decided about them for good. */
export function Programs() {
  const [rules, set] = useState<ComputerRule[]>()
  const [failed, fail] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let serial = 0
    const read = () => {
      const ticket = ++serial
      api.computerUse.apps().then(next => { if (ticket === serial) { set(next); fail(false) } }, () => { if (ticket === serial) fail(true) })
    }
    const stop = api.on('computer.reviews', read)
    read()
    return () => { serial++; stop() }
  }, [])
  function choose(app: string, policy: ComputerPolicy) {
    set(value => value?.map(rule => rule.app === app ? { ...rule, policy } : rule))
    window.flow!.computerUse.setApp({ app, policy }).catch(() => fail(true))
  }
  if (failed) return <Notice kind="error">Не удалось прочитать или сохранить список программ.</Notice>
  if (!rules?.length) return null
  return <Rows title="Программы">{rules.map(rule => <Row key={rule.app} label={rule.name} hint={<code>{rule.app}</code>}>
    <Select aria-label={'Доступ к программе «' + rule.name + '»'} value={rule.policy} onChange={value => choose(rule.app, value as ComputerPolicy)}>
      {Object.entries(policies).map(([value, label]) => <Option key={value} value={value}>{label}</Option>)}
    </Select>
  </Row>)}</Rows>
}

export function Computer({ account }: Pick<AccountControl, 'account'>) {
  const [status, set, news] = useComputer()
  const [working, wait] = useState(false)
  const [error, setError] = useState<string>()
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const api = window.flow
  async function check() {
    if (!api || working) return
    wait(true)
    setError(undefined)
    // A state that came during the check is newer than its answer, whatever the answer is.
    const before = news.current
    const current = () => alive.current && news.current === before
    try { const next = await api.computerUse.check(); if (current()) set(next) }
    catch { if (current()) setError('Проверка не удалась. Повторите попытку.') }
    finally { if (alive.current) wait(false) }
  }
  const open = (permission: 'screen' | 'accessibility') => void api?.computerUse.openSettings(permission)
    .catch(() => setError('Откройте «Системные настройки → Конфиденциальность и безопасность» вручную.'))
  const ready = status?.reason === 'ready'
  return <Card className="config computer-card">
    <header><h2>Computer Use</h2>{ready && status.version && <code>ChatGPT {status.version}</code>}</header>
    {!api ? <p>Доступно в настольном приложении «Поток».</p> : !status ? <p role="status">Проверяем…</p> : <>
      <div className="account-status" role="status" data-connected={ready}><Chip>{ready ? 'Готово' : status.reason === 'off' ? 'Выключено' : 'Недоступно'}</Chip>
        <span>{status.simulated ? 'Учебный пример: программы на этом компьютере не открываются.' : reasons[status.reason]}</span></div>
      {!status.simulated && ['ready', 'failed'].includes(status.reason) && <details open={status.reason === 'failed'}>
        <summary>Разрешения macOS</summary>
        <p>При первом обращении к программе macOS спросит доступ для «Codex Computer Use», а не для «Потока». Если окно закрыли, включите эту программу в двух списках:</p>
        <div className="account-actions">
          <Button variant="text" onClick={() => open('screen')}>Запись экрана</Button>
          <Button variant="text" onClick={() => open('accessibility')}>Универсальный доступ</Button>
        </div>
      </details>}
      <div className="account-actions">
        {status.reason === 'off' ? <a href="#/settings?group=computerUse">Открыть настройку</a> :
          !['signedOut', 'apiKey', 'unsupported'].includes(status.reason) && account?.available &&
            <Button disabled={working} onClick={() => void check()}>{working ? 'Проверяем…' : 'Проверить'}</Button>}
      </div>
      <Programs />
    </>}
    {error && <p role="alert">{error}</p>}
  </Card>
}
