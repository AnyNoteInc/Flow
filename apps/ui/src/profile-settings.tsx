import { useEffect, useState } from 'react'
import { Button, Notice, Option, Row, Rows, Segmented, Select, Switch, TabPanel, Tabs } from '@flow/design-system'
import {
  agentRoles, defaultPresets, instructionPresets, requestedModel, shortcutDefaults, shortcutKeys,
  type AgentRole, type AuthStatus, type CodexModels, type FlowApi, type LoginItemState, type PreviewResult, type RequestArgs, type RolePreset,
  type SettingsValues, type SystemPreview, type SystemSettings,
} from '@flow/shared'
import { Laptop, Moon, Sun } from './icons'
import { roleNames } from './setting-groups'

export type SettingProps = {
  value: SettingsValues
  api: FlowApi
  busy: boolean
  change: (...args: RequestArgs<'settings.set'>) => Promise<void>
  system?: SystemSettings
  account?: AuthStatus
}

const themes = [
  { value: 'light', label: 'Светлая', icon: <Sun /> },
  { value: 'dark', label: 'Тёмная', icon: <Moon /> },
  { value: 'system', label: 'Как в системе', icon: <Laptop /> },
] as const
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
  const modifier = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl + '
  async function preview(action: SystemPreview) {
    try { show(previews[await api.settings.preview(action)]) }
    catch { show('Не удалось проверить действие') }
  }
  return <>
    <Rows>
      <Row label="Тема оформления">
        <Segmented label="Тема оформления" options={themes} value={value.theme} disabled={busy} onChange={theme => void change('general', { theme })} />
      </Row>
      <Row label="Язык" hint="Если перевода нет, используется русский.">
        <Select aria-label="Язык" value={value.language} disabled={busy}
          onChange={next => void change('general', { language: next === 'system' ? 'system' : 'ru' })}>
          <Option value="ru">Русский</Option><Option value="system">Как в системе</Option>
        </Select>
      </Row>
      <Row label="Боковое меню">
        <Select aria-label="Боковое меню" value={value.layout} disabled={busy}
          onChange={next => void change('general', { layout: next as SettingsValues['layout'] })}>
          <Option value="auto">По ширине окна</Option><Option value="expanded">С подписями</Option><Option value="compact">Только значки</Option>
        </Select>
      </Row>
    </Rows>
    <Rows title="Сочетания клавиш">
      {(['jump', 'inbox'] as const).map(action => {
        const title = action === 'jump' ? 'Быстрый переход' : 'Открыть входящие'
        return <Row label={title} key={action}>
          <Select aria-label={title} disabled={busy} value={shortcuts[action]}
            onChange={next => void change('general', { shortcuts: { ...shortcuts, [action]: next } })}>
            {shortcutKeys.map(key => {
              const taken = shortcuts[action === 'jump' ? 'inbox' : 'jump'] === key
              return <Option key={key} value={key} disabled={taken}>{modifier + key}{taken && ' · занято'}</Option>
            })}
          </Select>
        </Row>
      })}
    </Rows>
    <Rows title="Уведомления и запуск">
      <Switch label="Уведомления" hint="О новых решениях и наблюдениях: в окне, а когда вы в другой программе — уведомлением macOS." disabled={busy}
        checked={value.notifications} onChange={notifications => void change('general', { notifications })} />
      <Switch label="Автозапуск" hint={loginHints[system?.loginItem ?? 'unavailable']} disabled={busy}
        checked={value.launchAtLogin} onChange={launchAtLogin => void change('general', { launchAtLogin })} />
      <Switch label="Работать из трея" hint="Значок в строке меню. При закрытом окне процессы продолжают работать, а «Поток» не занимает место в Dock." disabled={busy}
        checked={value.tray} onChange={tray => void change('general', { tray })} />
    </Rows>
    {system?.simulated ? <div className="preference-note">
      <p>В тестовом профиле автозапуск имитируется: настройки входа в систему не меняются. Значок в строке меню настоящий.</p>
      <div className="preference-actions">
        {([['notification', 'Уведомление'], ['startup', 'Вход в систему'], ['close', 'Закрытие окна']] as const).map(([id, text]) =>
          <Button key={id} variant="tonal" disabled={busy} onClick={() => void preview(id)}>{text}</Button>)}
      </div>
      {result && <p role="status">{result}</p>}
    </div> : <p className="preference-caption">Выход из «Потока» через значок в строке меню или ⌘Q останавливает все процессы.</p>}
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
/** What is added to the instruction of a step for one role («Расширения → Агенты»). */
export function RoleInstruction({ role, value, change, busy, system }: SettingProps & { role: AgentRole }) {
  const profiles = value.presets ?? defaultPresets
  const selected = profiles[role]
  const words = instructionPresets[selected.instruction]
  return <Row label={labels.instruction} hint={words ? 'К инструкции шага добавляется: «' + words + '»' : 'Действует инструкция шага процесса без дополнений.'}>
    <Select aria-label={labels.instruction} disabled={busy || !system} value={selected.instruction}
      onChange={instruction => void change('codex', { presets: { ...profiles, [role]: { ...selected, instruction } as RolePreset } })}>
      {Object.entries(roleChoices.instruction).map(([id, label]) => <Option key={id} value={id}>{label}</Option>)}
    </Select>
  </Row>
}
export function RoleSettings({ value, change, busy, system, account }: SettingProps) {
  const [role, select] = useState<AgentRole>('analyst')
  const live = system?.simulated === false
  const [models, setModels] = useState<CodexModels>()
  const signedIn = account?.available
  useEffect(() => {
    if (!live || !signedIn) return
    let active = true
    window.flow?.settings.models().then(list => { if (active) setModels(list) }, () => { if (active) setModels([]) })
    return () => { active = false }
  }, [live, signedIn])
  const profiles = value.presets ?? defaultPresets
  const selected = profiles[role]
  function save(key: 'model' | 'effort', next: string) {
    void change('codex', { presets: { ...profiles, [role]: { ...selected, [key]: next } } })
  }
  return <>
    <Row label={account?.available ? account.method === 'chatgpt' ? 'Вход через ChatGPT' : 'Вход по ключу API' : 'Нет подключения Codex'}
      hint={system?.simulated ? 'Тестовый профиль · Ответы берутся из записей.' :
        account?.available && account.method === 'chatgpt' ? 'Проверить разрешения можно в разделе Computer use.' :
          'Ограниченный режим · Управление компьютером недоступно.'}><a href="#/extensions/connections">Способ входа</a></Row>
    <Tabs label="Роль" items={agentRoles.map(id => ({ id, label: roleNames[id] }))} selected={role} onSelect={select} panel="role" />
    <TabPanel id="role" tab={role}><Rows>
      {(['model', 'effort'] as const).map(key =>
        <Row key={key} label={labels[key]}>
          <Select aria-label={labels[key]} disabled={busy || !system} value={live && key === 'model' ? requestedModel(selected.model) ?? 'default' : selected[key]}
            onChange={next => save(key, next)}>
            {(live && key === 'model' ? liveModels(models, selected.model) : Object.entries(roleChoices[key])).map(([id, label]) => <Option key={id} value={id}>{label}</Option>)}
          </Select>
        </Row>)}
    </Rows></TabPanel>
    {live && models?.length === 0 && <Notice kind="warning">Codex не вернул список моделей. Пока доступна модель по умолчанию.</Notice>}
    <p className="preference-caption">{live ? 'Действует со следующего прогона, публиковать процессы снова не нужно. Модель, указанная в шаге процесса, имеет приоритет.' :
      'Профиль действует для новых прогонов учебных процессов. Модель из шага имеет приоритет. Встроенный PAY-241 использует фиксированные роли.'}</p>
  </>
}
