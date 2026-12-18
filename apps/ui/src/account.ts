import { useEffect, useRef, useState } from 'react'
import type { AuthStatus } from '@flow/shared'

export function useAccount() {
  const [account, setAccount] = useState<AuthStatus>()
  const [failed, setFailed] = useState(false)
  const [working, setWorking] = useState(false)
  const serial = useRef(0)
  const api = window.flow
  useEffect(() => {
    if (!api) return
    const request = ++serial.current
    const stop = api.on('auth.changed', next => {
      serial.current++
      setAccount(next)
      setFailed(false)
    })
    api.auth.status().then(value => {
      if (request === serial.current) { setAccount(value); setFailed(false) }
    }, () => { if (request === serial.current) setFailed(true) })
    return () => { serial.current++; stop() }
  }, [api])
  async function run(action: 'chatgpt' | 'apiKey' | 'logout' | 'refresh') {
    if (!api || working) return
    const request = ++serial.current
    setWorking(true)
    setFailed(false)
    try {
      const status = action === 'refresh' ? await api.auth.status() :
        action === 'logout' ? await api.auth.signOut({ pendingOnly: !!account?.pending }) : await api.auth.signIn({ method: action })
      if (request === serial.current) setAccount(status)
    } catch { if (request === serial.current) setFailed(true) }
    finally { setWorking(false) }
  }
  return { account, failed, working, run }
}

export type AccountControl = ReturnType<typeof useAccount>
