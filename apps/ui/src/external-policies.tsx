import { useEffect, useRef, useState } from 'react'
import { Button, Chip } from '@flow/design-system'
import { toolPolicy, toolRole, type ExternalPermission, type EditExternalPermission, type ToolMatrix, type ToolRole } from '@flow/shared'
import { serverRoles } from './setting-groups'
import { useOwnerGeneration } from './owner'

const labels = { deny: 'Запретить', ask: 'Спросить', allow: 'Разрешить' }
const result = { deny: 'Закрыт', ask: 'Требует решения', allow: 'Разрешён' }
const prompts: Record<string, string> = {
  ext_docs__search: 'Найди PAY-241 через docs',
  ext_docs__add_comment: 'Оставь учебный комментарий к PAY-241',
}

function useMatrix(generation?: number) {
  const [data, set] = useState<{ generation: number; value: ToolMatrix }>()
  const [failed, fail] = useState(false)
  const [retry, reload] = useState(0)
  const sequence = useRef(0)
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    const refresh = () => {
      const ticket = ++sequence.current
      void api.mcp.permissions({ generation }).then(value => {
        if (ticket === sequence.current) { set({ generation, value }); fail(false) }
      }, () => { if (ticket === sequence.current) { set(undefined); fail(true) } })
    }
    const stops = [api.on('mcp.changed', refresh), api.on('settings.accessChanged', refresh)]
    refresh()
    return () => { sequence.current++; stops.forEach(stop => stop()) }
  }, [generation, retry])
  return { matrix: data?.generation === generation ? data?.value : undefined, failed, reload: () => reload(n => n + 1) }
}

export function useServerExamples(generation?: number) {
  const { matrix } = useMatrix(generation)
  return matrix?.entries.flatMap(row =>
    row.role === 'chat' && row.exampleTarget === 'PAY-241' && row.effective !== 'deny' && prompts[row.name] ? [prompts[row.name]!] : []) ?? []
}

function ToolPermissions({ generation }: { generation: number }) {
  const { matrix, failed, reload } = useMatrix(generation)
  const [role, select] = useState<ToolRole>('chat')
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  const rows = matrix?.entries.filter(row => row.role === role) ?? []
  const domains = [...new Map(matrix?.entries.map(row => [row.domain, row])).values()]
  async function change(item: ExternalPermission, edit: EditExternalPermission['change']) {
    if (!window.flow || busy || !matrix) return
    const { name, role, tool, path, revision, digest } = item
    wait(true)
    fail(false)
    try {
      await window.flow.mcp.setPermission({ generation, epoch: matrix.epoch, name, role, tool, path, revision, digest, change: edit })
    } catch { fail(true) }
    finally { wait(false); reload() }
  }
  if (failed) return <p role="alert">Не удалось загрузить права серверов. <Button onClick={reload}>Повторить</Button></p>
  if (!matrix?.entries.length) return null
  return <section aria-label="Права внешних серверов" className="repository-list settings-policies">
    <h3>Внешние инструменты</h3>
    <p className="preference-caption">Настройка адреса или команды действует для всех ролей. Запрет всегда имеет приоритет.
      Для нового доступа откройте новый чат. Комментарии требуют решения во «Входящих».</p>
    {domains.map(item => <label key={item.domain} className="preference-row">
      <span><code>{item.domain}</code><small>Все роли · только учебный сервер</small></span>
      <select aria-label={'Узел ' + item.domain} value={item.domainPolicy} disabled={busy}
        onChange={e => void change(item, { kind: 'domain', policy: toolPolicy.parse(e.target.value) })}>
        {toolPolicy.options.map(rule => <option key={rule} value={rule}>{labels[rule]}</option>)}
      </select>
    </label>)}
    <div className="preference-actions">
      <select value={role} aria-label="Роль на внешнем сервере" onChange={e => select(toolRole.parse(e.target.value))}>
        {toolRole.options.map(key => <option value={key} key={key}>{serverRoles[key]}</option>)}
      </select>
    </div>
    {rows.map(item => <label key={item.path + item.name} className="preference-row">
      <span><code>{item.name}</code><small>{item.path} · Версия {item.revision}</small>
        <Chip>{result[item.effective]}</Chip></span>
      <select aria-label={item.name} disabled={busy || role === 'assistant'} value={item.selected}
        onChange={e => void change(item, { kind: 'policy', policy: toolPolicy.parse(e.target.value) })}>
        {toolPolicy.options.filter(rule => rule !== 'allow' || !item.requiresReview)
          .map(rule => <option key={rule} value={rule}>{labels[rule]}</option>)}
      </select>
    </label>)}
    {!rows.length && <p>Роль не указана в подтверждённых версиях серверов.</p>}
    {error && <p role="alert">Изменения не сохранены. Проверьте текущие права и версию файла.</p>}
  </section>
}

export function ExternalPolicies() {
  const generation = useOwnerGeneration()
  return generation !== undefined ? <ToolPermissions key={generation} generation={generation} /> : null
}
