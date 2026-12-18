import { useEffect, useState } from 'react'
import type { EngineStatus } from '@flow/shared'

export function useEngine() {
  const [status, setStatus] = useState<EngineStatus>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let initial = true
    const stop = api.on('engine.changed', update => {
      initial = false
      setFailed(false)
      setStatus(update)
    })
    api.engine.status().then(value => { if (initial) setStatus(value) }, () => { if (initial) setFailed(true) })
    return () => { initial = false; stop() }
  }, [])
  return { status, failed }
}
