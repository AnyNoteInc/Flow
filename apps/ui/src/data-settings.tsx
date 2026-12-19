import { useEffect, useState } from 'react'
import { Button } from '@flow/design-system'
import { standardLimits, type StorageSummary, type WatchLimits } from '@flow/shared'
import { Switch, type SettingProps } from './profile-settings'
import { RecoverySettings } from './recovery-settings'
import { ImportSettings } from './import-settings'
import { Database, Trash2 } from './icons'

function numbers(options: number[], value: number, unit = '') {
  return [...new Set([...options, value])].sort((a, b) => a - b).map(option =>
    <option value={option} key={option}>{option}{unit}</option>)
}

export function ObservationSettings({ busy, value, system, change }: SettingProps) {
  const limits = value.watchLimits ?? standardLimits
  const patch = (update: Partial<WatchLimits>) => void change('watches', { watchLimits: { ...limits, ...update } })
  if (!system?.simulated) return <p>Для настройки нужен тестовый профиль.</p>
  return <>
    <label className="preference-row">
      <span>Интервал наблюдений<small>Опрос источников будет идти не чаще выбранного интервала.</small></span>
      <select aria-label="Интервал наблюдений" disabled={busy} value={limits.minutes}
        onChange={e => patch({ minutes: Number(e.target.value) })}>{numbers([1, 2, 3, 4, 5], limits.minutes, ' мин.')}</select>
    </label>
    <label className="preference-row">
      <span>Лимит наблюдений<small>При снижении лимита текущие наблюдения сохранятся.</small></span>
      <select aria-label="Лимит наблюдений" disabled={busy} value={limits.maximum}
        onChange={e => patch({ maximum: Number(e.target.value) })}>{numbers([1, 5, 10, 25, 50, 100, 250, 500], limits.maximum)}</select>
    </label>
    <label className="preference-row">
      <span>Срок по умолчанию<small>Для новых наблюдений без заданной даты.</small></span>
      <select aria-label="Срок по умолчанию" disabled={busy} value={limits.days}
        onChange={e => patch({ days: Number(e.target.value) })}>{numbers([1, 3, 7, 14, 30, 90, 365], limits.days, ' дн.')}</select>
    </label>
    <Switch label="Проверка смысла ответа" hint="Разрешить проверку в отдельном треде Codex без памяти только после точного совпадения."
      disabled={busy} checked={limits.semantic} onChange={semantic => patch({ semantic })} />
    <label className="preference-row"><span>Куда уведомлять<small>Для всплывающих уведомлений включите их в группе «Общие».</small></span>
      <select aria-label="Куда уведомлять" disabled={busy} value={limits.location}
        onChange={e => patch({ location: e.target.value === 'both' ? 'both' : 'inbox' })}>
        <option value="inbox">Во «Входящие»</option><option value="both">Карточка и уведомление</option>
      </select>
    </label>
  </>
}

export function DataSettings({ api, busy, change, value, system }: SettingProps) {
  const [info, show] = useState<StorageSummary>()
  const [pending, set] = useState(false)
  const [error, fail] = useState(false)
  const [note, tell] = useState('')
  const [attempt, refresh] = useState(0)
  useEffect(() => {
    let live = true
    api.settings.storage().then(data => { if (live) show(data) }, () => { if (live) fail(true) })
    return () => { live = false }
  }, [api, attempt])
  async function run(action: 'backup' | 'reset' | 'export') {
    if (busy || pending) return
    set(true); tell(''); fail(false)
    try {
      if (action === 'export') {
        const saved = await api.settings.export()
        tell('Сохранено в папке «Потока» · ' + saved)
      } else if (action === 'backup') {
        const path = await api.settings.backup()
        tell('Копия проверена · ' + path)
        refresh(count => count + 1)
      } else {
        const result = await api.settings.reset()
        tell(result.confirmed ? 'Состояние будет сброшено при закрытии. Копия · ' + result.backup : 'Сброс отменён')
      }
    } catch { fail(true) }
    finally { set(false) }
  }
  const locked = busy || pending || !system?.simulated
  return <>
    <label className="preference-row"><span>Рабочая папка прогонов<small>Для новых рабочих копий в папке «Потока».</small></span>
      <select disabled={locked} aria-label="Рабочая папка прогонов" value={value.workspace}
        onChange={e => void change('data', { workspace: e.target.value === 'workspace-alt' ? 'workspace-alt' : 'workspace' })}>
        <option value="workspace">workspace/</option><option value="workspace-alt">workspace-alt/</option>
      </select>
    </label>
    <label className="preference-row"><span>Хранение истории прогонов<small>Скрываем завершённые прогоны, удаляем сводки шагов и проверенные снимки. Решения, события и статистика сохраняются.</small></span>
      <select disabled={locked} aria-label="Хранение истории прогонов" value={value.runRetentionDays}
        onChange={e => void change('data', { runRetentionDays: Number(e.target.value) })}>
        {numbers([1, 7, 14, 30, 60, 90, 180, 365], value.runRetentionDays ?? 30, ' дн.')}
      </select>
    </label>
    <h3>Перенос настроек</h3>
    <div className="preference-row">
      <span>flow.export.toml<small>Снимок в папке «Потока». Включает настройки, проекты, права и ссылки на подключения. Пароли, доверие, тексты заметок и история остаются на этом устройстве.</small></span>
      <Button variant="tonal" disabled={locked} onClick={() => void run('export')}>Экспорт всех настроек</Button>
    </div>
    <ImportSettings api={api} disabled={locked} refresh={() => { tell(''); refresh(count => count + 1) }} />
    <h3>Резервное копирование</h3>
    <div className="preference-row">
      <span>Настройки flow.db<small>{!info?.lastBackup ? 'Копии сохраняются в backups/.' :
        'Последняя копия · ' + new Date(info.lastBackup).toLocaleString('ru-RU') + ' · Всего ' + info.backups}</small></span>
      <Button disabled={busy || pending} variant="tonal" onClick={() => void run('backup')}><Database size={17} />Создать копию</Button>
    </div>
    <RecoverySettings key={attempt} api={api} disabled={busy || pending} />
    <div className="preference-note">
      <strong>Сброс временного состояния</strong>
      <p>{info?.resetAvailable ? 'После подтверждения проверим копию настроек и закроем приложение. Удалятся прогоны, чаты, переписка, квитанции, учебная почта, память Codex, кандидаты и статистика использования. Учебный Telegram потребуется подключить заново. Заметки Markdown, настройки, файлы процессов и журналы сохранятся.' :
        'Сброс доступен только в отдельном временном тестовом профиле.'}</p>
      <Button className="reset-state" disabled={!info?.resetAvailable || busy || pending} variant="text"
        onClick={() => void run('reset')}><Trash2 size={17} />Сбросить состояние</Button>
    </div>
    {pending && <p role="status">Выполняем операцию…</p>}
    {error && <p role="alert">Не удалось завершить операцию. Проверьте профиль и доступ к файлам.</p>}
    {note && <p role="status" className="storage-result">{note}</p>}
    <p className="preference-caption">Для переноса одной группы используйте отдельный экспорт ниже.</p>
  </>
}
