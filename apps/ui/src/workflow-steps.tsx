import { Button, Card, Chip, Field } from '@flow/design-system'
import { connectSteps, type GraphNode, type RunDetail, type TemplateTopology, type WorkflowDocument } from '@flow/shared'
import { ArrowUp, Bot, Trash2 } from './icons'
import { WorkflowCanvas } from './workflow-canvas'

type Props = {
  graph?: WorkflowDocument
  template?: TemplateTopology
  run?: RunDetail
  selected: string
  pick: (id: string) => void
  edit?: (graph: WorkflowDocument) => void
}

export function WorkflowSteps({ graph, template, run, selected, pick, edit }: Props) {
  const nodes = graph?.nodes ?? []
  const index = nodes.findIndex(node => node.id === selected)
  const step = nodes[index]
  const builtin = template?.find(item => item.id === selected)
  const agents = nodes.filter(node => node.type === 'agent')
  function change(sequence: GraphNode[]) {
    if (graph && edit) edit({ ...graph, nodes: sequence, connections: connectSteps(sequence) })
  }
  function update(next: GraphNode) {
    change(nodes.map(node => node.id === next.id ? next : node))
  }
  const first = nodes[0]?.type === 'collect' ? 1 : 0
  const lastIndex = nodes.length - (nodes.at(-1)?.type === 'draft' ? 2 : 1)
  function reorder(to: number) {
    if (!step || to < first || to > lastIndex) return
    const order = nodes.slice()
    order.splice(index, 1)
    order.splice(to, 0, step)
    change(order.map((node, i) => ({ ...node, position: nodes[i]!.position })))
  }
  function insert() {
    const last = nodes.at(-1)
    if (!last || !edit || nodes.length >= 24) return
    let n = 1
    while (nodes.some(node => node.id === 'review-' + n || node.name === 'Проверка ' + n)) ++n
    const extra: GraphNode = { id: 'review-' + n, name: 'Проверка ' + n, type: 'agent', position: last.position,
      parameters: { role: 'reviewer', model: 'default', prompt: 'Проверь сводку и сохрани важные детали.' } }
    const position: [number, number] = [last.position[0] + 250, last.position[1]]
    change(last.type === 'draft' ? [...nodes.slice(0, -1), extra, { ...last, position }] : [...nodes, { ...extra, position }])
    pick(extra.id)
  }
  const move = (id: string, x: number, y: number) => {
    const node = nodes.find(item => item.id === id)
    if (node) update({ ...node, position: [x, y] })
  }

  return <div className="workflow-layout">
    <WorkflowCanvas key={nodes.length} {...{ graph, template, run, selected, pick }} move={edit ? move : undefined} />
    <Card className="workflow-inspector" aria-label="Параметры шага">
      {builtin ? <>
        <Chip>Шаблон PAY-241</Chip>
        <h3>{builtin.name}</h3><p>Этап встроенного процесса «Разбор ошибок». Шаблон доступен только для чтения.</p>
        {builtin.next.length > 0 && <strong>Далее</strong>}
        {builtin.next.map(id => <Button key={id} variant="tonal" onClick={() => pick(id)}>
          {template?.find(step => step.id === id)?.name}</Button>)}
      </> : step && graph ? <>
        <div className="workflow-actions"><Chip>Шаг {index + 1} из {nodes.length}</Chip>
          {edit && step.type === 'agent' && <>
            <Button variant="icon" aria-label="На шаг раньше" disabled={index <= first} onClick={() => reorder(index - 1)}><ArrowUp /></Button>
            <Button variant="icon" aria-label="На шаг позже" disabled={index >= lastIndex} onClick={() => reorder(index + 1)}>
              <span className="workflow-down"><ArrowUp /></span></Button>
            <Button variant="icon" aria-label="Удалить шаг" disabled={agents.length < 2} onClick={() => {
              change(nodes.filter(node => step.id !== node.id))
              pick((nodes[index - 1] ?? nodes[index + 1])!.id)
            }}><Trash2 size={20} /></Button>
          </>}
        </div>
        <h3>{step.name}</h3>
        {step.type === 'agent' && <>
          <label>Модель Codex<Field value={step.parameters.model} maxLength={80} readOnly={!edit}
            onChange={event => update({ ...step, parameters: { ...step.parameters, model: event.target.value } })} /></label>
          <label>Инструкция<textarea rows={4} value={step.parameters.prompt} maxLength={2000} readOnly={!edit}
            onChange={event => update({ ...step, parameters: { ...step.parameters, prompt: event.target.value } })} /></label>
        </>}
        {step.type === 'collect' && <>
          <label>Проект<Field value={graph.project} readOnly={!edit} onChange={event => edit?.({ ...graph, project: event.target.value })} /></label>
          <p>Подключение · {step.parameters.connection}</p>
        </>}
        {step.type === 'draft' && <>
          <label>Канал<Field readOnly={!edit} value={step.parameters.channel}
            onChange={event => update({ ...step, parameters: { ...step.parameters, channel: event.target.value } })} /></label>
          <p>Сообщение останется в черновиках. Отправка требует отдельного решения.</p>
        </>}
        {step.type === 'wait' && <p>Ждать {step.parameters.target} до {step.parameters.timeoutMinutes} мин.</p>}
        {edit && <Button variant="tonal" disabled={nodes.length >= 24} onClick={insert}><Bot size={20} />Добавить проверку</Button>}
      </> : <p>Выберите шаг на схеме.</p>}
    </Card>
  </div>
}
