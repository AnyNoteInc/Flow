import { instructionPresets, type GraphNode, type WorkflowTestReport } from '@flow/shared'
import { CheckCircle2 } from './icons'
import './workflow.css'

const efforts = { low: 'низкое', medium: 'среднее', high: 'высокое' }
export const stepNames = ({ nodes }: { nodes: readonly Pick<GraphNode, 'id' | 'name'>[] }): ReadonlyMap<string, string> => new Map(nodes.map(node => [node.id, node.name]))
export const profileText = ({ model, effort, instruction }: NonNullable<WorkflowTestReport['profiles']>[number]) =>
  (model === 'default' ? 'модель по умолчанию' : model) + ' · усилие ' + efforts[effort] + (instruction !== 'standard' ? ' · ' + instructionPresets[instruction] : '')
/** What the check of a version showed. `names`: its blocks as the person named them. `earlier`: it was done for a former publication. */
export function TestReport({ value, names, earlier }: { value: WorkflowTestReport; names: ReadonlyMap<string, string>; earlier?: boolean }) {
  return <section className="workflow-report" aria-label="Отчёт о проверке">
    <h3><CheckCircle2 size={20} />{earlier ? 'Проверка при прошлой публикации' : 'Проверка пройдена'}</h3>
    {earlier && <p>Для этого решения процесс не проверяли заново. Модели и усилие могли с тех пор измениться.</p>}
    <p>{value.summary}</p>
    <details><summary>Подробнее</summary>
      <dl>
        <div><dt>Когда</dt><dd>{new Date(value.finishedAt).toLocaleString('ru-RU')} · Версия {value.version.revision}</dd></div>
        <div><dt>Блоки</dt><dd>{value.steps.map(id => names.get(id) ?? id).join(' → ')}</dd></div>
        {value.profiles?.map(profile => <div key={profile.id}><dt>{names.get(profile.id) ?? profile.id}</dt>
          <dd>{profileText(profile)}</dd></div>)}
      </dl>
    </details>
  </section>
}
