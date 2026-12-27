import { useState } from 'react'
import { Button, Dialog, Option, Select } from '@flow/design-system'
import { dailyMailGraph, dailyMailId, summaryGraph, templateCatalog, type ProcessTemplate, type WorkflowSummary } from '@flow/shared'
import { Add, CalendarDays, Copy, Mail, MessageSquare, Science, type MaterialIcon } from './icons'
import { workflowLink } from './routes'

const icons: Record<ProcessTemplate, MaterialIcon> = { blank: Add, day: CalendarDays, letters: Mail, review: MessageSquare }
type Choice = { key: string; icon: MaterialIcon; title: string; does: string; make: (api: NonNullable<Window['flow']>) => Promise<string> }

function choices(items: WorkflowSummary[], live: boolean): Choice[] {
  const mac = navigator.platform.startsWith('Mac')
  return [
    ...(Object.keys(templateCatalog) as ProcessTemplate[]).filter(id => id !== 'letters' || mac).map((template): Choice => ({
      key: template, icon: icons[template], title: template === 'blank' ? 'С нуля' : templateCatalog[template].title, does: templateCatalog[template].does,
      make: async api => (await api.workflows.create({ kind: 'template', template })).graph.id })),
    ...live && mac && !items.some(item => item.id === dailyMailId) ? [{ key: 'mail', icon: Mail, title: 'Встроенная сводка почты',
      does: 'Каждый день собирает прочитанные письма и ждёт вашего решения. Блоки в ней не меняются.',
      make: async api => (await api.workflows.saveDraft({ graph: dailyMailGraph(), expected: null })).graph.id } satisfies Choice] : [],
    ...!live ? [{ key: 'summary', icon: Science, title: 'Учебная сводка', does: 'Работает на вымышленных ошибках Sentry.',
      make: async api => {
        const taken = new Set((await api.workflows.list()).map(item => item.id))
        let id = 'morning-digest'
        for (let index = 2; taken.has(id); index++) id = 'morning-digest-' + index
        return (await api.workflows.saveDraft({ graph: summaryGraph(id, 'billing-api', 'billing'), expected: null })).graph.id
      } } satisfies Choice] : [],
  ]
}

/** «Создать процесс»: from nothing, from a template or as a copy. Every way ends on the canvas of the new draft. */
export function CreateProcess({ items, live, close }: { items: WorkflowSummary[]; live: boolean; close: () => void }) {
  const originals = items.filter(item => item.id !== 'sentry-fix' && item.state !== 'invalid')
  const [original, choose] = useState(originals[0]?.id ?? '')
  const [busy, wait] = useState(false)
  const [failed, setFailed] = useState(false)
  async function create(make: Choice['make']) {
    if (busy || !window.flow) return
    wait(true)
    setFailed(false)
    try { window.location.hash = workflowLink(await make(window.flow)) } catch { setFailed(true); wait(false) }
  }
  return <Dialog title="Новый процесс" onClose={close} busy={busy} className="process-create">
    <ul>{choices(items, live).map(({ key, icon: Icon, title, does, make }) => <li key={key}>
      <button type="button" disabled={busy} onClick={() => void create(make)}>
        <span className="workflow-tile-icon"><Icon size={20} /></span><span><strong>{title}</strong><small>{does}</small></span></button></li>)}</ul>
    {originals.length > 0 && <div className="process-copy">
      <Select className="flow-field" aria-label="Какой процесс скопировать" value={original} disabled={busy} onChange={choose}>
        {originals.map(item => <Option key={item.id} value={item.id}>{item.name}</Option>)}</Select>
      <Button disabled={busy} onClick={() => void create(async api => (await api.workflows.create({ kind: 'copy', id: original })).graph.id)}><Copy size={18} />Скопировать</Button>
    </div>}
    {failed && <p role="alert">Не удалось создать процесс. Повторите.</p>}
  </Dialog>
}
