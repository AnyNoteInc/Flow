import { useEffect, useRef, useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import type { FlowApi, ImportChoice, ImportGroup, ImportPreview } from '@flow/shared'
import { useOwnerGeneration } from './owner'

const titles: Record<ImportGroup, string> = {
  general: 'Общие настройки', codex: 'Codex и модели', memory: 'Память чатов', processes: 'Память процессов',
  data: 'Данные и журналы', watches: 'Наблюдения', updates: 'Обновления', permissions: 'Права',
  repos: 'Репозитории', connections: 'Подключения', rules: 'Правила', schedules: 'Расписания',
}
interface Props { api: FlowApi; disabled: boolean; refresh(): void }

function Review({ api, disabled, generation, refresh }: Props & { generation: number }) {
  const [preview, setPreview] = useState<ImportPreview>()
  const [busy, lock] = useState(false)
  const [status, tell] = useState('')
  const [error, fail] = useState('')
  const current = useRef<ImportChoice | undefined>(undefined)
  const active = useRef(false)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      if (current.current) void api.settings.cancelImport(current.current).catch(() => {})
      current.current = undefined
    }
  }, [api])
  async function run(action: 'preview' | 'cancel' | 'apply') {
    if (busy || disabled) return
    lock(true)
    fail('')
    tell('')
    try {
      if (action === 'preview') {
        const data = await api.settings.import('flow.export.toml')
        const choice = { generation, id: data.id, digest: data.digest }
        if (!active.current) { await api.settings.cancelImport(choice); return }
        current.current = choice
        setPreview(data)
      } else if (current.current) {
        if (action === 'cancel') {
          await api.settings.cancelImport(current.current)
          tell('Импорт отменён')
        } else {
          const report = await api.settings.applyImport(current.current)
          if (!report.confirmed) tell('Импорт отменён')
          else {
            tell('Настройки перенесены. Копия до импорта · ' + report.backup +
              (report.refreshRequired ? '. Перезапустите «Поток» для обновления настроек.' : ''))
            refresh()
          }
        }
      }
    } catch {
      fail(action === 'preview' ? 'Проверьте наличие flow.export.toml, версию формата и значения настроек.' :
        'Импорт остановлен. Проверьте файл, права и актуальность версии, затем снова откройте сравнение.')
    } finally {
      if (action !== 'preview') { current.current = undefined; setPreview(undefined) }
      lock(false)
    }
  }
  return <section className="import-settings" aria-label="Импорт настроек">
    {!preview ? <div className="preference-row">
      <span>Импорт из файла<small>Поместите flow.export.toml в папку «Потока». Сначала сравните обе версии.</small></span>
      <Button disabled={disabled || busy} variant="tonal" onClick={() => void run('preview')}>Сравнить настройки</Button>
    </div> : <>
      <header><h3>Сравнение настроек</h3>
        <Chip>Формат {preview.format} · {preview.digest.slice(0, 12)}</Chip>
      </header>
      <p>Отсутствующие разделы и локальные пути сохранятся. Доверие к серверам и коду нужно подтвердить на этом устройстве. Запуск и публикация процессов не выполняются.</p>
      {preview.warnings.length > 0 && <ul className="import-dependencies">{preview.warnings.map(note => <li key={note}>{note}</li>)}</ul>}
      {preview.changes.length ? <div className="import-diff">
        {[...new Set(preview.changes.map(row => row.group))].map(group =>
          <section key={group}><h4>{titles[group]}</h4>
            {preview.changes.filter(row => row.group === group).map((row, index) =>
              <div key={index} className="import-change">
                <strong>{row.label} {row.attention !== 'normal' &&
                  <Chip>{row.attention === 'perimeter' ? 'Периметр' : 'Доступ'}</Chip>}</strong>
                <span><del>{row.before}</del> → <b>{row.after}</b></span>
              </div>)}
          </section>)}
      </div> : <p>Нет доступных изменений.</p>}
      <p>Сравнение действительно до {new Date(preview.expiresAt).toLocaleTimeString('ru-RU')}. До применения «Поток» проверит резервную копию.</p>
      <div className="import-controls">
        <Button disabled={busy || disabled} onClick={() => void run('cancel')}>Отмена</Button>
        <Button variant="primary" disabled={busy || disabled || !preview.changes.length} onClick={() => void run('apply')}>Подтвердить импорт</Button>
      </div>
    </>}
    {busy && <p role="status">Проверяем настройки…</p>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}

export function ImportSettings(props: Props) {
  const generation = useOwnerGeneration()
  return generation === undefined ? <p>Для переноса нужен учебный профиль.</p> :
    <Review {...props} generation={generation} key={generation} />
}
