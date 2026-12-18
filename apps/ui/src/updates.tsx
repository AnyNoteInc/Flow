import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from '@flow/design-system'
import type { FlowApi, UpdatesStatus } from '@flow/shared'

interface Props {
  api: FlowApi
  busy: boolean
  save: (channel: UpdatesStatus['channel']) => void
}

export function UpdateSettings({ api, save, busy }: Props) {
  const [info, setInfo] = useState<UpdatesStatus>()
  const [check, setCheck] = useState<'idle' | 'busy' | 'done' | 'error'>('idle')
  useEffect(() => {
    let active = true
    api.updates.status().then(result => {
      if (active) setInfo(result)
    }, () => { if (active) setCheck('error') })
    return () => { active = false }
  }, [api])
  async function refresh() {
    setCheck('busy')
    try {
      setInfo(await api.updates.check())
      setCheck('done')
    } catch { setCheck('error') }
  }
  return <>
    <label className="preference-row">
      <span>Канал обновлений<small>В пилотном канале новые версии появляются до проверки командой. В стабильном доступны проверенные версии.</small></span>
      <select aria-label="Канал обновлений" disabled={busy || !info || check === 'busy'} value={info?.channel ?? 'pilot'}
        onChange={event => save(event.target.value === 'stable' ? 'stable' : 'pilot')}>
        <option value="pilot">Пилот</option>
        <option value="stable">Стабильный</option>
      </select>
    </label>
    <div className="preference-row">
      <span>Поток {info?.version}
        <small role="status">{check === 'error' ? 'Не удалось проверить обновления.' :
          !info ? 'Получаем сведения о версии…' :
          !info.configured ? 'Для этой сборки сервер обновлений не задан.' :
          check === 'done' ? info.availableVersion ? 'Доступна версия ' + info.availableVersion : 'Установлена последняя версия.' :
          'Проверка версии не скачивает установщик.'}</small>
      </span>
      <Button className="update-button" disabled={!info?.configured || busy || check === 'busy'} onClick={() => void refresh()}>
        <RefreshCw size={16} aria-hidden />{check === 'busy' ? 'Проверяем…' : 'Проверить обновления'}
      </Button>
    </div>
  </>
}
