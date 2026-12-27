import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Field, Notice, Option, Row, SearchSelect, Select, Switch, Textarea } from '@flow/design-system'
import {
  observationSubject, subjectFromText, subjectLink, subjectText, type LocalFolder, type ObservationProbe, type ObservationSubject, type ObservationToolChoice, type ObservedFacts,
} from '@flow/shared'
import { reasons, useComputer } from './computer-use'
import { Eye, File, Folder, GitBranch, Monitor, Puzzle, X } from './icons'
import { factsLine, observedKinds, readingLine } from './observation-text'
import { OpenAddress } from './open-address'
import './watches.css'

/** What «Поток» read now, for the choice of a condition. */
export interface FoundSubject {
  title: string; facts: ObservedFacts; start: string
  /** The page changes by itself. */ restless: boolean
  /** It lies in a repository whose code stays on this computer. */ closed?: boolean
}
type Failure = Extract<ObservationProbe, { ok: false }>['reason']
type Answer = { panels: { id: number; title: string }[] } | { failed: Failure } | { found: FoundSubject }
type Way = 'repository' | 'tool' | 'app'

const refusedLinks = {
  secret: 'В ссылке есть ключ или пароль. Скопируйте адрес без него.',
  address: 'Это не похоже на ссылку. Нужен полный адрес, например https://github.com/owner/repo/pull/17.',
}
const refusedPlaces = { system: 'За системной папкой или диском целиком следить нельзя. Выберите другую.', flow: 'Это папка самого «Потока». Выберите другую.' }
const hostOf = (subject: ObservationSubject) => { const link = subjectLink(subject); return link ? new URL(link).host : '' }

/**
 * «За чем следить»: a link, a file or folder, a repository, a tool or a program. It reads the choice at once and says what is
 * there or why not. `onChange` gets the choice, and once more with what was read; undefined while nothing is chosen.
 */
