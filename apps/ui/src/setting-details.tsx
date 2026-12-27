import type { SettingsSection } from './setting-groups'

export function GroupLinks({ group }: { group: SettingsSection }) {
  switch (group) {
    case 'computerUse': return <a href="#/extensions/connections">Проверить готовность и разрешения</a>
    case 'permissions': return <p>Публикация, отправка и удаление всегда ждут вашего решения.</p>
    case 'data': return <a href="#/logs">Открыть журналы</a>
    default: return null
  }
}
