import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { internalTool, type AccessSettings, type InternalTool } from '@flow/shared'
import { Policies } from './access-settings'
import { byArea, toolName } from './tool-names'

it('has an area and a name in plain words for every tool of the application', () => {
  const rows = internalTool.options.map(name => ({ name }))
  const areas = byArea(rows)
  expect(areas.flatMap(area => area.rows.map(row => row.name)).sort()).toEqual([...internalTool.options].sort())
  expect(new Set(internalTool.options.map(toolName)).size).toBe(rows.length)
  for (const name of internalTool.options) expect(toolName(name), name).toMatch(/^[А-Я][^_]+$/)
})

it('shows only what can be chosen, by area, and says when the tools of an area differ', () => {
  const tool = (name: InternalTool, effective: 'allow' | 'ask' | 'deny', choices: ('allow' | 'ask' | 'deny')[] = ['allow', 'ask', 'deny'], role: 'chat' | 'reviewer' = 'chat') =>
    ({ role, name, selected: effective, effective, choices, description: 'Описание' })
  const state: AccessSettings = { epoch: 1, application: true, repo: true, connections: [], tools: [
    tool('workflow_list', 'allow'), tool('workflow_publish', 'ask', ['ask', 'deny']), tool('watch_list', 'allow'), tool('memory_propose', 'deny', ['deny']), tool('metrics_query', 'allow', undefined, 'reviewer')] }
  const html = renderToStaticMarkup(<Policies state={state} busy={false} save={() => {}} />)
  expect(html).toMatch(/Процессы<\/strong><span>По-разному/)
  expect(html).toMatch(/Наблюдения<\/strong><span>Разрешить/)
  expect(html).toContain('aria-label="Публиковать процесс"')
  expect(html).not.toMatch(/Память|Метрики|disabled|workflow_/)
  expect(html).toContain('href="#/extensions/mcp"')
})