export function SubjectField({ generation, value, onChange, disabled, autoFocus, readNow }: {
  generation: number; value?: ObservationSubject; disabled?: boolean; autoFocus?: boolean; /** Read the given value at once. */ readNow?: boolean
  onChange: (subject: ObservationSubject | undefined, found?: FoundSubject) => void
}) {
  const [text, write] = useState(() => value && subjectLink(value) || '')
  const [answer, setAnswer] = useState<Answer>()
  const [reading, wait] = useState(false)
  const [way, open] = useState<Way>()
  const [problem, setProblem] = useState<string>()
  const [program, setProgram] = useState<{ bundle: string; name: string }>()
  const openAddress = useContext(OpenAddress)
  const serial = useRef(0)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (value && readNow) void read(value)
    return () => { serial.current++ }
  }, [])

  async function read(subject: ObservationSubject) {
    const ticket = ++serial.current
    setAnswer(undefined); setProblem(undefined)
    wait(true)
    onChange(subject)
    let probe: ObservationProbe
    try { probe = await window.flow!.watches.probe({ generation, subject }) } catch { probe = { ok: false, reason: 'offline' } }
    if (ticket !== serial.current) return
    wait(false)
    if (!probe.ok) {
      setAnswer({ failed: probe.reason })
      // The server only asks to wait: the choice is good, and nothing is known about it yet.
      if (probe.reason === 'quota') onChange(subject, { title: '', facts: {}, start: '', restless: false })
      return
    }
    const { title, facts, start, restless, panels, closed } = probe
    if (panels) return setAnswer({ panels })
    setAnswer({ found: { title, facts, start, restless } })
    onChange(subject, { title, facts, start, restless, ...(closed && { closed }) })
  }
  function clear() {
    serial.current++
    wait(false); setAnswer(undefined); setProblem(undefined); open(undefined); setProgram(undefined); write('')
    onChange(undefined)
    requestAnimationFrame(() => field.current?.focus())
  }
  function follow(link: string) {
    if (!link.trim() || disabled) return
    const found = subjectFromText(link)
    if ('refused' in found) {
      serial.current++
      wait(false); setAnswer(undefined); onChange(undefined)
      return setProblem(refusedLinks[found.refused])
    }
    void read(found.subject)
  }
  async function pick(type: 'file' | 'folder') {
    open(undefined); setProblem(undefined)
    try {
      const picked = await window.flow!.watches.pick({ generation, type })
      if (!picked) return
      if ('refused' in picked) return setProblem(refusedPlaces[picked.refused])
      write('')
      void read({ kind: 'path', ...picked })
    } catch { setProblem('Не удалось открыть окно выбора. Повторите попытку.') }
  }
  async function pickProgram() {
    setProblem(undefined); setProgram(undefined); open('app')
    try {
      const picked = await window.flow!.watches.program({ generation })
      if (!picked) return open(undefined)
      if ('refused' in picked) {
        open(undefined)
        return setProblem(picked.refused === 'protected' ? 'В эту программу «Поток» не смотрит никогда: она хранит пароли, выполняет команды или меняет доступ.' : 'Это не программа для Mac. Выберите значок из папки «Программы».')
      }
      const { bundle, name, allowed } = picked
      if (!allowed) return setProgram({ bundle, name })
      open(undefined)
      void read({ kind: 'app', bundle, name })
    } catch { open(undefined); setProblem('Не удалось открыть окно выбора. Повторите попытку.') }
  }

  const own = value && !subjectLink(value) ? value : undefined
  const linked = value && subjectLink(value) ? value : undefined
  const login = value && 'login' in value ? value : undefined
  const unread = !!text.trim() && !reading && !answer && !problem
  return <div className="observe-subject">
    {own ? <div className="observe-chosen">
      <span><strong>{own.kind === 'path' ? own.type === 'file' ? 'Файл' : 'Папка' : observedKinds[own.kind]}</strong><span>{subjectText(own)}</span></span>
      {!disabled && <Button variant="icon" aria-label="Выбрать другое" title="Выбрать другое" onClick={clear}><X size={20} /></Button>}
    </div> : <>
      <div className="observe-link">
        <Field ref={field} type="url" aria-label="Ссылка" placeholder="Вставьте ссылку" value={text} disabled={disabled} autoFocus={autoFocus} spellCheck={false} maxLength={2048}
          onChange={event => {
            serial.current++
            wait(false); open(undefined); setAnswer(undefined); setProblem(undefined); write(event.target.value)
            if (value) onChange(undefined)
          }}
          onPaste={event => {
            const { selectionStart: from, selectionEnd: to, value: before } = event.currentTarget
            const next = (before.slice(0, from ?? 0) + event.clipboardData.getData('text') + before.slice(to ?? before.length)).trim()
            event.preventDefault()
            open(undefined); write(next)
            follow(next)
          }}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); follow(text) } }} />
        {unread && <Button variant="tonal" disabled={disabled} onClick={() => follow(text)}>Прочитать</Button>}
      </div>
      {!text && <div className="observe-ways" role="group" aria-label="Или выберите">
        <Button variant="text" disabled={disabled} onClick={() => void pick('file')}><File size={18} />Файл</Button>
        <Button variant="text" disabled={disabled} onClick={() => void pick('folder')}><Folder size={18} />Папка</Button>
        <Button variant="text" disabled={disabled} aria-expanded={way === 'repository'} onClick={() => open(way === 'repository' ? undefined : 'repository')}><GitBranch size={18} />Репозиторий</Button>
        <Button variant="text" disabled={disabled} aria-expanded={way === 'tool'} onClick={() => open(way === 'tool' ? undefined : 'tool')}><Puzzle size={18} />Инструмент MCP</Button>
        <Button variant="text" disabled={disabled} onClick={() => void pickProgram()}><Monitor size={18} />Программа</Button>
      </div>}
      {way === 'repository' && <RepositoryChoice generation={generation} choose={subject => { open(undefined); void read(subject) }} />}
      {way === 'tool' && <ToolChoice generation={generation} choose={subject => { open(undefined); void read(subject) }} />}
      {way === 'app' && program && <ProgramConsent {...program} allowed={() => { open(undefined); setProgram(undefined); void read({ kind: 'app', ...program }) }} />}
    </>}
    {problem && <Notice kind="warning">{problem}</Notice>}
    {reading && <p className="observe-note" role="status">{value?.kind === 'app' ? 'Смотрим, что в окне программы. Это может занять минуту…' : 'Читаем…'}</p>}
    {answer && 'found' in answer && <Found found={answer.found} kind={value?.kind} />}
    {answer && 'panels' in answer && linked?.kind === 'grafana' && (answer.panels.length ? <Row label="Выберите график">
      <SearchSelect aria-label="Какой график" value={undefined} options={answer.panels.map(({ id, title }) => ({ value: String(id), label: title }))}
        onChange={id => void read({ ...linked, panel: Number(id) })} />
    </Row> : <Notice action={<WholePage subject={linked} read={read} />}>На этой доске нет графиков, которые можно прочитать.</Notice>)}
    {value && answer && 'failed' in answer && <Failed reason={answer.failed} subject={value} read={read} open={openAddress} />}
    {!value || answer || reading || !own && !linked ? null :
      <Button variant="text" className="observe-again" disabled={disabled} onClick={() => void read(value)}>Прочитать сейчас</Button>}
    {login && answer && ('found' in answer || 'failed' in answer && (login.login || ['signin', 'gone', 'access'].includes(answer.failed))) && <Switch label="С моим входом" hint="Как вы видите эту страницу в браузере «Потока». Только чтение."
      checked={login.login} disabled={disabled || reading} onChange={next => void read({ ...login, login: next } as ObservationSubject)} />}
  </div>
}

