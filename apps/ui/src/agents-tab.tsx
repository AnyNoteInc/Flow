import { Button } from '@flow/design-system'
import { agentRoles, defaultPresets, requestedModel, type AccessSettings, type AgentRole, type AuthStatus, type FlowApi, type RolePreset } from '@flow/shared'
import { DetailBlock, ExtensionLayout, UsageList, pickItem, useAccess, useChosen, useExtensionUsage, type ExtensionItem } from './extension-layout'
import { useOwnerGeneration } from './owner'
import { ProfileBody, ProfileRights, identity, profileLabels, useProfileBrowser } from './profile-editor'
import { roleChoices } from './profile-settings'
import { roleNames } from './setting-groups'
import { originNames } from './team-settings'
import './profile-editor.css'

const policies = { allow: 'Разрешено', ask: 'Спросить', deny: 'Запрещено' }
const roleId = (role: AgentRole) => 'role:' + role

export function RoleRights({ role, access }: { role: AgentRole; access: AccessSettings | 'error' | undefined }) {
  if (access === 'error') return <p className="extension-quiet" role="alert">Не удалось прочитать права.</p>
  if (!access) return <p className="extension-quiet">Читаем права…</p>
  const tools = access.tools.filter(tool => tool.role === role)
  const count = (policy: keyof typeof policies) => tools.filter(tool => tool.effective === policy).length
  return <>
    <dl className="extension-facts">
      <dt>Computer Use</dt><dd>{access.application ? 'С подтверждением во «Входящих»' : 'Запрещено'}</dd>
      <dt>Инструменты «Потока»</dt><dd>{tools.length ? `Разрешено ${count('allow')} · Спросить ${count('ask')} · Запрещено ${count('deny')}` : 'Отдельных правил нет'}</dd>
    </dl>
    {!!tools.length && <details>
      <summary>Все инструменты роли</summary>
      <ul className="extension-rights" aria-label={'Права роли ' + roleNames[role]}>
        {tools.map(tool => <li key={tool.name}><span>{tool.description} <code>{tool.name}</code></span><span>{policies[tool.effective]}</span></li>)}
      </ul>
    </details>}
    <a href="#/settings?group=permissions">Права и безопасность</a>
  </>
}

// S7-12: «Агенты». The roles are there in every build. The profiles of the training build are edited here as in the
// settings; the live build has no profile service, so its roles are only shown (decision S7-12).
export function AgentsTab({ presets: saved, account, api }: { presets?: Record<AgentRole, RolePreset>; account?: AuthStatus; api: FlowApi }) {
  const generation = useOwnerGeneration()
  const replay = account?.mode === 'replay'
  const [chosen, choose] = useChosen()
  const browser = useProfileBrowser(replay ? generation : undefined, undefined, chosen, choose, 'profile')
  const { usage, usersOf } = useExtensionUsage(generation)
  const access = useAccess(api)
  const presets = saved ?? defaultPresets
  const profiles = browser.list?.rows.filter(row => row.kind === 'profile') ?? []
  const items: ExtensionItem[] = [
    ...agentRoles.map(role => ({ id: roleId(role), name: roleNames[role], detail: 'Роль',
      users: usage?.roles.find(item => item.role === role)?.users })),
    ...profiles.map(row => ({ id: identity(row), name: row.name, state: profileLabels[row.status], detail: 'Профиль · ' + originNames[row.origin.kind] })),
  ]
  const item = browser.draft ? undefined : pickItem(items, chosen)
  const role = agentRoles.find(role => item?.id === roleId(role))
  const actions = replay && !browser.draft && <Button variant="text" disabled={browser.busy} onClick={() => browser.create('profile')}>Новый профиль</Button>
  return <ExtensionLayout label="Роли и профили" items={items} selected={item?.id} choose={id => { if (id !== item?.id) browser.pick(id) }} actions={actions}>
    {browser.draft ? <div className="profile-editor"><ProfileBody browser={browser} /></div> : role ? <>
      <header><h3>{roleNames[role]}</h3></header>
      <DetailBlock title="Состояние">
        <dl className="extension-facts">
          <dt>Модель</dt><dd>{roleChoices.model[presets[role].model as keyof typeof roleChoices.model] ?? requestedModel(presets[role].model) ?? presets[role].model}</dd>
          <dt>Усилие рассуждения</dt><dd>{roleChoices.effort[presets[role].effort]}</dd>
          <dt>Инструкция роли</dt><dd>{roleChoices.instruction[presets[role].instruction]}</dd>
          {replay && <><dt>Профиль</dt><dd>{profiles.some(row => row.name === role) ?
            <a href={'#/extensions?id=' + encodeURIComponent('profile/' + role)}>{role}</a> : 'Встроенные правила роли'}</dd></>}
        </dl>
        <p className="extension-quiet">Модель и усилие меняются в разделе <a href="#/settings?group=codex">Codex и модели</a>, инструкция — ниже.</p>
      </DetailBlock>
      <DetailBlock title="Права"><RoleRights role={role} access={access} /></DetailBlock>
      <DetailBlock title="Кто пользуется">
        <UsageList users={usersOf(usage => usage.roles.find(item => item.role === role)?.users)} />
      </DetailBlock>
    </> : item ? <div className="profile-editor">
      <DetailBlock title="Состояние"><ProfileBody browser={browser} rights={false} only={item.id} />
        {(!browser.item || identity(browser.item.row) !== item.id) && !browser.error && <p className="extension-quiet">Читаем профиль…</p>}
      </DetailBlock>
      <DetailBlock title="Права">
        {browser.item?.details?.kind === 'profile' && identity(browser.item.row) === item.id ?
          <ProfileRights details={browser.item.details} /> : <p className="extension-quiet">Права появятся, когда файл профиля прочитан.</p>}
      </DetailBlock>
      <DetailBlock title="Кто пользуется">
        {agentRoles.includes(item.name as AgentRole) ?
          // The role lists this very profile among its users; here only the others count.
          <UsageList users={usersOf(usage => usage.roles.find(entry => entry.role === item.name)?.users
            .filter(user => !(user.kind === 'profile' && user.name === item.name)))} /> :
          <p className="extension-quiet">Профиль действует для роли с тем же именем. Роли «{item.name}» в процессах нет.</p>}
      </DetailBlock>
    </div> : <p className="extension-quiet">Выберите роль или профиль.</p>}
  </ExtensionLayout>
}
