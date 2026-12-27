import { useEffect, useMemo, useRef } from 'react'
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, useNodesState, useNodesInitialized, useReactFlow, type Node, type NodeProps } from '@xyflow/react'
import type { RunDetail, TemplateTopology, WorkflowDocument } from '@flow/shared'
import { recordedStep } from './workflow-status'
import { Bot, Clock, Compass, Inbox as InboxIcon, MessageSquare, Science, ShieldCheck, Spline } from './icons'
import '@xyflow/react/dist/style.css'

interface Props {
  graph?: WorkflowDocument
  template?: TemplateTopology
  run?: RunDetail
  selected: string
  pick: (id: string) => void
  move?: (id: string, x: number, y: number) => void
}
type Tile = Node<{
  label: string; description: string; step: number; kind: string; highlighted: boolean
  pick: () => void; state?: string
}, 'tile'>
const types = { tile: Step }
const framing = { padding: '20px', maxZoom: 1.05 } as const
export const stateNames = { running: 'В работе', queued: 'В очереди', waiting: 'Ожидание', completed: 'Выполнено',
  failed: 'Ошибка', interrupted: 'Прерван', cancelled: 'Отменён' }

function Step({ data }: NodeProps<Tile>) {
  const Icon = data.kind === 'agent' ? Bot : data.kind === 'collect' ? Science :
    data.kind === 'draft' ? MessageSquare : data.kind === 'wait' || data.kind==='awaitReply' ? Clock :
    data.kind === 'approval' ? ShieldCheck : data.kind === 'browser' ? Compass : data.kind === 'letters' ? InboxIcon : Spline
  return <div className="workflow-tile" data-selected={data.highlighted} data-state={data.state}>
    <Handle type="target" position={Position.Left} />
    <button className="nodrag" type="button" aria-pressed={data.highlighted} onClick={data.pick}>
      <span><Icon size={21} />{String(data.step).padStart(2, '0')}</span>
      <strong>{data.label}</strong><small>{data.state ?? data.description}</small>
    </button>
    <Handle type="source" position={Position.Right} />
  </div>
}
const labels = { awaitReply:'Наблюдение', communicate:'Связь', collect: 'Источник', agent: 'Тред Codex', draft: 'Сообщение', wait: 'Наблюдение',
  approval: 'Одобрение', browser: 'Браузер', letters: 'Письма' }

function FitCanvas() {
  const ready = useNodesInitialized()
  const { fitView } = useReactFlow()
  const marker = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const root = marker.current?.closest('.workflow-canvas')
    if (!ready || !root) return
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { void fitView(framing) })
    })
    observer.observe(root)
    return () => { observer.disconnect(); cancelAnimationFrame(frame) }
  }, [ready, fitView])
  return <span ref={marker} hidden />
}

export function WorkflowCanvas({ graph, template, run, selected, pick, move }: Props) {
  const layout = useMemo(() => {
    const steps = graph?.nodes ?? template ?? []
    const nodes: Tile[] = steps.map((step, i) => {
      const recorded = run && (run.version && template ? run.steps[i + 1] : recordedStep(run.steps, step.id, !!graph))
      const x = 'position' in step ? step.position[0] : (i % 3) * 250
      const y = 'position' in step ? step.position[1] : Math.floor(i / 3) * 150
      return {
        id: step.id, position: { x, y }, type: 'tile', data: {
          step: i + 1, label: step.name, kind: 'type' in step ? step.type : 'template',
          description: 'type' in step ? labels[step.type] : 'Шаблон',
          state: recorded && stateNames[recorded.status], highlighted: selected === step.id, pick: () => pick(step.id),
        },
      }
    })
    const edges = steps.flatMap((step, i) => {
      const targets = 'next' in step ? step.next : steps[i + 1] ? [steps[i + 1]!.id] : []
      return targets.map((target, index) => ({
        id: step.id + ':' + target + ':' + index, source: step.id, target,
        type: 'smoothstep', markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
      }))
    })
    return { nodes, edges }
  }, [graph, template, run, selected, pick])
  const [nodes, setNodes, onNodesChange] = useNodesState(layout.nodes)
  useEffect(() => { setNodes(layout.nodes) }, [layout, setNodes])
  return <section className="workflow-canvas" aria-label="Граф процесса">
    <ReactFlow nodes={nodes} edges={layout.edges} nodeTypes={types} onNodesChange={onNodesChange}
      onNodeClick={(_event, node) => pick(node.id)} nodesConnectable={false} nodesDraggable={!!move}
      onNodeDragStop={(_event, node) => move?.(node.id, Math.round(node.position.x), Math.round(node.position.y))}
      nodesFocusable={false} edgesFocusable={false} elementsSelectable={false} deleteKeyCode={null}
      fitView fitViewOptions={framing} minZoom={0.15} maxZoom={1.6}
      ariaLabelConfig={{ 'controls.zoomIn.ariaLabel': 'Увеличить', 'controls.zoomOut.ariaLabel': 'Уменьшить',
        'controls.fitView.ariaLabel': 'Показать всю схему', 'controls.ariaLabel': 'Масштаб схемы' }}>
      <FitCanvas /><Background gap={18} size={1.1} /><Controls showInteractive={false} fitViewOptions={framing} />
    </ReactFlow>
  </section>
}
