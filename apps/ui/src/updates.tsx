import { useEffect, useState } from 'react'
import { Button } from '@flow/design-system'
import type { FlowApi, SettingsValues, UpdateFailure, UpdatesStatus } from '@flow/shared'
import { Download, ExternalLink, RefreshCw } from './icons'
import { Markdown } from './markdown'
import './updates.css'

type Values = Pick<SettingsValues, 'updateChannel' | 'updateCheck' | 'updateDownload'>

const failures: Record<UpdateFailure, string> = {
  offline: 'GitHub не ответил. Проверьте подключение к интернету.',
  access: 'Список версий на GitHub недоступен. Возможно, репозиторий закрыт.',
  limit: 'GitHub просит подождать. Повторите проверку через час.',
  answer: 'GitHub ответил не так, как ожидалось. Откройте страницу версий.',
  damaged: 'Файл отличается от опубликованного, поэтому удалён. Скачайте его ещё раз.',
  disk: 'Не удалось сохранить файл. Проверьте свободное место на диске.',
}
export const releaseName = ({ version, build }: { version: string; build: number | null }) => version + (build ? ' · сборка ' + build : '')

/** What the core knows about new versions; it changes by itself while the application runs. */
export function useUpdates() {
  const [status, setStatus] = useState<UpdatesStatus>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let active = true
    let told = false
    const stop = api.on('updates.changed', next => { told = true; setStatus(next) })
    api.updates.status().then(next => { if (active && !told) setStatus(next) }, () => {})
    return () => { active = false; stop() }
  }, [])
  return status
}

export function updateSummary(status: UpdatesStatus) {
  if (!status.configured) return 'Проверка работает в установленном приложении.'
  if (status.state === 'checking') return 'Проверяем версии на GitHub…'
  if (status.failure) return failures[status.failure]
  if (!status.latest) return status.checkedAt ? 'Установлена последняя версия.' : 'Проверка ещё не выполнялась.'
  if (status.state === 'ready') return 'Файл скачан, контрольная сумма совпала с GitHub.'
  if (status.state === 'downloading') return 'Скачиваем с GitHub: ' + Math.floor((status.progress ?? 0) * 100) + '\u00a0%'
  return status.latest.size ? 'Размер ' + Math.round(status.latest.size / 1_000_000) + '\u00a0МБ' : 'Для этого компьютера файла нет. Подробности на странице версии.'
}

export function UpdateSettings({ api, values, busy, save }: { api: Pick<FlowApi, 'updates'>; values: Values; busy: boolean; save: (patch: Values) => void }) {
  const status = useUpdates()
  const [failed, setFailed] = useState(false)
  const act = async (action: () => Promise<unknown>) => {
    setFailed(false)
    try { await action() } catch { setFailed(true) }
  }
  const latest = status?.latest
  return <>
    <section className="update-card" data-new={latest ? true : undefined} aria-label="Версия приложения">
      <div>
        <h3>{latest ? 'Доступна версия ' + releaseName(latest) : 'Поток ' + (status ? releaseName(status) : '')}</h3>
        <p role="status">{status ? updateSummary(status) : 'Получаем сведения о версии…'}</p>
        {latest && status && <small>Установлена {releaseName(status)}</small>}
        {!latest && status?.checkedAt && <small>Проверено {new Date(status.checkedAt).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })}</small>}
      </div>
      {status?.state === 'downloading' && <progress aria-label="Скачивание новой версии" value={status.progress ?? 0} max={1} />}
      <div className="update-actions">
        {status?.state === 'ready' && <Button variant="primary" onClick={() => void act(() => api.updates.install())}>Установить</Button>}
        {latest?.size && status?.state === 'idle' && <Button variant="primary" onClick={() => void act(() => api.updates.download())}><Download size={18} />Скачать</Button>}
        {status?.state === 'downloading' && <Button onClick={() => void act(() => api.updates.cancel())}>Остановить</Button>}
        <Button variant={latest ? 'text' : 'secondary'} disabled={!status?.configured || status.state === 'checking' || status.state === 'downloading'}
          onClick={() => void act(() => api.updates.check())}><RefreshCw size={18} />Проверить обновления</Button>
        {status?.configured && <Button variant="text" onClick={() => void act(() => api.updates.openPage())}><ExternalLink size={18} />Страница на GitHub</Button>}
      </div>
      {failed && <p role="alert">Не удалось выполнить действие. Повторите попытку.</p>}
      {latest?.notes && <details><summary>Что в этой версии</summary><Markdown text={latest.notes} /></details>}
    </section>
    <label className="preference-row">
      <span>Проверять автоматически<small>При запуске и каждые 6 часов, на GitHub.</small></span>
      <input className="flow-switch" type="checkbox" role="switch" checked={values.updateCheck !== false} disabled={busy}
        onChange={event => save({ updateCheck: event.target.checked })} />
    </label>
    <label className="preference-row">
      <span>Скачивать новую версию заранее<small>Установка начнётся только после вашего согласия.</small></span>
      <input className="flow-switch" type="checkbox" role="switch" checked={values.updateDownload !== false} disabled={busy || values.updateCheck === false}
        onChange={event => save({ updateDownload: event.target.checked })} />
    </label>
    <label className="preference-row">
      <span>Предлагать пробные сборки<small>Они выходят раньше основных версий.</small></span>
      <input className="flow-switch" type="checkbox" role="switch" checked={values.updateChannel !== 'stable'} disabled={busy}
        onChange={event => save({ updateChannel: event.target.checked ? 'pilot' : 'stable' })} />
    </label>
  </>
}
