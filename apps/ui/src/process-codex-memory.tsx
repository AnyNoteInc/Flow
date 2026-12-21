import { useEffect, useState } from 'react'
import { ExternalLink, Trash2, X } from './icons'
import { Button, Chip } from '@flow/design-system'
import type { ProcessMemoryAccount } from '@flow/shared'

const titles: Record<ProcessMemoryAccount, string> = {
  ready: 'Вход выполнен', signedOut: 'Нужен вход', pending: 'Ждём вход в браузере',
  otherAccount: 'Другой аккаунт', otherMemory: 'Чужая память', unavailable: 'Недоступна',
}
const hints: Record<ProcessMemoryAccount, string> = {
  ready: 'Прогоны процессов с включённой памятью используют и пополняют её.',
  signedOut: 'Codex хранит вход отдельно для каждого профиля. Войдите тем же аккаунтом ChatGPT, что и в чате. До входа прогоны работают без памяти.',
  pending: 'Завершите вход на открывшейся странице ChatGPT.',
  otherAccount: 'Профиль процессов вошёл под другим аккаунтом, поэтому прогоны работают без памяти. Выйдите и войдите тем же аккаунтом, что и в чате.',
  otherMemory: 'Эту память накопили прогоны под другим аккаунтом, поэтому сейчас они работают без памяти. Сбросьте память процессов, чтобы начать свою.',
  unavailable: 'Доступна после входа через ChatGPT в рабочем режиме. Тестовый профиль работает без памяти процессов.',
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
  return <section className="process-codex-memory" aria-label="Память Codex в процессах">
    <h3>Память Codex в процессах</h3>
    <p>Прогоны процессов запоминают в отдельном профиле Codex и не смешиваются с чатом. У каждого процесса есть переключатель
      «Память Codex в прогонах», по умолчанию он включён. Тестовые прогоны работают без памяти. Процессы запоминают и прогоны с
      внешними данными: письмами, ошибками и логами.</p>
    <div className="preference-row">
      <span>Профиль процессов<small>{state ? hints[current] : 'Проверяем вход…'}</small></span>
      <Chip>{state ? titles[current] : 'Проверяем'}</Chip>
    </div>
    <div className="memory-actions">
      {current === 'signedOut' &&
        <Button disabled={busy} onClick={() => void act('login')}><ExternalLink size={17} aria-hidden />Войти для процессов</Button>}
      {(current === 'ready' || current === 'pending' || current === 'otherAccount' || current === 'otherMemory') &&
        <Button disabled={busy} onClick={() => void act('logout')}><X size={17} aria-hidden />
          {current === 'pending' ? 'Отменить вход' : 'Выйти из профиля процессов'}</Button>}
      <Button disabled={busy || current === 'unavailable'} onClick={() => void act('reset')}>
        <Trash2 size={17} aria-hidden />Сбросить память процессов</Button>
    </div>
    {failed && <p role="alert">Не удалось выполнить действие с памятью процессов. Повторите попытку.</p>}
  </section>
}
