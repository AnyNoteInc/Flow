import { useEffect, useState } from 'react'
import { Button, Notice, Option, Row, Rows, Select, Switch } from '@flow/design-system'
import { runsForever, standardLimits, type StorageSummary, type WatchLimits } from '@flow/shared'
import type { SettingProps } from './profile-settings'
import { sections } from './setting-groups'
import { RecoverySettings } from './recovery-settings'
import { ImportSettings, refusals } from './import-settings'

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
  const [what, pick] = useState('')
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
        const group = sections.find(item => item.id === what)
        const saved = await (group ? api.settings.exportGroup(group.id) : api.settings.export())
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
    <label className="preference-row"><span>Хранение истории прогонов<small>Потом прогон исчезнет вместе с отчётами и снимками. Решения и статистика останутся.</small></span>
      <Select disabled={locked} aria-label="Хранение истории прогонов" value={value.runRetentionDays}
        onChange={next => void change('data', { runRetentionDays: Number(next) })}>
        {[...new Set([1, 7, 14, 30, 60, 90, 180, 365, runsForever, value.runRetentionDays ?? runsForever])].sort((a, b) => a - b).map(days =>
          <Option value={days} key={days}>{days === runsForever ? 'Без срока' : days + ' дн.'}</Option>)}
      </Select>
    </label>
    <Rows title="Перенос на другой компьютер">
      <Row label="Экспорт в файл" hint="Без паролей, заметок, истории и согласия на серверы.">
        <Select aria-label="Что экспортировать" disabled={locked} value={what} onChange={pick}>
          <Option value="">Все настройки</Option>
          {sections.map(({ id, title }) => <Option key={id} value={id}>{title}</Option>)}
        </Select>
        <Button variant="tonal" disabled={locked} onClick={() => void run('export')}>Экспортировать</Button>
      </Row>
      <ImportSettings api={api} disabled={locked} refresh={() => { tell(''); refresh(count => count + 1) }} />
    </Rows>
    <Rows title="Копии">
      <Row label="Копия настроек" hint={info?.lastBackup ? 'Последняя копия · ' + new Date(info.lastBackup).toLocaleString('ru-RU') : 'Копий пока нет.'}>
        <Button disabled={locked} variant="tonal" onClick={() => void run('backup')}>Создать копию</Button>
      </Row>
      <RecoverySettings key={attempt} api={api} disabled={locked} />
    </Rows>
    {info?.resetAvailable && <Rows title="Начать заново">
      <Row label="Сброс состояния" hint="Удалим чаты, прогоны, «Входящие», статистику и память Codex. Настройки, заметки, процессы и серверы останутся. Перед сбросом спросим ещё раз и сделаем копию.">
        <Button className="reset-state" disabled={locked} variant="text" onClick={() => void run('reset')}>Сбросить состояние</Button>
      </Row>
    </Rows>}
    {pending && <p role="status">Выполняем операцию…</p>}
    {error && <Notice kind="error">{error}</Notice>}
    {note && <Notice>{note}</Notice>}
  </>
}
