import { CodexAccount } from './codex-account'
import { Computer } from './computer-use'
import type { AccountControl } from './account'
import './connections.css'

/** «Расширения → Codex»: the sign-in and the Computer Use that comes with it. */
export function Connections(props: AccountControl) {
  return <div className="connection-grid">
    <CodexAccount {...props} />
    <Computer {...props} />
  </div>
}
