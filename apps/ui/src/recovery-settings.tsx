import { useEffect, useState } from 'react'
import { Button, Option, Select } from '@flow/design-system'
import type { BackupList, FlowApi } from '@flow/shared'
import { useOwnerGeneration } from './owner'

function label(path: string) {
  if (path.startsWith('backups/flow-')) return 'Ежедневная'
  if (path.startsWith('backups/before-import-')) return 'До импорта'
  if (path.startsWith('backups/before-reset-')) return 'До сброса'
  return path.startsWith('backups/before-restore-') ? 'До восстановления' : 'Ручная'
}

function Copies({ api, generation, disabled }: { api: FlowApi; generation: number; disabled: boolean }) {
  const [data, show] = useState<BackupList>()
  const [file, select] = useState('')
  const [message, tell] = useState('')
  const [busy, lock] = useState(false)
  const [error, fail] = useState(false)
  useEffect(() => {
    let current = true
    void api.settings.backups({ generation }).then(result => {
      if (current) { show(result); select(result.entries[0]?.path ?? '') }
    }, () => { if (current) fail(true) })
    return () => { current = false }
  }, [api, generation])
  const selected = data?.entries.find(item => item.path === file)
  async function restore() {
    if (!selected || disabled || busy) return
    lock(true); fail(false); tell('')
    try {
      const { path, digest } = selected
      const result = await api.settings.restore({ generation, ref: { path, digest } })
      tell(result.confirmed ? 'Настройки будут восстановлены при закрытии. Текущая копия · ' + result.backup : 'Восстановление отменено')
      if (!result.confirmed) lock(false)
    } catch { fail(true); lock(false) }
  }
  return <div className="preference-note recovery-settings">
    <strong>Восстановление при закрытии</strong>
    {data && <p>Храним последние {data.daily} ежедневных копий. Ручные копии и снимки перед изменениями хранятся отдельно.</p>}
    {data?.available ? <>
      <p>Показываем только проверенные копии профиля. Права, доверие, настройки памяти, подключения, наблюдения, правила и расписания сохранятся. Изменившиеся проекты потребуют проверки.</p>
      {selected ? <>
        <label>Копия настроек
          <Select aria-label="Копия настроек" value={file} disabled={disabled || busy} onChange={next => select(next)}>
            {data.entries.map(item => <Option key={item.path} value={item.path}>{label(item.path)} · {new Date(item.createdAt).toLocaleString('ru-RU')} · {item.digest.slice(0, 8)}</Option>)}
          </Select>
        </label>
        <small>{selected.path}</small>
        <Button disabled={busy || disabled} onClick={() => void restore()}>Восстановить из копии</Button>
      </> : <p>Нет проверенных копий. Создайте первую кнопкой выше.</p>}
    </> : data && <p>Восстановление доступно в отдельном временном учебном профиле.</p>}
    {error && <p role="alert">Не удалось подтвердить копию. Проверьте целостность файла и профиль.</p>}
    {message && <p role="status">{message}</p>}
  </div>
}

export function RecoverySettings({ api, disabled }: { api: FlowApi; disabled: boolean }) {
  const generation = useOwnerGeneration()
  return <>
    <p className="preference-caption">Копия flow.db содержит настройки на момент сохранения. Для переноса заметок скопируйте и папку memory/ с файлами Markdown. Секреты нужно указать заново.</p>
    {generation !== undefined && <Copies key={generation} api={api} disabled={disabled} generation={generation} />}
  </>
}
