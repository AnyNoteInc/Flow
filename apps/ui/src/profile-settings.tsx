import { useEffect, useState } from 'react'
import { Button, Option, Select } from '@flow/design-system'
import {
  agentRoles, defaultPresets, instructionPresets, requestedModel, shortcutDefaults, shortcutKeys,
  type AgentRole, type AuthStatus, type CodexModels, type FlowApi, type LoginItemState, type PreviewResult, type RequestArgs, type RolePreset,
  type SettingsValues, type SystemPreview, type SystemSettings,
} from '@flow/shared'
import { roleNames } from './setting-groups'

export type SettingProps = {
  value: SettingsValues
  api: FlowApi
  busy: boolean
  change: (...args: RequestArgs<'settings.set'>) => Promise<void>
  system?: SystemSettings
  account?: AuthStatus
}

export function Switch({ label, hint, checked, disabled, onChange }: {
  label: string; hint: string; checked?: boolean; disabled?: boolean; onChange: (value: boolean) => void
}) {
  return <label className="preference-row">
    <span>{label}<small>{hint}</small></span>
    <input className="flow-switch" type="checkbox" role="switch" aria-label={label} disabled={disabled}
      checked={checked === true} onChange={event => onChange(event.target.checked)} />
  </label>
}

// S6-04: what the system did with the login item, in the switch's hint.
const loginHints: Record<LoginItemState, string> = {
  enabled: 'Открывать «Поток» при входе в систему.',
  approval: 'Разрешите «Поток» в Системные настройки → Основные → Объекты входа.',
  off: 'Открывать «Поток» при входе в систему.',
  failed: 'Система не включила автозапуск. Попробуйте ещё раз или добавьте «Поток» в объекты входа вручную.',
  unavailable: 'Открывать «Поток» при входе в систему. В этой сборке автозапуск не меняет настройки компьютера.',
}
const previews: Record<PreviewResult, string> = {
  notify: 'Тестовое уведомление доставлено', start: 'Поток откроется после входа', tray: 'Поток продолжит работу в трее',
  quit: 'Приложение завершит работу', none: 'Действие отключено',
}
export function GeneralSettings({ value, busy, change, system, api }: SettingProps) {
  const [result, show] = useState<string>()
  useEffect(() => show(undefined), [value])
  const shortcuts = value.shortcuts ?? shortcutDefaults
  const os = system?.simulated
  const modifier = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl + '
  async function preview(action: SystemPreview) {
    try { show(previews[await api.settings.preview(action)]) }
    catch { show('Не удалось проверить действие') }
  }
  return <>
    <label className="preference-row"><span>Язык<small>Если перевода нет, используется русский.</small></span>
      <Select aria-label="Язык" value={value.language} disabled={busy}
        onChange={next => void change('general', { language: next === 'system' ? 'system' : 'ru' })}>
        <Option value="ru">Русский</Option><Option value="system">Как в системе</Option>
      </Select>
    </label>
    <label className="preference-row"><span>Боковое меню<small>На небольших экранах автоматический режим оставляет значки.</small></span>
      <Select aria-label="Боковое меню" value={value.layout} disabled={busy}
        onChange={next => void change('general', { layout: next as SettingsValues['layout'] })}>
        <Option value="auto">Автоматически</Option><Option value="expanded">С подписями</Option><Option value="compact">Только значки</Option>
      </Select>
    </label>
    <h3>Сочетания клавиш</h3>
    {(['jump', 'inbox'] as const).map(action => {
      const title = action === 'jump' ? 'Быстрый переход' : 'Открыть входящие'
      return <label className="preference-row" key={action}><span>{title}</span>
        <Select aria-label={title} disabled={busy} value={shortcuts[action]}
          onChange={next => void change('general', { shortcuts: { ...shortcuts, [action]: next } })}>
          {shortcutKeys.map(key => {
            const taken = shortcuts[action === 'jump' ? 'inbox' : 'jump'] === key
            return <Option key={key} value={key} disabled={taken}>{modifier + key}{taken && ' · занято'}</Option>
          })}
        </Select>
      </label>
    })}
    <h3>Уведомления и запуск</h3>
    <Switch label="Уведомления" hint="Показывать в окне новые решения и события наблюдений." disabled={busy}
      checked={value.notifications} onChange={notifications => void change('general', { notifications })} />
    <Switch label="Автозапуск" hint={loginHints[system?.loginItem ?? 'unavailable']} disabled={busy}
      checked={value.launchAtLogin} onChange={launchAtLogin => void change('general', { launchAtLogin })} />
    <Switch label="Работать из трея" hint="Значок в строке меню. При закрытом окне процессы продолжают работать, а «Поток» не занимает место в Dock." disabled={busy}
      checked={value.tray} onChange={tray => void change('general', { tray })} />
    <div className="preference-note">
      {os ? <>
        <p>В тестовом профиле автозапуск имитируется: настройки входа в систему не меняются. Значок в строке меню настоящий.</p>
        <div className="preference-actions">
          {([['notification', 'Уведомление'], ['startup', 'Вход в систему'], ['close', 'Закрытие окна']] as const).map(([id, text]) =>
            <Button key={id} variant="tonal" disabled={busy} onClick={() => void preview(id)}>{text}</Button>)}
        </div>
        {result && <p role="status">{result}</p>}
      </> : 'Выход из «Потока» через значок в строке меню или ⌘Q останавливает все процессы.'}
    </div>
  </>
}