function Found({ found, kind }: { found: FoundSubject; kind?: ObservationSubject['kind'] }) {
  const facts = factsLine(found.facts), text = readingLine({ facts: {}, start: found.start })
  return <div className="observe-found" role="status">
    <strong>{found.title}</strong>
    {facts && <p>{facts}</p>}
    {text && <p>{text}</p>}
    {!facts && !text && <p>{kind === 'path' ? 'Пусто или не текст: сообщим о любом изменении.' : 'Текста здесь нет.'}</p>}
    {found.restless && <p>Страница меняется сама по себе. Лучше следить за текстом или числом, а не за любым изменением.</p>}
    {found.start.length > 160 && <details><summary>Что прочитано</summary><pre tabIndex={0}>{found.start}</pre></details>}
  </div>
}

type Read = (subject: ObservationSubject) => Promise<void>
/** The page as a whole, as the person sees it: what is left when the service gives nothing in its own way. */
function WholePage({ subject, read, label = 'Следить за страницей' }: { subject: ObservationSubject; read: Read; label?: string }) {
  return <Button variant="text" onClick={() => void read({ kind: 'page', url: subjectLink(subject)!, login: true })}>{label}</Button>
}
function Failed({ reason, subject, read, open }: { reason: Failure; subject: ObservationSubject; read: Read; open?: (address: string) => void }) {
  const link = subjectLink(subject), signed = 'login' in subject && subject.login
  const again = <Button variant="text" onClick={() => void read(subject)}>Повторить</Button>
  const say = (text: ReactNode, action: ReactNode = again) => <Notice kind="warning" action={action}>{text}</Notice>
  const enter = open && link ? <Button variant="text" onClick={() => open(link)}>Открыть и войти</Button> : again
  switch (reason) {
    case 'signin': return signed ? say('Нужен вход на ' + hostOf(subject) + '. Войдите в браузере «Потока» и вернитесь сюда: форма сохранится.', enter) :
      subject.kind === 'tool' ? say(<>Сервер «{subject.server}» просит войти. <a href="#/extensions/mcp">Открыть серверы MCP</a></>) :
      say('Без входа здесь ничего не видно. Включите «С моим входом».')
    case 'gone': return subject.kind === 'github' ? say('GitHub не показывает это без входа. Если репозиторий закрытый, можно читать страницу с вашим входом.', <WholePage subject={subject} read={read} label="Читать с моим входом" />) :
      subject.kind === 'tool' ? say('Такого инструмента сейчас нет. Проверьте, что сервер MCP подключён.') :
      say(link ? 'По этому адресу ничего нет. Проверьте его' + ('login' in subject && !signed ? ' или включите «С моим входом».' : '.') : 'Этого больше нет. Выберите другое.')
    case 'access': return subject.kind === 'app' ? say(<>Смотреть в «{subject.name}» без вопроса сейчас нельзя. <a href="#/extensions/connections">Открыть разрешения</a></>) :
      say(subject.kind === 'path' ? 'macOS или права на файл не дают его прочитать.' : subject.kind === 'tool' ? 'Поставьте этому инструменту «Разрешить» в «Расширения → MCP-серверы».' : 'У вас нет прав на просмотр.')
    case 'quota': return say(subject.kind === 'app' ? 'Экраном сейчас занят агент. Наблюдение можно поставить: «Поток» прочитает позже.' :
      'Сервер просит подождать. Наблюдение можно поставить: «Поток» прочитает позже.')
    case 'variable': return say('В ссылке есть значение переменной, которого нет среди сохранённых на доске. Выберите его на доске, сохраните её и возьмите ссылку снова.')
    case 'sends': return say('Страница показывает себя, только если что-то отправит серверу. «Поток» при чтении ничего не отправляет, поэтому следить за ней не получится.')
    case 'unsupported': return subject.kind === 'grafana' ? say('Этот график не отдаёт чисел. Можно следить за страницей целиком.', <WholePage subject={subject} read={read} />) :
      say(subject.kind === 'app' ? 'В окне программы не нашлось текста. Откройте в ней нужное окно и повторите.' : 'Прочитать это не получилось.')
    case 'check': return say('Здесь есть похожее на пароль или ключ. Такое «Поток» не хранит, поэтому следить не получится.', null)
    default: return say(subject.kind === 'app' ? 'Программу не удалось открыть или прочитать.' : hostOf(subject) ? hostOf(subject) + ' не отвечает. Проверьте адрес и сеть.' : 'Прочитать не удалось.')
  }
}

