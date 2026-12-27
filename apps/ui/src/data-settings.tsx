import { useEffect, useState } from 'react'
import { Button, Option, Select, Switch } from '@flow/design-system'
import { runsForever, standardLimits, type StorageSummary, type WatchLimits } from '@flow/shared'
import type { SettingProps } from './profile-settings'
import { RecoverySettings } from './recovery-settings'
import { ImportSettings, refusals } from './import-settings'
import { Database, Trash2 } from './icons'

function numbers(options: number[], value: number, unit = '') {
  return [...new Set([...options, value])].sort((a, b) => a - b).map(option =>
    <Option value={option} key={option}>{option}{unit}</Option>)
}

export function ObservationSettings({ busy, value, system, change }: SettingProps) {
  const limits = value.watchLimits ?? standardLimits
  const patch = (update: Partial<WatchLimits>) => void change('watches', { watchLimits: { ...limits, ...update } })
  if (!system) return null
  return <>
    <label className="preference-row">
      <span>Интервал наблюдений<small>Опрос источников будет идти не чаще выбранного интервала.</small></span>
      <Select aria-label="Интервал наблюдений" disabled={busy} value={limits.minutes}
        onChange={next => patch({ minutes: Number(next) })}>{numbers([1, 2, 3, 4, 5], limits.minutes, ' мин.')}</Select>
    </label>
    <label className="preference-row">
      <span>Лимит наблюдений<small>При снижении лимита текущие наблюдения сохранятся.</small></span>
      <Select aria-label="Лимит наблюдений" disabled={busy} value={limits.maximum}
        onChange={next => patch({ maximum: Number(next) })}>{numbers([1, 5, 10, 25, 50, 100, 250, 500], limits.maximum)}</Select>
    </label>
    <label className="preference-row">
      <span>Срок по умолчанию<small>Для новых наблюдений без заданной даты.</small></span>
      <Select aria-label="Срок по умолчанию" disabled={busy} value={limits.days}
        onChange={next => patch({ days: Number(next) })}>{numbers([1, 3, 7, 14, 30, 90, 365], limits.days, ' дн.')}</Select>
    </label>
    <Switch label="Проверка смысла ответа" hint="Разрешить проверку в отдельном треде Codex без памяти только после точного совпадения."
      disabled={busy} checked={limits.semantic} onChange={semantic => patch({ semantic })} />
    <label className="preference-row"><span>Куда уведомлять<small>Для всплывающих уведомлений включите их в группе «Общие».</small></span>
      <Select aria-label="Куда уведомлять" disabled={busy} value={limits.location}
        onChange={next => patch({ location: next === 'both' ? 'both' : 'inbox' })}>
        <Option value="inbox">Во «Входящие»</Option><Option value="both">Карточка и уведомление</Option>
      </Select>
    </label>
  </>
}

export function DataSettings({ api, busy, change, value, system }: SettingProps) {
  const [info, show] = useState<StorageSummary>()
  const [pending, set] = useState(false)
  const [error, fail] = useState('')
  const [note, tell] = useState('')
  const [attempt, refresh] = useState(0)
  useEffect(() => {
    let live = true
    api.settings.storage().then(data => { if (live) show(data) }, () => { if (live) fail('Не удалось прочитать сведения о хранении. Откройте раздел ещё раз.') })
    return () => { live = false }
  }, [api, attempt])
  async function run(action: 'backup' | 'reset' | 'export') {
    if (busy || pending) return
    set(true); tell(''); fail('')
    try {
      if (action === 'export') {
        const saved = await api.settings.export()
        if (typeof saved === 'string') tell('Сохранено в папке «Потока» · ' + saved)
        else fail(refusals[saved.refused])
      } else if (action === 'backup') {
        const path = await api.settings.backup()
        tell('Копия проверена · ' + path)
        refresh(count => count + 1)
      } else {
        const result = await api.settings.reset()
        tell(result.confirmed ? 'Состояние будет сброшено при закрытии. Копия · ' + result.backup : 'Сброс отменён')
      }
    } catch { fail('Не удалось завершить операцию. Проверьте доступ к папке «Потока» и повторите.') }
    finally { set(false) }
  }
  const locked = busy || pending
  return <>
    {/* The copies of the person's repositories are bound to their folder, so only the training profile moves them. */}
    {system?.simulated &&
      <label className="preference-row"><span>Рабочая папка прогонов<small>Для новых рабочих копий в папке «Потока».</small></span>
        <Select disabled={locked} aria-label="Рабочая папка прогонов" value={value.workspace}
          onChange={next => void change('data', { workspace: next === 'workspace-alt' ? 'workspace-alt' : 'workspace' })}>
          <Option value="workspace">workspace/</Option><Option value="workspace-alt">workspace-alt/</Option>
        </Select>
      </label>}
    <label className="preference-row"><span>Хранение истории прогонов<small>Когда срок пройдёт, прогон исчезнет из списка вместе с отчётами шагов и снимками. Решения и статистика останутся. Старые прогоны убираем при запуске «Потока» и раз в день.</small></span>
      <Select disabled={locked} aria-label="Хранение истории прогонов" value={value.runRetentionDays}
        onChange={next => void change('data', { runRetentionDays: Number(next) })}>
        {[...new Set([1, 7, 14, 30, 60, 90, 180, 365, runsForever, value.runRetentionDays ?? runsForever])].sort((a, b) => a - b).map(days =>
          <Option value={days} key={days}>{days === runsForever ? 'Без срока' : days + ' дн.'}</Option>)}
      </Select>
    </label>
    <h3>Перенос настроек</h3>
    <div className="preference-row">
      <span>flow.export.toml<small>Настройки, права и правила одним файлом в папке «Потока». Пароли, согласие на серверы, заметки и история в него не попадают.</small></span>
      <Button variant="tonal" disabled={locked} onClick={() => void run('export')}>Экспорт всех настроек</Button>
    </div>
    <ImportSettings api={api} disabled={locked} refresh={() => { tell(''); refresh(count => count + 1) }} />
    <h3>Резервное копирование</h3>
    <div className="preference-row">
      <span>Настройки flow.db<small>{!info?.lastBackup ? 'Копии сохраняются в backups/.' :
        'Последняя копия · ' + new Date(info.lastBackup).toLocaleString('ru-RU') + ' · Всего ' + info.backups}</small></span>
      <Button disabled={locked} variant="tonal" onClick={() => void run('backup')}><Database size={17} />Создать копию</Button>
    </div>
    <RecoverySettings key={attempt} api={api} disabled={locked} />
    {info?.resetAvailable && <div className="preference-note">
      <strong>Сброс состояния</strong>
      <p>Удалим чаты, прогоны, карточки «Входящих», журнал решений, статистику и память Codex. Настройки, заметки, процессы, серверы MCP, ветки репозиториев и журналы останутся. Перед сбросом спросим ещё раз, сделаем копию настроек и закроем приложение.</p>
      <Button className="reset-state" disabled={locked} variant="text"
        onClick={() => void run('reset')}><Trash2 size={17} />Сбросить состояние</Button>
    </div>}
    {pending && <p role="status">Выполняем операцию…</p>}
    {error && <p role="alert">{error}</p>}
    {note && <p role="status" className="storage-result">{note}</p>}
  </>
}
