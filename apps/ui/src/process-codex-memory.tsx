import { useEffect, useState } from 'react'
import { ExternalLink, Trash2, X } from './icons'
import { Button, Notice, Row, Rows } from '@flow/design-system'
import type { ProcessMemoryAccount } from '@flow/shared'

const titles: Record<ProcessMemoryAccount, string> = {
  ready: 'Вход выполнен', signedOut: 'Нужен вход', pending: 'Ждём вход в браузере',
  otherAccount: 'Другой аккаунт', otherMemory: 'Чужая память', unavailable: 'Недоступна',
}
const hints: Record<ProcessMemoryAccount, string> = {
  ready: 'Процессы используют и пополняют её.',
  signedOut: 'Codex хранит вход отдельно для каждого профиля. Войдите тем же аккаунтом ChatGPT, что и в чате. До входа прогоны работают без памяти.',
  pending: 'Завершите вход на открывшейся странице ChatGPT.',
  otherAccount: 'Профиль процессов вошёл под другим аккаунтом, поэтому прогоны работают без памяти. Выйдите и войдите тем же аккаунтом, что и в чате.',
  otherMemory: 'Эту память накопили прогоны под другим аккаунтом, поэтому сейчас они работают без памяти. Сбросьте память процессов, чтобы начать свою.',
  unavailable: 'Доступна после входа через ChatGPT.',
}

// S6-14: Codex memory of process runs, kept apart from the chat's memory.
export function ProcessCodexMemory() {
  const [state, set] = useState<ProcessMemoryAccount>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [tick, refresh] = useState(0)
  useEffect(() => {
    let active = true
    void window.flow?.memory.processes.status().then(next => { if (active) set(next.account) },
      () => { if (active) set('unavailable') })
    return () => { active = false }
  }, [tick])
  useEffect(() => {
    if (state !== 'pending') return
    const timer = setInterval(() => refresh(value => value + 1), 3000)
    return () => clearInterval(timer)
  }, [state])
  async function act(action: 'login' | 'logout' | 'reset') {
    const api = window.flow
    if (!api || busy) return
    setBusy(true)
    setFailed(false)
    try { await api.memory.processes[action]() } catch { setFailed(true) }
    finally { setBusy(false); refresh(value => value + 1) }
  }
  const current = state ?? 'unavailable'
  return <Rows title="Память Codex в процессах">
    <Row label={state ? titles[current] : 'Проверяем вход…'} hint={state && hints[current]}>
      <div className="memory-actions">
        {current === 'signedOut' &&
          <Button disabled={busy} onClick={() => void act('login')}><ExternalLink size={17} aria-hidden />Войти для процессов</Button>}
        {(current === 'ready' || current === 'pending' || current === 'otherAccount' || current === 'otherMemory') &&
          <Button disabled={busy} onClick={() => void act('logout')}><X size={17} aria-hidden />
            {current === 'pending' ? 'Отменить вход' : 'Выйти'}</Button>}
        {state && current !== 'unavailable' && <Button disabled={busy} onClick={() => void act('reset')}>
          <Trash2 size={17} aria-hidden />Сбросить память процессов</Button>}
      </div>
    </Row>
    <p className="preference-caption">Это память самого Codex, отдельная от чата. Её можно выключить у каждого процесса. Процессы запоминают и то, что пришло извне: письма, ошибки, логи. Тестовые прогоны ничего не запоминают.</p>
    {failed && <Notice kind="error">Не удалось выполнить действие с памятью процессов. Повторите попытку.</Notice>}
  </Rows>
}