export const roleChoices = {
  model: { default: 'По умолчанию', fast: 'Быстрая', detailed: 'Подробная' },
  effort: { low: 'Низкое', medium: 'Среднее', high: 'Высокое' },
  instruction: { standard: 'Из процесса', brief: 'Краткий итог', evidence: 'С обоснованием' },
}
// Outside the test profile the choice is the account's own models, and a saved one stays visible when it is gone.
function liveModels(models: CodexModels | undefined, saved: string): [string, string][] {
  const own = (models ?? []).map(({ id, name }): [string, string] => [id, name])
  const model = requestedModel(saved)
  const standard = models?.find(item => item.isDefault)
  return [['default', 'По умолчанию в Codex' + (standard ? ' · ' + standard.name : '')], ...own,
    ...(model && !own.some(([id]) => id === model) ? [[model, model] as [string, string]] : [])]
}
const labels = { model: 'Модель по умолчанию', effort: 'Усилие рассуждения', instruction: 'Инструкция роли' }
export function RoleSettings({ value, change, busy, system, account, instructions }: SettingProps & { instructions?: boolean }) {
  const [role, select] = useState<AgentRole>('analyst')
  const live = system?.simulated === false
  const [models, setModels] = useState<CodexModels>()
  const signedIn = account?.available
  useEffect(() => {
    if (!live || !signedIn || instructions) return
    let active = true
    window.flow?.settings.models().then(list => { if (active) setModels(list) }, () => { if (active) setModels([]) })
    return () => { active = false }
  }, [live, signedIn, instructions])
  const profiles = value.presets ?? defaultPresets
  const selected = profiles[role]
  function save(key: keyof RolePreset, next: string) {
    void change('codex', { presets: { ...profiles, [role]: { ...selected, [key]: next } } })
  }
  return <>
    {!instructions && <div className="preference-row">
      <span>{account?.available ? account.method === 'chatgpt' ? 'Вход через ChatGPT' : 'Вход по ключу API' : 'Нет подключения Codex'}
        <small>{system?.simulated ? 'Тестовый профиль · Ответы берутся из записей.' :
          account?.available && account.method === 'chatgpt' ? 'Проверить разрешения можно в разделе Computer use.' :
            'Ограниченный режим · Управление компьютером недоступно.'}</small></span>
      <a href="#/extensions/connections">Способ входа</a>
    </div>}
    <div className="preference-roles" role="group" aria-label="Роль">
      {agentRoles.map(item => <Button key={item} aria-pressed={item === role} variant={item === role ? 'tonal' : 'text'}
        onClick={() => select(item)}>{roleNames[item]}</Button>)}
    </div>
    {(Object.keys(labels) as (keyof RolePreset)[]).filter(key => instructions ? key === 'instruction' : key !== 'instruction')
      .map(key => <label className="preference-row" key={key}>
        <span>{labels[key]}</span>
        <Select aria-label={labels[key]} disabled={busy || !system} value={live && key === 'model' ? requestedModel(selected.model) ?? 'default' : selected[key]}
          onChange={next => save(key, next)}>
          {(live && key === 'model' ? liveModels(models, selected.model) : Object.entries(roleChoices[key])).map(([id, label]) => <Option key={id} value={id}>{label}</Option>)}
        </Select>
      </label>)}
    {instructions && <p className="preference-note">{instructionPresets[selected.instruction] || 'Берём инструкцию из шага процесса без дополнений.'}</p>}
    {live && !instructions && models?.length === 0 && <p role="alert">Codex не вернул список моделей. Пока доступна модель по умолчанию.</p>}
    <p className="preference-caption">{live ? 'Профиль действует для новых прогонов, в том числе «Разбора ошибок». Модель, указанная в шаге процесса, имеет приоритет. Источник настроек роли — flow.db.' :
      'Профиль действует для новых прогонов учебных процессов. Модель из шага имеет приоритет. Встроенный PAY-241 использует фиксированные роли. Источник настроек роли — flow.db.'}</p>
  </>
}
