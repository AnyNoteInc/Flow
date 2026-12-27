import { useEffect, useState } from 'react'
import { Button, Notice, Option, Row, Select } from '@flow/design-system'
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
  if (!data?.available && !error) return null
  return <>
    {data && <Row label="Вернуть настройки из копии" hint={selected ? 'Права, доступы, подключения и расписания останутся как сейчас. «Поток» закроется.' : 'Сначала создайте копию.'}>
      {selected && <div className="recovery-settings">
        <Select aria-label="Копия настроек" value={file} disabled={disabled || busy} onChange={next => select(next)}>
          {data.entries.map(item => <Option key={item.path} value={item.path}>{new Date(item.createdAt).toLocaleString('ru-RU')} · {label(item.path)}</Option>)}
        </Select>
        <Button variant="tonal" disabled={busy || disabled} onClick={() => void restore()}>Восстановить из копии</Button>
      </div>}
    </Row>}
    {error && <Notice kind="error">Копия повреждена или принадлежит другому профилю. Выберите другую.</Notice>}
    {message && <Notice>{message}</Notice>}
  </>
}

export function RecoverySettings({ api, disabled }: { api: FlowApi; disabled: boolean }) {
  const generation = useOwnerGeneration()
  return generation === undefined ? null : <Copies key={generation} api={api} disabled={disabled} generation={generation} />
}
