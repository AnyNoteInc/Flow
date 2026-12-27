import { useCallback, useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { Background, BaseEdge, Controls, EdgeLabelRenderer, getSmoothStepPath, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider,
  useNodesState, useReactFlow, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react'
import { moveStep, offeredSteps, orderIssue, places, removedStep, stepCatalog, type GraphNode, type OfferedStep, type StepType, type TemplateTopology,
  type WorkflowDocument, type WorkflowTrigger } from '@flow/shared'
import { Add, Bot, CheckCircle2, CircleAlert, Clock, Compass, Flag, Inbox, Mail, MessageSquare, Play, ShieldCheck, Spline, type MaterialIcon } from './icons'
import { observedKinds } from './observation-text'
import { blockStates, type BlockState } from './run-labels'
import { roleNames } from './setting-groups'
import { scheduleText } from './trigger-text'
import { waitsForNothing } from './wait-fields'
import '@xyflow/react/dist/style.css'

/** The start is drawn as the first tile but is not a block of the graph. «@» keeps the id outside workflowKey. */
export const startTile = '@start'
const endTile = '@end'
export const stepMime = 'application/x-flow-step'
const width = 192, height = 60, gap = 250

const stepIcons: Record<StepType, MaterialIcon> = { letters: Mail, agent: Bot, browser: Compass, draft: Flag, collect: Inbox, wait: Clock,
  awaitReply: Clock, communicate: MessageSquare, approval: ShieldCheck }
export const triggerIcons: Record<WorkflowTrigger['kind'], MaterialIcon> = { manual: Play, schedule: Clock, chat: MessageSquare, event: Inbox, message: Inbox }
export const stepIcon = (type: StepType) => stepIcons[type]
/** The setting a person knows the block by, on its tile. */
function stepNote(step: GraphNode, live: boolean) {
  if (removedStep(step, live)) return 'Не работает'
  switch (step.type) {
    case 'agent': return roleNames[step.parameters.role]
    case 'letters': return step.parameters.source === 'apple' ? 'Apple Mail' : 'Exchange через okno'
    case 'browser': return URL.parse(step.parameters.url)?.host || 'Сайт не указан'
    case 'draft': return { run: 'В прогоне', memory: 'В прогоне и в памяти' }[step.parameters.channel] ?? 'Черновик · ' + step.parameters.channel
    case 'wait': return !('subject' in step.parameters) ? stepCatalog.wait.title : waitsForNothing(step.parameters) ? 'Не выбрано, чего ждать' : observedKinds[step.parameters.subject.kind]
    default: return stepCatalog[step.type].title
  }
}
function triggerNote(trigger: WorkflowTrigger) {
  return { manual: 'Вручную', chat: 'Из чата', event: 'По событию', message: 'По сообщению' }[trigger.kind as 'manual'] ?? scheduleText(trigger as { cron: string })
}

type TileData = { label: string; note: string; icon: MaterialIcon; start?: boolean; state?: BlockState; problem?: string; editable: boolean; pick: () => void }
type Tile = Node<TileData, 'tile'>
type End = Node<{ add: () => void; after: string }, 'end'>
type Link = Edge<{ after: string; add?: () => void }, 'link'>
export interface CanvasEdit {
  change: (graph: WorkflowDocument) => void
  /** Opens the palette for the place after this block; null is the beginning. */
  add: (after: string | null) => void
  drop: (type: OfferedStep, at: { x: number; y: number }) => void
  remove: (id: string) => void
  duplicate: (id: string) => void
  /** One place earlier or later in the chain. */
  shift: (id: string, by: -1 | 1) => void
  refuse: (reason: string) => void
}
interface CanvasProps { selected: string; pick: (id: string) => void; states?: ReadonlyMap<string, BlockState> }
interface GraphProps extends CanvasProps {
  graph: WorkflowDocument
  live: boolean
  /** What is wrong with a block, by its id. */
  problems?: ReadonlyMap<string, string>
  /** Absent while the process may not change: the canvas is then for reading only. Keep the object stable. */
  edit?: CanvasEdit
}

function Step({ data, id, selected }: NodeProps<Tile>) {
  const { icon: Icon, state, problem, start } = data
  const Mark = state === 'completed' ? CheckCircle2 : problem || state === 'failed' ? CircleAlert : undefined
  return <div className="workflow-tile" data-selected={selected} data-start={start} data-state={state} data-problem={!!problem || undefined}>
    {!start && <Handle type="target" position={Position.Left} isConnectable={data.editable} />}
    <button type="button" data-tile={id} aria-pressed={selected} title={data.label} onClick={data.pick}>
      <span className="workflow-tile-icon"><Icon size={20} /></span>
      <span><strong>{data.label}</strong><small>{problem ?? (state ? blockStates[state] : data.note)}</small></span>
      {state === 'running' ? <span className="workflow-spin" /> : Mark && <Mark size={20} />}
    </button>
    <Handle type="source" position={Position.Right} isConnectable={data.editable} />
  </div>
}
function Plus({ add, after }: { add: () => void; after: string }) {
  const label = 'Добавить блок после «' + after + '»'
  return <button type="button" className="workflow-plus nodrag nopan" aria-label={label} title={label} onClick={add}><Add size={18} /></button>
}
function EndOfChain({ data }: NodeProps<End>) {
  return <><Handle type="target" position={Position.Left} isConnectable={false} /><Plus {...data} /></>
}
function StepLink({ id, data, markerEnd, ...ends }: EdgeProps<Link>) {
  const [path, x, y] = getSmoothStepPath(ends)
  return <>
    <BaseEdge id={id} path={path} markerEnd={markerEnd} />
    {data?.add && <EdgeLabelRenderer>
      <div className="workflow-plus-place" style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}><Plus add={data.add} after={data.after} /></div>
    </EdgeLabelRenderer>}
  </>
}
const nodeTypes = { tile: Step, end: EndOfChain }, edgeTypes = { link: StepLink }
const arrow = { type: MarkerType.ArrowClosed, width: 16, height: 16 }
/** The place of a tile in the chain, for `moveStep`. */
const place = (id: string) => id === startTile ? null : id

function Canvas({ nodes: layout, edges, selected, graph, edit, label }: { nodes: (Tile | End)[]; edges: Link[]; selected: string; graph?: WorkflowDocument; edit?: CanvasEdit; label: string }) {
  const flow = useReactFlow()
  /** The person moved the view: it is theirs from now on. */
  const touched = useRef(false)
  const root = useRef<HTMLElement>(null)
  const [nodes, setNodes, onNodesChange] = useNodesState<Tile | End>(layout)
  // Keep what the library measured: a tile without `measured` is hidden for a frame.
  useEffect(() => { setNodes(current => layout.map(node => ({ ...current.find(item => item.id === node.id), ...node }) as Tile | End)) }, [layout, setNodes])

  const latest = useRef({ layout, selected })
  latest.current = { layout, selected }
  /** The whole chain when it stays readable, otherwise its beginning, and always the chosen block. */
  const settle = useCallback(() => {
    const box = root.current?.getBoundingClientRect()
    if (!box?.width) return
    const { layout: tiles, selected: chosen } = latest.current
    const xs = tiles.map(tile => tile.position.x), ys = tiles.map(tile => tile.position.y)
    const left = Math.min(...xs), top = Math.min(...ys), wide = Math.max(...xs) + width - left, tall = Math.max(...ys) + height - top
    const pad = 14, whole = Math.min((box.width - 2 * pad) / wide, (box.height - 2 * pad) / tall, 1), fits = whole >= .72
    let { x, y, zoom } = flow.getViewport()
    if (!touched.current) {
      zoom = fits ? whole : .85
      x = fits ? (box.width - wide * zoom) / 2 - left * zoom : pad - left * zoom
      y = (box.height - tall * zoom) / 2 - top * zoom
    }
    const tile = tiles.find(item => item.id === chosen)
    if (tile) {
      const tileX = tile.position.x * zoom + x, tileY = tile.position.y * zoom + y
      if (tileX < 8 || tileX + width * zoom > box.width - 8) x = box.width / 2 - (tile.position.x + width / 2) * zoom
      if (tileY < 8 || tileY + height * zoom > box.height - 8) y = box.height / 2 - (tile.position.y + height / 2) * zoom
    }
    void flow.setViewport({ x, y, zoom })
  }, [flow])
  useEffect(() => {
    if (!root.current) return
    const observer = new ResizeObserver(settle)
    observer.observe(root.current)
    return () => observer.disconnect()
  }, [settle])
  useEffect(settle, [selected, layout.length, settle])

  /** Dragging a link from A to B means «B goes right after A»: the graph stays one chain. */
  const linked = (source: string, target: string) => !graph || source === target || target === startTile ? graph : moveStep(graph, target, place(source))
  function keys(event: KeyboardEvent<HTMLElement>) {
    const id = (event.target as HTMLElement).dataset.tile
    if (!id) return
    const order = layout.filter(tile => tile.type === 'tile').map(tile => tile.id), at = order.indexOf(id)
    const side = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
    const meta = event.metaKey || event.ctrlKey
    if (side && !meta) {
      if (event.altKey) { if (id !== startTile) edit?.shift(id, side) } else focusTile(order[at + side])
    } else if (edit && id !== startTile && !meta && (event.key === 'Backspace' || event.key === 'Delete')) edit.remove(id)
    else if (edit && id !== startTile && meta && event.code === 'KeyD') edit.duplicate(id)
    else return
    event.preventDefault()
  }
  return <section ref={root} className="workflow-canvas" aria-label={label} onKeyDown={keys}
    onDragOver={event => { if (edit && event.dataTransfer.types.includes(stepMime)) event.preventDefault() }}
    onDrop={event => {
      const type = event.dataTransfer.getData(stepMime)
      if (!edit || !type) return
      event.preventDefault()
      edit.drop(type as OfferedStep, flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }))
    }}>
    <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} onNodesChange={onNodesChange}
      onMoveStart={event => { if (event) touched.current = true }} nodesDraggable={!!edit} nodeDragThreshold={6} snapToGrid snapGrid={[10, 10]}
      onNodeDragStop={(_event, node) => { if (graph && edit) edit.change({ ...graph, nodes: graph.nodes.map(step => step.id === node.id
        ? { ...step, position: [Math.round(node.position.x), Math.round(node.position.y)] } : step) }) }}
      nodesConnectable={!!edit} connectOnClick={false} connectionRadius={70}
      isValidConnection={({ source, target }) => { const next = linked(source, target); return !!next && next !== graph && !orderIssue(next, next.nodes) }}
      onConnect={({ source, target }) => { const next = linked(source, target); if (next) edit?.change(next) }}
      onConnectEnd={(_event, { fromNode, fromHandle, toNode, isValid }) => {
        if (!edit || !fromNode || isValid) return
        const start = fromHandle?.type === 'source'
        if (!toNode) return void (start && edit.add(place(fromNode.id)))
        const next = start ? linked(fromNode.id, toNode.id) : linked(toNode.id, fromNode.id), reason = next && orderIssue(next, next.nodes)
        if (reason) edit.refuse(reason)
      }}
      selectionKeyCode={null} multiSelectionKeyCode={null} elementsSelectable={false} deleteKeyCode={null} nodesFocusable={false} edgesFocusable={false} minZoom={0.2} maxZoom={1.5}
      ariaLabelConfig={{ 'controls.zoomIn.ariaLabel': 'Увеличить', 'controls.zoomOut.ariaLabel': 'Уменьшить',
        'controls.fitView.ariaLabel': 'Показать всю схему', 'controls.ariaLabel': 'Масштаб схемы' }}>
      <Background gap={20} size={1.2} />
      <Controls showInteractive={false} orientation="horizontal" fitViewOptions={{ padding: '32px', maxZoom: 1 }} onFitView={() => { touched.current = false }} />
    </ReactFlow>
  </section>
}

