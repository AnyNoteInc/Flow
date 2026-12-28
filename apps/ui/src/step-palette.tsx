import { offeredSteps, placeAt, places, stepBriefs, stepCatalog, whyNot, type OfferedStep, type WorkflowDocument } from '@flow/shared'
import { SidePanel } from './side-panel'
import { stepIcon, stepMime } from './workflow-canvas'

/** Far to the right: without a chosen place a block goes to the end. */
const chainEnd = { x: 1e5, y: 0 }
/** The place a new block takes: the asked one, or the nearest its kind may stand at. */
export function insertPlace(graph: WorkflowDocument, type: OfferedStep, wanted?: string | null, at = chainEnd) {
  return wanted !== undefined && places(graph, type).includes(wanted) ? wanted : placeAt(graph, type, at)
}
/** Said only when the block will not stand where the person pressed «+». */
function elsewhere(graph: WorkflowDocument, type: OfferedStep, wanted?: string | null) {
  const place = insertPlace(graph, type, wanted)
  if (wanted === undefined || place === undefined || place === wanted) return
  return place === null ? 'Встанет первым.' : place === graph.nodes.at(-1)?.id ? 'Встанет последним.' :
    'Встанет после «' + graph.nodes.find(node => node.id === place)?.name + '».'
}

export function StepPalette({ graph, after, insert, close }: {
  graph: WorkflowDocument; after?: string | null; insert: (type: OfferedStep, after?: string | null) => void; close: () => void
}) {
  const previous = after === null ? 'Запуск' : graph.nodes.find(node => node.id === after)?.name
  return <SidePanel title="Новый блок" note={after === undefined ? 'Нажмите на блок или перетащите его на схему.' : 'Встанет после «' + previous + '».'} close={close}>
    <div className="step-palette">
      {offeredSteps.map((type, i) => {
        const Icon = stepIcon(type), refused = whyNot(graph, type), other = elsewhere(graph, type, after)
        return <button key={type} type="button" data-step={type} aria-disabled={!!refused} draggable={!refused} autoFocus={i === 0}
          onDragStart={event => event.dataTransfer.setData(stepMime, type)} onClick={() => { if (!refused) insert(type, after) }}>
          <span className="workflow-tile-icon"><Icon size={20} /></span>
          <span><strong>{stepCatalog[type].title}</strong><small>{refused ?? stepBriefs[type]}{!refused && other && ' ' + other}</small></span>
        </button>
      })}
    </div>
  </SidePanel>
}