function RepositoryChoice({ generation, choose }: { generation: number; choose: (subject: ObservationSubject) => void }) {
  const [folders, set] = useState<LocalFolder[]>()
  const [place, pick] = useState<{ folder: string; node: string; name: string }>()
  const [branches, setBranches] = useState<string[]>()
  const [branch, setBranch] = useState('')
  const [failed, fail] = useState(false)
  useEffect(() => {
    let live = true
    window.flow!.repos.folders({ generation }).then(value => { if (live) set(value.folders) }, () => { if (live) fail(true) })
    return () => { live = false }
  }, [generation])
  useEffect(() => {
    if (!place) return
    let live = true
    setBranches(undefined); setBranch('')
    window.flow!.repos.branches({ generation, folder: place.folder, node: place.node }).then(value => { if (live) setBranches(value.bases) }, () => { if (live) setBranches([]) })
    return () => { live = false }
  }, [generation, place])
  if (failed) return <Notice kind="error">Не удалось прочитать список репозиториев.</Notice>
  if (!folders) return <p className="observe-note" role="status">Ищем репозитории…</p>
  const items = folders.flatMap(folder => folder.nodes.filter(node => node.kind === 'repository').map(node => ({ folder: folder.id, node: node.id, name: node.name, from: folder.name })))
  if (!items.length) return <Notice action={<a href="#/repos">Добавить</a>}>В «Потоке» пока нет папок с репозиториями.</Notice>
  const id = place && place.folder + ':' + place.node
  return <div className="observe-choice">
    <Row label="Репозиторий"><SearchSelect aria-label="Репозиторий" value={id} options={items.map(item => ({ value: item.folder + ':' + item.node, label: item.name, ...(item.from !== item.name && { description: item.from }) }))}
      onChange={next => pick(items.find(item => item.folder + ':' + item.node === next))} /></Row>
    {place && <Row label="Ветка"><SearchSelect aria-label="Ветка" value={branch || 'any:'} disabled={!branches}
      options={[{ value: 'any:', label: 'Любая' }, ...(branches ?? []).map(name => ({ value: name, label: name }))]} onChange={next => setBranch(next === 'any:' ? '' : next)} /></Row>}
    {place && <Button variant="tonal" disabled={!branches} onClick={() => choose({ kind: 'repository', folder: place.folder, node: place.node, name: place.name, ...(branch && { branch }) })}>Выбрать</Button>}
  </div>
}

