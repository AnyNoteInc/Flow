import { useEffect, useState } from 'react'
import { settingsGroup, type SettingsGroup, type FlowApi, type SettingsValues } from '@flow/shared'

type Preferences = Record<SettingsGroup, SettingsValues>

// A broadcast can race with an outstanding read. Replay only the patches for that group.
export function observeSettings(api: Pick<FlowApi, 'settings' | 'on'>,
  publish: (values: Preferences) => void, fail: () => void) {
  let active = true
  let ready = false
  const state = Object.fromEntries(settingsGroup.options.map(group => [group, {}])) as Preferences
  const stop = api.on('settings.changed', ({ group, patch }) => {
    state[group] = { ...state[group], ...patch }
    if (ready) publish({ ...state })
  })
  Promise.all(settingsGroup.options.map(async group => [group, await api.settings.get(group)] as const))
    .then(data => {
      if (!active) return
      for (const [group, values] of data) state[group] = { ...values, ...state[group] }
      ready = true
      publish({ ...state })
    }, () => { if (active) fail() })

  return () => {
    active = false
    stop()
  }
}

export function usePreferences() {
  const [values, setValues] = useState<Preferences>()
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (window.flow) return observeSettings(window.flow, next => { setValues(next); setError(false) }, () => setError(true))
  }, [attempt])
  useEffect(() => {
    const systemLanguage = values?.general.language === 'system'
    document.documentElement.lang = systemLanguage && /^ru(-|$)/i.test(navigator.language) ? navigator.language : 'ru'
    document.documentElement.dataset.language = values?.general.language ?? 'ru'
  }, [values?.general.language])
  useEffect(() => {
    const system = window.matchMedia('(prefers-color-scheme: dark)')
    const theme = values?.general.theme
    function apply() {
      document.documentElement.dataset.theme = theme === 'system' ? (system.matches ? 'dark' : 'light') : theme ?? 'light'
    }
    apply()
    system.addEventListener('change', apply)
    return () => system.removeEventListener('change', apply)
  }, [values?.general.theme])
  return { values, error, retry: () => { setError(false); setAttempt(previous => previous + 1) } }
}
