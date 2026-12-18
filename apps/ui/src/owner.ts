import { useEffect, useState } from 'react'
import type { ChatState } from '@flow/shared'

// A response from the last account may arrive after an account-change event.
export function useOwnerGeneration() {
  const [generation, set] = useState<number>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let current = true
    function update(state: ChatState) {
      current = false
      set(state.route ? state.generation : undefined)
    }
    const stop = api.on('chat.changed', update)
    void api.chat.state('main').then(state => { if (current) update(state) }, () => {})
    return () => { current = false; stop() }
  }, [])
  return generation
}
