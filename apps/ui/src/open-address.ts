import { createContext } from 'react'

/** S8-02: opens a web address of a text in the built-in browser. Without a provider a link is plain text. */
export const OpenAddress = createContext<((address: string) => void) | undefined>(undefined)
