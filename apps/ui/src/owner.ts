import { useEffect, useState } from 'react'
import type { ChatState } from '@flow/shared'

// A response from the last account may arrive after an account-change event.
function useSession(pick: (state: ChatState) => number | undefined) {
  const [generation, set] = useState<number>()
  useEffect(() => {
    const api = window.flow
    if (!api) return
    let current = true
    function update(state: ChatState) {
      current = false
      set(pick(state))
    }
    const stop = api.on('chat.changed', update)
    void api.chat.state('main').then(state => { if (current) update(state) }, () => {})
    return () => { current = false; stop() }
  }, [pick])
  return generation
}
const signedIn = (state: ChatState) => state.route ? state.generation : undefined
const anyone = (state: ChatState) => state.generation

/** The session of the signed-in person, or nothing. */
export const useOwnerGeneration = () => useSession(signedIn)
/** The same number without a sign-in too, for a screen that says why it is closed. */
export const useGeneration = () => useSession(anyone)
