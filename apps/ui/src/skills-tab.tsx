import { useEffect } from 'react'
import { Button, Card, Empty } from '@flow/design-system'
import type { AuthStatus, ProfileRow } from '@flow/shared'
import { DetailBlock, ExtensionLayout, UsageList, pickItem, useChosen, useExtensionUsage, type ExtensionItem } from './extension-layout'
import { useOwnerGeneration } from './owner'
import { ProfileBody, identity, profileLabels, useProfileBrowser } from './profile-editor'
import { originNames } from './team-settings'
import './profile-editor.css'
import './settings.css'

const skillId = (name: string) => 'skill/' + name

export function skillRights(row?: Pick<ProfileRow, 'scripted' | 'status'>) {
  if (!row) return 'Скилл даёт агенту инструкцию. Права на действия задаёт роль, которая его использует.'
  return row.scripted ? row.status === 'approved' ? 'Скрипты · версия подтверждена' : 'Скрипты · нужно подтверждение' : 'Без скриптов'
}

// S7-12: «Скиллы». The live build lists the skills loaded in Codex and only shows them; the training build also
// edits its files as the settings do (decision S7-12).
export function SkillsTab({ account }: { account?: AuthStatus }) {
  const generation = useOwnerGeneration()
  const replay = account?.mode === 'replay'
  const [chosen, choose] = useChosen()
  const browser = useProfileBrowser(replay ? generation : undefined, undefined, chosen, choose, 'skill')
  const { usage, usersOf } = useExtensionUsage(generation)
  const rows = browser.list?.rows.filter(row => row.kind === 'skill') ?? []
  const names = [...new Set([...rows.map(row => row.name), ...usage?.skills.map(skill => skill.name) ?? []])].sort((a, b) => a.localeCompare(b))
  const items: ExtensionItem[] = names.map(name => {
    const row = rows.find(item => item.name === name)
    return { id: skillId(name), name, state: row ? profileLabels[row.status] : 'Загружен в Codex',
      detail: row ? originNames[row.origin.kind] : 'skills/', users: usage?.skills.find(skill => skill.name === name)?.users }
  })
  const item = browser.draft ? undefined : pickItem(items, chosen)
  const row = rows.find(entry => item && identity(entry) === item.id)
  const card = browser.item && item && identity(browser.item.row) === item.id ? browser.item : undefined
  // With no id in the link the list and the profile browser could pick different first skills: the list's one wins.
  const known = !chosen || (browser.loadedFor === chosen && !rows.some(entry => identity(entry) === chosen))
  const fallback = replay && known && item && row && item.id !== chosen && !browser.draft ? item.id : undefined
  useEffect(() => { if (fallback) choose(fallback) }, [fallback])
  const actions = replay && !browser.draft && <Button variant="text" disabled={browser.busy} onClick={() => browser.create('skill')}>Новый скилл</Button>
  return <div className="preferences preferences-standalone">
    <Card className="preferences-form">
      <header><h2>Скиллы</h2><small>skills/</small></header>
      <ExtensionLayout label="Скиллы" items={items} selected={item?.id} actions={actions}
        choose={id => { if (id !== item?.id) browser.pick(id) }}
        empty={<Empty>{usage || browser.list ? 'Скиллов пока нет. Они загружаются из папки skills/.' : 'Загружаем скиллы…'}</Empty>}>
        {browser.draft ? <div className="profile-editor"><ProfileBody browser={browser} /></div> : item ? <div className="profile-editor">
          <header><h3>{item.name}</h3></header>
          <DetailBlock title="Состояние">
            {row ? <>
              <ProfileBody browser={browser} only={item.id} />
              {!card && !browser.error && <p className="extension-quiet">Читаем скилл…</p>}
            </> : <p>Загружен в Codex из <code>skills/{item.name}/SKILL.md</code>. В пилоте скиллы только просматриваются.</p>}
          </DetailBlock>
          <DetailBlock title="Права">
            <p>{skillRights(row)}</p>
          </DetailBlock>
          <DetailBlock title="Кто пользуется">
            <UsageList users={usersOf(value => value.skills.find(skill => skill.name === item.name)?.users)}
              none="Скилл не выбран ни в одном профиле." />
          </DetailBlock>
        </div> : <p className="extension-quiet">Выберите скилл.</p>}
      </ExtensionLayout>
      {!replay && <p className="preference-caption">Скиллы добавляются файлами в папку <code>skills/</code> «Потока».</p>}
    </Card>
  </div>
}