/** Moves the keyboard to a tile. A new one appears some frames later and is hidden until the library has measured it. */
export function focusTile(id?: string, frames = 20) {
  if (id && frames) requestAnimationFrame(() => {
    const tile = document.querySelector<HTMLElement>('[data-tile="' + CSS.escape(id) + '"]')
    tile?.focus()
    if (!tile || document.activeElement !== tile) focusTile(id, frames - 1)
  })
}

/** The process as a chain of tiles, with its start as the first one. */
export function WorkflowCanvas({ graph, live, selected, pick, problems, states, edit }: GraphProps) {
  const layout = useMemo(() => {
    const [x, y] = graph.nodes[0]!.position
    const tile = (id: string, position: { x: number; y: number }, data: Omit<TileData, 'editable' | 'pick' | 'problem' | 'state'>): Tile => ({ id, type: 'tile', position,
      draggable: !!edit && id !== startTile, selected: selected === id, data: { ...data, problem: problems?.get(id), state: states?.get(id), editable: !!edit, pick: () => pick(id) } })
    const nodes = [tile(startTile, { x: x - gap, y }, { label: 'Запуск', note: triggerNote(graph.trigger), icon: triggerIcons[graph.trigger.kind], start: true }),
      ...graph.nodes.map(step => tile(step.id, { x: step.position[0], y: step.position[1] }, { label: step.name, note: stepNote(step, live), icon: stepIcons[step.type] }))]
    const open = new Set(edit ? offeredSteps.flatMap(type => places(graph, type)) : [])
    const add = (id: string) => edit && open.has(place(id)) ? () => edit.add(place(id)) : undefined
    const edges = nodes.slice(1).map((next, i): Link => ({ id: nodes[i]!.id + ':' + next.id, source: nodes[i]!.id, target: next.id, type: 'link',
      data: { after: nodes[i]!.data.label, add: add(nodes[i]!.id) } }))
    const last = nodes.at(-1)!, more = add(last.id)
    if (!more) return { nodes, edges }
    const end: End = { id: endTile, type: 'end', position: { x: last.position.x + width + 40, y: last.position.y + height / 2 - 16 }, draggable: false, data: { add: more, after: last.data.label } }
    return { nodes: [...nodes, end], edges: [...edges, { id: last.id + ':' + endTile, source: last.id, target: endTile, type: 'link', data: { after: '' } } satisfies Link] }
  }, [graph, live, selected, pick, problems, states, edit])
  return <ReactFlowProvider><Canvas {...layout} {...{ graph, edit, selected }} label="Граф процесса" /></ReactFlowProvider>
}

/** A built-in process that is not a chain, for reading only. */
export function TemplateCanvas({ template, selected, pick, states }: CanvasProps & { template: TemplateTopology }) {
  const layout = useMemo(() => ({
    nodes: template.map((step, i): Tile => ({ id: step.id, type: 'tile', position: { x: (i % 3) * gap, y: Math.floor(i / 3) * 130 }, draggable: false, selected: selected === step.id,
      data: { label: step.name, note: 'Встроенный блок', icon: Spline, state: states?.get(step.id), editable: false, pick: () => pick(step.id) } })),
    edges: template.flatMap(step => step.next.map((target): Link => ({ id: step.id + ':' + target, source: step.id, target, type: 'link', markerEnd: arrow, data: { after: step.name } }))),
  }), [template, selected, pick, states])
  return <ReactFlowProvider><Canvas {...layout} selected={selected} label="Граф процесса" /></ReactFlowProvider>
}
