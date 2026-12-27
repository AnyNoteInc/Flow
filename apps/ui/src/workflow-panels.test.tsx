import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { graphIssues, insertStep, newStep, replaceStep, stepBriefs, templateGraph, type GraphNode, type PublicationCard, type WorkflowDocument, type WorkflowTestReport } from '@flow/shared'
import { Publication } from './publication'
import { StartPanel } from './start-panel'
import { insertPlace, StepPalette } from './step-palette'
import { StepPanel, type StepEdit } from './step-panel'
import { summaryState } from './workflow-shelf'
import { stepNames, TestReport } from './workflow-test'

const nothing = () => {}
const edit: StepEdit = { update: nothing, seal: nothing, shift: nothing, duplicate: nothing, remove: nothing, blocked: () => undefined }

it('says what a block does, takes and gives, and what is missing in its fields', () => {
  const blank = templateGraph('blank', 'plan'), step = newStep(blank, 'browser')
  const graph = insertStep(blank, step, blank.nodes[0]!.id)
  const html = renderToStaticMarkup(<StepPanel step={step} graph={graph} live issues={graphIssues(graph, true)} edit={edit} run={null} close={nothing} />)
  for (const text of ['Браузер', 'Получает', 'Отдаёт', 'Спросит вас', 'Нужен адрес целиком', 'Удалить блок', 'Блок ещё не работал']) expect(html).toContain(text)
  expect(html).not.toContain('Сайт не открывается')
  const checked = renderToStaticMarkup(<StepPanel step={step} graph={graph} live edit={edit} check={{ status: 'completed', summary: 'Три числа' }} close={nothing} />)
  for (const text of ['Ответ в проверке', 'Три числа', 'Сайт не открывается']) expect(checked).toContain(text)
  const locked = renderToStaticMarkup(<StepPanel step={step} graph={graph} live locked="Процесс в архиве." close={nothing} />)
  expect(locked).toContain('Процесс в архиве.')
  expect(locked).not.toContain('Удалить блок')
})
it('closes the agent of a process with letters and explains it', () => {
  const graph = templateGraph('letters', 'mail')
  const html = renderToStaticMarkup(<StepPanel step={graph.nodes[1]!} graph={graph} live edit={edit} close={nothing} />)
  expect(html).toContain('агент закрыт')
  expect(html).not.toContain('Спросит вас')
})
it('shows the servers of an agent and takes them away where they cannot work', () => {
  const agent = (graph: WorkflowDocument) => { const node = graph.nodes.find(item => item.type === 'agent')!; return { ...node, parameters: { ...node.parameters, servers: ['docs'] } } as GraphNode }
  const show = (graph: WorkflowDocument) => renderToStaticMarkup(<StepPanel step={agent(graph)} graph={replaceStep(graph, agent(graph))} live edit={edit} close={nothing} />)
  const plain = show(templateGraph('blank', 'plan'))
  expect(plain).toMatch(/<input[^>]*checked=""[^>]*>/)
  expect(plain).toContain('href="#/extensions/mcp"')
  const letters = show(templateGraph('letters', 'mail'))
  expect(letters).toContain('Убрать')
  expect(letters).not.toContain('Права инструментов')
})
it('offers every block with one line and names the place a block really takes', () => {
  const graph = templateGraph('letters', 'mail')
  const html = renderToStaticMarkup(<StepPalette graph={graph} after={graph.nodes[1]!.id} insert={nothing} close={nothing} />)
  expect(html).toContain('Встанет после «Сводка».')
  expect(html).toContain(stepBriefs.agent)
  // Letters are read once, at the beginning.
  expect(html).toMatch(/aria-disabled="true"[^>]*data-step="letters"|data-step="letters"[^>]*aria-disabled="true"/)
  expect(insertPlace(templateGraph('blank', 'plan'), 'letters', 'agent')).toBeNull()
})
it('shows a schedule as fields and an unusual one as its expression', () => {
  const panel = (cron: string) => renderToStaticMarkup(<StartPanel live trigger={{ kind: 'schedule', cron, timeZone: 'Europe/Moscow', catchUp: true }} update={nothing} close={nothing} />)
  expect(panel('30 8 * * 1-5')).toContain('value="08:30"')
  expect(panel('*/7 * * * *')).toContain('Выражение cron')
})

