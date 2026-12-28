import type { ReactNode } from 'react'
import { TabPanel, Tabs } from '@flow/design-system'
import { ArrowBack } from './icons'

export const processTabs = { graph: 'Схема', runs: 'Прогоны', history: 'Версии' }
export type ProcessTab = keyof typeof processTabs

/** The page of one process: a pane as high as the window, its name and actions on top, the canvas or a list below. */
export function WorkflowFrame({ back = '#/processes', title, status, actions, tabs, tab = 'graph', onTab, tools, notices, children }: {
  back?: string; title: ReactNode; status?: ReactNode; actions?: ReactNode
  tabs?: readonly ProcessTab[]; tab?: ProcessTab; onTab?: (tab: ProcessTab) => void
  tools?: ReactNode; notices?: ReactNode; children: ReactNode
}) {
  return <section className="workflow-page">
    <header>
      <a className="flow-button" data-variant="icon" href={back} aria-label={back === '#/processes' ? 'Все процессы' : 'К процессу'} title={back === '#/processes' ? 'Все процессы' : 'К процессу'}><ArrowBack size={20} /></a>
      <div className="workflow-title">{title}{status && <p role="status">{status}</p>}</div>
      <div className="workflow-actions">{actions}</div>
    </header>
    {(tabs || tools) && <div className="workflow-bar">
      {tabs && onTab ? <Tabs label="Разделы процесса" panel="workflow-part" selected={tab} onSelect={onTab} items={tabs.map(id => ({ id, label: processTabs[id] }))} /> : <span />}
      <div className="workflow-tools">{tools}</div>
    </div>}
    {notices && <div className="workflow-notices">{notices}</div>}
    {tabs ? <TabPanel id="workflow-part" tab={tab} className={tab === 'graph' ? 'workflow-layout' : 'workflow-list'}>{children}</TabPanel> :
      <div className="workflow-layout">{children}</div>}
  </section>
}