type Input = { name: string; type: 'text' | 'number' | 'boolean' | 'json'; options?: string[]; about?: string; required: boolean }
/** The fields a tool takes, from its schema; what is not a plain value is written as JSON. A tool that does not name its fields gets one for all of them. */
export function toolInputs(schema: Record<string, unknown>): Input[] {
  const properties = schema.properties && typeof schema.properties === 'object' ? Object.entries(schema.properties as Record<string, unknown>) : []
  if (!properties.length && schema.additionalProperties === true) return [{ name: '', type: 'json', required: false, about: 'Например {"query": "текст"}. Названия полей есть в описании сервера.' }]
  const required = Array.isArray(schema.required) ? schema.required : []
  return properties.slice(0, 20).map(([name, raw]) => {
    const { type, enum: list, description } = (raw ?? {}) as { type?: unknown; enum?: unknown; description?: unknown }
    const options = Array.isArray(list) && list.every(item => typeof item === 'string') ? list as string[] : undefined
    return { name, required: required.includes(name), ...(options && { options }), ...(typeof description === 'string' && description && { about: description.slice(0, 200) }),
      type: options || type === 'string' ? 'text' : type === 'number' || type === 'integer' ? 'number' : type === 'boolean' ? 'boolean' : 'json' } satisfies Input
  }).sort((a, b) => Number(b.required) - Number(a.required))
}
/** The data for the call; undefined while something is missing or is not what the field takes. */
export function toolArguments(inputs: readonly Input[], values: Record<string, string>): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = {}
  for (const { name, type, required } of inputs) {
    const text = (values[name] ?? '').trim()
    if (!text) { if (required) return undefined; continue }
    if (type === 'text') result[name] = text
    else if (type === 'boolean') result[name] = text === 'true'
    else {
      let data: unknown
      try { data = JSON.parse(text) } catch { return undefined }
      if (!name) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
        return data as Record<string, unknown>
      }
      result[name] = data
      if (type === 'number' && typeof result[name] !== 'number') return undefined
    }
  }
  return result
}
function ToolChoice({ generation, choose }: { generation: number; choose: (subject: ObservationSubject) => void }) {
  const [tools, set] = useState<ObservationToolChoice[]>()
  const [name, pick] = useState<string>()
  const [values, fill] = useState<Record<string, string>>({})
  const [failed, fail] = useState(false)
  useEffect(() => {
    let live = true
    window.flow!.watches.tools({ generation }).then(value => { if (live) set(value) }, () => { if (live) fail(true) })
    return () => { live = false }
  }, [generation])
  if (failed) return <Notice kind="error">Не удалось прочитать список инструментов.</Notice>
  if (!tools) return <p className="observe-note" role="status">Ищем инструменты…</p>
  if (!tools.length) return <Notice action={<a href="#/extensions/mcp">Открыть серверы</a>}>Нет инструментов для чтения. Подключите сервер MCP и поставьте нужному инструменту «Разрешить».</Notice>
  const key = (item: ObservationToolChoice) => item.server + '/' + item.tool
  const tool = tools.find(item => key(item) === name), inputs = tool ? toolInputs(tool.inputs) : []
  const args = toolArguments(inputs, values)
  const subject = tool && args && observationSubject.safeParse({ kind: 'tool', server: tool.server, tool: tool.tool, arguments: args })
  const put = (field: string, next: string) => fill(value => ({ ...value, [field]: next }))
  return <div className="observe-choice">
    <Row label="Инструмент" hint={tool?.about}><SearchSelect aria-label="Инструмент" value={name} options={tools.map(item => ({ value: key(item), label: item.label, description: item.about.slice(0, 120) }))}
      onChange={next => { pick(next); fill({}) }} /></Row>
    {inputs.map(input => <Row key={input.name} label={(input.name || 'Данные') + (input.required ? '' : ', не обязательно')} hint={input.about}>
      {input.options || input.type === 'boolean' ? <Select aria-label={input.name} value={values[input.name] ?? ''} onChange={next => put(input.name, next)}>
        <Option value="">Не задано</Option>
        {(input.options ?? ['true', 'false']).map(option => <Option key={option} value={option}>{input.options ? option : option === 'true' ? 'Да' : 'Нет'}</Option>)}
      </Select> : input.type === 'json' ? <Textarea aria-label={input.name || 'Данные'} rows={2} placeholder="JSON" value={values[input.name] ?? ''} onChange={event => put(input.name, event.target.value)} /> :
        <Field aria-label={input.name} inputMode={input.type === 'number' ? 'decimal' : undefined} value={values[input.name] ?? ''} onChange={event => put(input.name, event.target.value)} />}
    </Row>)}
    {subject && !subject.success && <Notice kind="warning">Данные слишком большие или в них есть ключ. Наблюдение хранит их, поэтому ключ здесь указывать нельзя.</Notice>}
    {tool && <Button variant="tonal" disabled={!subject?.success} onClick={() => { if (subject?.success) choose(subject.data) }}>Прочитать</Button>}
  </div>
}

function ProgramConsent({ bundle, name, allowed }: { bundle: string; name: string; allowed: () => void }) {
  const [status, set] = useComputer()
  const [checked, done] = useState(false)
  const [failed, fail] = useState(false)
  useEffect(() => {
    let live = true
    window.flow!.computerUse.check().then(value => { if (live) set(value) }, () => {}).finally(() => { if (live) done(true) })
    return () => { live = false }
  }, [set])
  if (!status || !checked && status.reason !== 'ready') return <p className="observe-note" role="status">Проверяем Computer Use…</p>
  if (status.reason !== 'ready') return <Notice kind="warning" action={<a href="#/extensions/connections">Открыть</a>}>Сейчас «Поток» не видит программы. {reasons[status.reason]}</Notice>
  return <div className="observe-found" role="group" aria-label={'Доступ к программе «' + name + '»'}>
    <strong>Разрешить смотреть в «{name}»?</strong>
    <p>«Поток» будет открывать её и читать окно по расписанию, без нажатий и ввода. Агент в чате тоже сможет смотреть в неё без вопроса. Отменить можно в «Расширения → Codex».</p>
    <Button variant="tonal" onClick={() => { window.flow!.computerUse.setApp({ app: bundle, policy: 'look' }).then(allowed, () => fail(true)) }}><Eye size={18} />Разрешить смотреть</Button>
    {failed && <Notice kind="error">Не удалось сохранить разрешение. Повторите попытку.</Notice>}
  </div>
}
