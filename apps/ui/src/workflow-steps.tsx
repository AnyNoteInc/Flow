import { Button, Card, Chip, Field, Option, Select } from '@flow/design-system'
import { closedAgentText, connectSteps, jiraChannel, mailSource, observedWait, resultPlace, ruleText, stepCatalog, subjectText, type GraphNode, type RunDetail, type TemplateTopology, type WorkflowDocument } from '@flow/shared'
import { ArrowUp, Bot, Clock, Compass, ShieldCheck, Trash2 } from './icons'
import { roleNames } from './setting-groups'
import { channelNames } from './comm-data'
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
  const messaging = nodes.some(n=>n.type==='communicate')
  const builtin = template?.find(item => item.id === selected)
  const agents = nodes.filter(node => node.type === 'agent')
  function change(sequence: GraphNode[]) {
    if (graph && edit) edit({ ...graph, nodes: sequence, connections: connectSteps(sequence) })
  }
  function update(next: GraphNode) {
    change(nodes.map(node => node.id === next.id ? next : node))
  }
  const letters = !!graph && !!mailSource(graph)
  const first = nodes[0]?.type === 'collect' || nodes[0]?.type === 'letters' ? 1 : 0
  const waiting = nodes.some(node => node.type === 'wait' || node.type==='awaitReply')
  const lastIndex = nodes.length - (nodes.at(-1)?.type === 'draft' ? 2 : 1) - Number(waiting)
  function reorder(to: number) {
    if (!step || to < first || to > lastIndex) return
    const order = nodes.slice()
    order.splice(index, 1)
    order.splice(to, 0, step)
    change(order.map((node, i) => ({ ...node, position: nodes[i]!.position })))
  }
  function insert(reply = false) {
    const at = reply ? nodes.length - 1 : lastIndex + 1
    const last = nodes[at] ?? nodes.at(-1)
    if (!last || !edit || nodes.length >= 24) return
    let n = 1
    while (nodes.some(node => node.id === 'review-' + n || node.name === 'Проверка ' + n)) ++n
    const extra: GraphNode = reply ? { id: 'response', name: 'Ожидание ответа', type: 'wait', position: last.position,
      parameters: { source: 'gitlab', target: 'mr-17', timeoutMinutes: 1440 } } : { id: 'review-' + n, name: 'Проверка ' + n, type: 'agent', position: last.position,
      parameters: { role: 'reviewer', model: 'default', prompt: 'Проверь сводку и сохрани важные детали.' } }
    const shift = (node: GraphNode): GraphNode => ({ ...node, position: [node.position[0] + 250, node.position[1]] })
    change([...nodes.slice(0, at), at === nodes.length ? shift(extra) : extra, ...nodes.slice(at).map(shift)])
    pick(extra.id)
  }
  // Team workflows only: an approval right after the selected agent step.
  function approve() {
    if (!step || step.type !== 'agent' || !edit || nodes.length >= 24 || nodes[index + 1]?.type === 'approval') return
    let n = 1
    while (nodes.some(node => node.id === 'approval-' + n || node.name === 'Одобрение ' + n)) ++n
    const extra: GraphNode = { id: 'approval-' + n, name: 'Одобрение ' + n, type: 'approval', position: step.position, parameters: {} }
    const shift = (node: GraphNode): GraphNode => ({ ...node, position: [node.position[0] + 250, node.position[1]] })
    change([...nodes.slice(0, index + 1), shift(extra), ...nodes.slice(index + 1).map(shift)])
    pick(extra.id)
  }
  // S7-09: one browser step, before the message, on this computer only.
  const browsing = nodes.some(node => node.type === 'browser')
  function browse() {
    const at = lastIndex + 1
    const last = nodes[at] ?? nodes.at(-1)
    if (!last || !edit || browsing || nodes.length >= 24) return
    const extra: GraphNode = { id: 'browser', name: 'Браузер', type: 'browser', position: last.position,
      parameters: { url: '', task: '', signin: 'saved' } }
    const shift = (node: GraphNode): GraphNode => ({ ...node, position: [node.position[0] + 250, node.position[1]] })
    change([...nodes.slice(0, at), extra, ...nodes.slice(at).map(shift)])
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
        <Chip>Встроенный шаблон</Chip>
        <h3>{builtin.name}</h3><p>Этап встроенного процесса «Разбор ошибок». Шаблон доступен только для чтения.</p>
        {builtin.next.length > 0 && <strong>Далее</strong>}
        {builtin.next.map(id => <Button key={id} variant="tonal" onClick={() => pick(id)}>
          {template?.find(step => step.id === id)?.name}</Button>)}
      </> : step && graph ? <>
        <div className="workflow-actions"><Chip>Шаг {index + 1} из {nodes.length}</Chip>
          {edit && !messaging && step.type === 'agent' && <>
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
          <label>Роль<Select className="flow-field" value={step.parameters.role} disabled={!edit || messaging}
            onChange={next => update({ ...step, parameters: { ...step.parameters, role: next as keyof typeof roleNames } })}>
            {Object.entries(roleNames).map(([role, name]) => <Option key={role} value={role}>{name}</Option>)}
          </Select></label>
          <label>Модель Codex<Field value={step.parameters.model} maxLength={80} readOnly={!edit}
            onChange={event => update({ ...step, parameters: { ...step.parameters, model: event.target.value } })} /></label>
          <label>Инструкция<textarea rows={4} value={step.parameters.prompt} maxLength={2000} readOnly={!edit}
            onChange={event => update({ ...step, parameters: { ...step.parameters, prompt: event.target.value } })} /></label>
          {letters && <p>{closedAgentText}</p>}
        </>}
        {step.type === 'letters' && <>
          <p>{stepCatalog.letters.does}</p>
          <label>Почта<Select className="flow-field" value={step.parameters.source} disabled={!edit}
            onChange={next => update({ ...step, parameters: { ...step.parameters, source: next as typeof step.parameters.source } })}>
            <Option value="apple">Apple Mail</Option><Option value="okno">Exchange через okno</Option>
          </Select></label>
          <label>Срок<Select className="flow-field" value={step.parameters.since} disabled={!edit}
            onChange={next => update({ ...step, parameters: { ...step.parameters, since: next as typeof step.parameters.since } })}>
            <Option value="run">С прошлого прогона</Option><Option value="day">Последние сутки</Option>
          </Select></label>
        </>}
        {step.type === 'collect' && <>
          <label>Проект<Field value={graph.project} readOnly={!edit} onChange={event => edit?.({ ...graph, project: event.target.value })} /></label>
          <p>Подключение · {step.parameters.connection}</p>
        </>}
        {step.type==='communicate' && graph.trigger.kind==='message' && <>
          <p>{channelNames[graph.trigger.source]} · {graph.trigger.connection} · {graph.trigger.scope}</p>
          <label>Получатель<Select className="flow-field" disabled={!edit} value={step.parameters.target}
            onChange={next => update({...step,parameters:next==='notice' ?
              {target:'notice',connection:'mm-notices',room:'pay-dev'} : {target:'origin'}})}>
            <Option value="origin">Исходная беседа</Option>
            <Option value="notice" disabled={waiting}>Бот Mattermost · #pay-dev</Option>
          </Select></label>
          <p>{step.parameters.target==='origin' ? 'Аналитик получит фрагмент вопроса без доступа к памяти и инструментам.' :
            'Бот попросит уточнить срок. Текст личной переписки останется в исходной беседе.'}</p>
          <p>Каждая отправка требует решения во «Входящих». Пробный прогон только проверяет шаги.</p>
        </>}
        {step.type === 'draft' && <>
          {messaging && graph.trigger.kind === 'message' ?
            <p>Канал напоминания · {channelNames[graph.trigger.source]}. Изменить его можно в разделе «Способ запуска».</p> :
            resultPlace.safeParse(step.parameters.channel).success ? <label>Куда положить итог<Select className="flow-field" value={step.parameters.channel} disabled={!edit}
              onChange={channel => update({ ...step, parameters: { ...step.parameters, channel } })}>
              <Option value="run">Показать в прогоне</Option><Option value="memory">Предложить в память процесса</Option>
            </Select></label> :
            <label>Канал<Field readOnly={!edit} value={step.parameters.channel}
              onChange={event => update({ ...step, parameters: { ...step.parameters, channel: event.target.value } })} /></label>}
          <p>{resultPlace.safeParse(step.parameters.channel).success ? stepCatalog.draft.does + ' ' + stepCatalog.draft.asks : step.parameters.channel === jiraChannel ? 'Если процесс запустило событие задачи Jira, во «Входящих» появится комментарий к ней. Отправка требует отдельного решения.' :
            'Сообщение останется в черновиках. Отправка требует отдельного решения. Канал jira готовит комментарий к задаче Jira, с которой начался процесс.'}</p>
        </>}
        {step.type==='awaitReply' && <>
          <p>Следим за ответом собеседника после подтверждённой доставки. Ожидание освободит слот.</p>
          <label>Срок в секундах<Field type="number" min={1} max={31536000} value={step.parameters.timeoutSeconds||''}
            readOnly={!edit} onChange={e=>update({...step,parameters:{timeoutSeconds:Number(e.target.value)}})}/></label>
          <p>Ответ останется в беседе. При истечении срока предложим напоминание. Тест имитирует ответ.</p>
          {edit && <Button variant="text" onClick={()=>{change(nodes.slice(0,2));pick(nodes[1]!.id)}}>
            <Trash2 size={18}/>Убрать ожидание и напоминание</Button>}
        </>}
        {step.type === 'browser' && <>
          <label>Адрес<Field type="url" value={step.parameters.url} maxLength={2048} readOnly={!edit} placeholder="https://portal.example.ru/"
            onChange={event => update({ ...step, parameters: { ...step.parameters, url: event.target.value.trim() } })} /></label>
          <label>Задача<textarea rows={4} value={step.parameters.task} maxLength={2000} readOnly={!edit}
            placeholder="Что сделать на сайте. Без ссылок: адрес задаётся выше."
            onChange={event => update({ ...step, parameters: { ...step.parameters, task: event.target.value } })} /></label>
          <label>Способ входа<Select className="flow-field" value={step.parameters.signin} disabled={!edit}
            onChange={next => update({ ...step, parameters: { ...step.parameters, signin: next as typeof step.parameters.signin } })}>
            <Option value="saved">Сохранённый вход</Option>
            <Option value="account">Служебная запись</Option>
            <Option value="person">Каждый раз человек</Option>
          </Select></label>
          <p>{step.parameters.signin === 'saved' ? 'Агент работает с входом, сохранённым во встроенном браузере. Если вход истёк, во «Входящих» появится просьба войти.' :
            step.parameters.signin === 'account' ? 'Ядро войдёт служебной записью из «Настройки» → «Computer use». Пароль агент не видит.' :
            'Прогон подождёт, пока вы войдёте во вкладке процесса и нажмёте «Готово, продолжить».'}</p>
          <p>Сайты — по общим правилам браузера. Новый сайт, вход и каждая отправка формы ждут решения во «Входящих»; без решения за сутки прогон отменяется. Шаг работает без памяти.</p>
          {edit && <Button variant="text" onClick={() => {
            change(nodes.filter(node => node.id !== step.id))
            pick(nodes[index - 1]?.id ?? nodes[index + 1]!.id)
          }}><Trash2 size={18} />Удалить шаг «Браузер»</Button>}
        </>}
        {step.type === 'approval' && <>
          <p>Прогон на сервере команды остановится, пока владелец процесса не примет решение во «Входящих». Карточка покажет отчёт предыдущего шага.</p>
          <p>Если решение «Отклонить», прогон закончится на этом шаге.</p>
          {edit && <Button variant="text" onClick={() => {
            change(nodes.filter(node => node.id !== step.id))
            pick(nodes[index - 1]!.id)
          }}><Trash2 size={18} />Удалить одобрение</Button>}
        </>}
        {step.type === 'wait' && <>
          {observedWait(step.parameters) ? <p>{subjectText(step.parameters.subject)} · {ruleText(step.parameters.rule)}</p> :
            <p>GitLab · {step.parameters.target} · Новый комментарий другого участника</p>}
          <label>Срок в минутах<Field type="number" min={1} max={525600} readOnly={!edit} value={step.parameters.timeoutMinutes || ''}
            onChange={event => update({ ...step, parameters: { ...step.parameters, timeoutMinutes: Number(event.target.value) } })} /></label>
          <p>Если ответ придёт, добавим отметку в сводку. Если срок истечёт, подготовим напоминание. При тестировании ответ поступает сразу.</p>
          {edit && <Button variant="text" onClick={() => {
            change(nodes.filter(node => node.id !== step.id))
            pick(nodes[index - 1]?.id ?? nodes[index + 1]!.id)
          }}><Trash2 size={18} />Удалить ожидание</Button>}
        </>}
        {edit && !messaging && <Button variant="tonal" disabled={nodes.length >= 24} onClick={() => insert()}><Bot size={20} />Добавить проверку</Button>}
        {edit && !messaging && !letters && graph.deployment !== 'team' && !browsing && <Button variant="tonal" disabled={nodes.length >= 24}
          onClick={browse}><Compass size={18} />Добавить шаг «Браузер»</Button>}
        {edit && graph.deployment === 'team' && step.type === 'agent' && <Button variant="tonal"
          disabled={nodes.length >= 24 || nodes[index + 1]?.type === 'approval'} onClick={approve}><ShieldCheck size={18} />Добавить одобрение</Button>}
        {edit && !messaging && !letters && !waiting && nodes.at(-1)?.type === 'draft' && <Button variant="tonal"
          disabled={nodes.length >= 24 || nodes.some(node => node.id === 'response' || node.name === 'Ожидание ответа')}
          onClick={() => insert(true)}><Clock size={18} />Добавить ожидание ответа</Button>}
      </> : <p>Выберите шаг на схеме.</p>}
    </Card>
  </div>
}