const graph = templateGraph('review', 'review')
const at = '2026-12-20T10:00:00.000Z', version = { revision: 3, digest: 'a'.repeat(64) }
const report = { ok: true, testId: 'x', id: 'review', version, finishedAt: at, summary: 'Два отчёта готовы.', steps: ['author', 'reviewer', 'gone'] } as unknown as WorkflowTestReport
it('names the blocks of a report as the person did', () => {
  const html = renderToStaticMarkup(<TestReport value={report} names={stepNames(graph)} />)
  expect(html).toContain('Автор → Проверка → gone')
})
it('shows the site, the task and the sign-in of a browser block and nothing empty before publishing', () => {
  const card = { id: 'c', version: 1, digest: 'd', createdAt: at, status: 'pending', content: {
    kind: 'publication', action: 'publish', workflowId: 'review', name: graph.name, project: 'personal', trigger: { kind: 'chat' }, version, previous: null, draft: version,
    author: { by: 'user', tool: 'editor' }, requester: { by: 'user', tool: 'editor' }, report, changes: ['Новый процесс'], channels: [], repositories: [], addresses: [], connections: [], codeNodes: [],
    agents: graph.nodes.filter(node => node.type === 'agent'), browser: { url: 'https://portal.example.ru/', task: 'Выпиши числа', signin: 'saved' } } } as unknown as PublicationCard
  const html = renderToStaticMarkup(<Publication item={card} onResult={nothing} />)
  for (const text of ['https://portal.example.ru/', 'Выпиши числа', 'Вход, сохранённый во встроенном браузере', 'Из чата', 'Автор · Аналитик', 'Опубликовать']) expect(html).toContain(text)
  expect(html).not.toMatch(/Нет<|учебн|вымышленн|Каналы|Репозитории/i)
  const mail = renderToStaticMarkup(<Publication item={{ ...card, content: { ...card.content, browser: undefined, mailbox: 'apple' } }} onResult={nothing} />)
  expect(mail).toContain('Apple Mail')
  expect([html, mail].map(text => text.includes('<details open=""><summary>Что изменилось'))).toEqual([false, true])
  expect(mail).not.toContain('Сайт')
  const served = card.content.agents.map((node, at) => ({ ...node, parameters: { ...node.parameters, servers: at ? ['docs'] : ['docs', 'tasks'] } }))
  expect(renderToStaticMarkup(<Publication item={{ ...card, content: { ...card.content, agents: served } }} onResult={nothing} />)).toContain('<dt>Серверы MCP</dt><dd>docs, tasks')
  expect(html).not.toContain('Серверы MCP')
  // What a block «Ожидание» reads is said before the person agrees, also on a first publication.
  const waits = renderToStaticMarkup(<Publication item={{ ...card, content: { ...card.content, browser: undefined, wait: { subject: { kind: 'page', url: 'https://portal.example.ru/plan?week=2', login: true },
    rule: { kind: 'contains', text: 'Готово' }, everyMinutes: 15, timeoutMinutes: 240 } } }} onResult={nothing} />)
  const [facts] = waits.split('<details')
  for (const text of ['https://portal.example.ru/plan?week=2', 'Ваш, из встроенного браузера', 'появится текст «Готово»', 'раз в 15 минут, не дольше 4 часа']) expect(facts).toContain(text)
  // A renewed approval: today's model beside each agent, and the old check said to be old.
  const profile = { id: graph.nodes[0]!.id, model: 'fast', effort: 'low', instruction: 'standard' } as const
  const renewed = renderToStaticMarkup(<Publication item={{ ...card, content: { ...card.content, memory: true, repositories: ['billing', 'web'], profiles: [profile], earlier: true } }} onResult={nothing} />)
  for (const text of ['<dt>Проект</dt><dd>personal', '<dt>Репозитории</dt><dd>billing, web', 'Агенты помнят прошлые прогоны', 'Аналитик · fast · усилие низкое', 'Проверка при прошлой публикации'])
    expect(renewed).toContain(text)
  expect(renewed).not.toContain('Проверка пройдена')
  const same = renderToStaticMarkup(<Publication item={{ ...card, content: { ...card.content, previous: { ...version, status: 'active' }, profiles: [{ ...profile, model: 'default' }] } }} onResult={nothing} />)
  expect(same).toContain('Аналитик · модель по умолчанию')
  expect(same).not.toContain('Было')
})
it('says the state of a process in the list in plain words', () => {
  const item = { id: 'a', name: 'А', draft: true, state: 'active' } as const
  expect(summaryState(item).text).toBe('Опубликован, есть новые правки')
  expect(summaryState({ ...item, state: 'offline' }).text).toBe('Черновик')
  expect(summaryState({ ...item, state: 'unavailable', blocked: 'rights' })).toEqual({ text: 'Нужно подтвердить', tone: 'waiting' })
})
