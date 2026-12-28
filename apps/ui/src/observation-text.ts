import {
  factName, factText, observableFacts, ruleText, type ObservationReading, type ObservationRefusal, type ObservationRule, type ObservationSubject, type ObservationTrouble, type ObservationView, type ObservedFacts,
} from '@flow/shared'

// S8-10: how the screen, the cards and the process editor speak about observations.

export const observedKinds: Record<ObservationSubject['kind'], string> = {
  page: 'Страница', github: 'GitHub', gitlab: 'GitLab', jira: 'Jira', grafana: 'График Grafana', tool: 'Инструмент MCP', path: 'Файл или папка',
  repository: 'Репозиторий', app: 'Программа',
}
export const troubleLabels: Record<ObservationTrouble, string> = {
  signin: 'Нужен вход', access: 'Нет доступа', offline: 'Нет связи', quota: 'Сервер просит подождать', gone: 'Не найдено',
  variable: 'Другое значение переменной', sends: 'Не читается без отправки', unsupported: 'Не читается', check: 'Не с чем сравнить', budget: 'Проверки на сегодня закончились',
}
/** What went wrong with a saved observation and what to do about it. */
export function troubleText(item: Pick<ObservationView, 'error' | 'subject' | 'rule'>): string {
  const { subject } = item
  switch (item.error) {
    case 'signin': return 'Страница просит войти. Откройте её в браузере «Потока», войдите и нажмите «Проверить сейчас».'
    case 'access': return subject.kind === 'app' ? 'Смотреть в эту программу без вопроса больше нельзя. Верните разрешение в «Расширения → Codex».' :
      subject.kind === 'tool' ? 'Инструмент больше не стоит на «Разрешить». Верните право в «Расширения → MCP-серверы».' :
      item.rule.kind === 'words' && subject.kind === 'repository' ? 'Код этого репозитория не покидает компьютер, поэтому условие своими словами не проверяется. Измените условие.' :
      'Нет прав на просмотр. «Поток» попробует снова.'
    case 'offline': return subject.kind === 'app' ? 'Программу не удалось открыть или прочитать. «Поток» попробует снова.' : 'Ответа нет. «Поток» попробует снова.'
    case 'quota': return subject.kind === 'app' ? 'Экраном занят агент. «Поток» прочитает позже.' : 'Сервер ограничил число запросов. «Поток» прочитает позже.'
    case 'gone': return subject.kind === 'tool' ? 'Сервер или инструмент не найден. Проверьте его в «Расширения → MCP-серверы».' :
      'Этого больше нет: удалили, перенесли или закрыли от вас.'
    case 'variable': return 'Значения переменной из ссылки больше нет среди сохранённых на доске. Поставьте наблюдение по новой ссылке.'
    case 'sends': return 'Страница показывает себя, только если что-то отправит серверу. «Поток» при чтении ничего не отправляет. Поставьте наблюдение на другой адрес.'
    case 'unsupported': return 'Прочитать это не получается.'
    case 'check': return item.rule.kind === 'number' ? 'Числа, с которым сравнивает условие, сейчас нет или сменилась единица. Измените условие, если так и останется.' :
      'В прочитанном нет того, что сравнивает условие, или есть похожее на пароль. Измените условие, если так и останется.'
    case 'budget': return 'Codex уже проверил сегодня всё, что можно по лимиту. Продолжим завтра.'
    case null: return ''
  }
}
/** Why the core did not save what the form sent. */
export const refusalText: Record<ObservationRefusal, string> = {
  signin: 'Адрес просит войти.', access: 'Нет прав на просмотр.', offline: 'Адрес не отвечает.', quota: 'Сервер просит подождать.', gone: 'Это не найдено.',
  variable: 'В ссылке есть значение переменной, которого нет на доске.', sends: 'Страница показывает себя, только если что-то отправит серверу, а «Поток» только читает.',
  unsupported: 'Прочитать это не получается.', check: 'Условие нельзя проверить на прочитанном.', budget: 'Проверки через Codex на сегодня закончились.',
  long: 'Адрес слишком длинный. Возьмите ссылку, в которой меньше выбранных значений.',
  limit: 'Наблюдений уже столько, сколько разрешено. Снимите лишнее или поднимите предел в «Настройки → Наблюдения».',
  late: 'Этот срок уже прошёл. Выберите более поздний.', stale: 'Наблюдение или процесс изменились. Откройте форму заново.',
  pick: 'Выбор файла больше не действует. Выберите его ещё раз.', secret: 'В адресе или условии есть пароль или ключ. Уберите его.',
  perimeter: 'Код этого репозитория не покидает компьютер, поэтому условие своими словами недоступно. Выберите другое.',
  words: 'Условия своими словами выключены в «Настройки → Наблюдения».',
  protected: 'В эту программу «Потоку» нельзя смотреть без вопроса.',
}

const quiet = new Set(['updated', 'digest', 'commit', 'draft', 'series', 'comments', 'resolution', 'priority', 'assignee'])
/** The facts people look for, on one line: «открыт · проверки прошли». */
export function factsLine(facts: ObservedFacts): string {
  const parts: string[] = []
  for (const [name, value] of Object.entries(facts)) {
    // A build has its own word for the state and the common one: the second is enough.
    if (name === 'status' && facts.checks !== undefined) continue
    if (quiet.has(name) || value === '' || (name === 'review' && value === 'pending') || (name === 'checks' && value === 'none')) continue
    const text = factText(name, value)
    parts.push(name === 'state' || name === 'review' || name === 'status' ? text : name === 'checks' ? 'проверки ' + text :
      name === 'size' ? sizeText(Number(value)) : name === 'changed' ? 'изменён ' + shortDate(String(value)) : factName(name).toLowerCase() + ': ' + text)
  }
  if (facts.draft === true) parts.splice(1, 0, 'черновик')
  if (typeof facts.comments === 'number' && facts.comments > 0) parts.push('комментариев: ' + facts.comments)
  return parts.join(' · ')
}
function sizeText(bytes: number) {
  const units = ['байт', 'КБ', 'МБ', 'ГБ']
  const power = bytes < 1000 ? 0 : Math.min(3, Math.floor(Math.log10(bytes) / 3))
  return (bytes / 1000 ** power).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' ' + units[power]
}
/** One line that says what a reading held. */
export function readingLine({ facts, start }: Pick<ObservationReading, 'facts' | 'start'>): string {
  const line = factsLine(facts), text = start.split('\n').map(part => part.trim()).filter(Boolean).join(' · ')
  // The size of a file alone says little.
  if (line && (facts.size === undefined || !text)) return line
  const shown = [line, text].filter(Boolean).join(' · ')
  return shown.length > 160 ? shown.slice(0, 159).trimEnd() + '…' : shown
}
/** The last value for the list: a fact as a word or a number, or nothing for a plain page. */
export function lastValue(item: Pick<ObservationView, 'last' | 'subject' | 'rule'>): string {
  const value = item.last?.value
  if (value === undefined) return ''
  const named = 'fact' in item.rule && item.rule.fact ? item.rule.fact : undefined
  const facts = observableFacts(item.subject)
  const name = named ?? (facts.includes('state') ? 'state' : facts.includes('status') ? 'status' : facts.includes('checks') ? 'checks' : 'last')
  const text = factText(name, /^-?\d+(?:\.\d+)?$/.test(value) && name === 'last' ? Number(value) : value)
  return name === 'checks' ? 'проверки ' + text : name === 'comments' ? 'комментариев: ' + text : name === 'commit' ? 'коммит ' + text : text
}

/** The condition after «Когда сообщить:». */
export const whenText = (rule: ObservationRule) => rule.kind === 'words' ? '«' + rule.text + '»' : ruleText(rule)

const outcomes: Record<ObservationReading['outcome'], string> = {
  base: 'С этого начали', changed: 'Изменилось', match: 'Условие выполнено', ask: 'Проверяет Codex', no: 'Codex: условие не выполнено',
}
export const outcomeText = (outcome: ObservationReading['outcome']) => outcomes[outcome]

export const shortDate = (date: string) => new Date(date).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
/** «5 минут назад», «через 10 минут»; a date when it is far. */
export function nearTime(date: string, now = Date.now()) {
  const minutes = Math.round((Date.parse(date) - now) / 60_000), size = Math.abs(minutes)
  if (size >= 24 * 60) return shortDate(date)
  if (size < 1) return minutes < 0 || Date.parse(date) <= now ? 'только что' : 'сейчас'
  const words = new Intl.RelativeTimeFormat('ru', { numeric: 'always' })
  return size < 60 ? words.format(minutes, 'minute') : words.format(Math.round(minutes / 60), 'hour')
}
export function paceText(minutes: number) {
  const plural = (count: number, one: string, few: string, many: string) => {
    const form = new Intl.PluralRules('ru').select(count)
    return form === 'one' ? one : form === 'few' ? few : many
  }
  const [count, one, few, many] = minutes % 1440 === 0 ? [minutes / 1440, 'день', 'дня', 'дней'] as const :
    minutes % 60 === 0 ? [minutes / 60, 'час', 'часа', 'часов'] as const : [minutes, 'минуту', 'минуты', 'минут'] as const
  return count === 1 ? 'раз в ' + one : 'раз в ' + count + ' ' + plural(count, one, few, many)
}

export type RuleChoice = { id: string; label: string; rule?: ObservationRule; ask?: 'contains' | 'gone' | 'number' | 'status' | 'words' }
/** What may be reported about this subject. `facts` are what was found now: a state that is there already cannot come. */
export function ruleChoices(subject: ObservationSubject, { facts, words = true }: { facts?: ObservedFacts; words?: boolean } = {}): RuleChoice[] {
  const item = subject.kind + ('item' in subject ? '.' + subject.item : '')
  const is = (fact: 'state' | 'review' | 'checks', value: string, label: string): RuleChoice => ({ id: fact + '-' + value, label, rule: { kind: 'status', fact, is: value } })
  const moved = (fact: 'comments' | 'commit' | 'status' | 'checks', label: string): RuleChoice => ({ id: 'changed-' + fact, label, rule: { kind: 'changed', fact } })
  const any = (label: string): RuleChoice => ({ id: 'changed', label, rule: { kind: 'changed' } })
  const checks = [is('checks', 'success', 'Проверки прошли'), is('checks', 'failure', 'Проверки не прошли')]
  const request = [is('state', 'merged', 'Влит'), is('review', 'approved', 'Одобрен'),
    // GitLab only counts approvals.
    ...(subject.kind === 'github' ? [is('review', 'changes', 'Просят исправить')] : []), ...checks,
    moved('comments', 'Новый комментарий'), moved('commit', 'Новый коммит'), is('state', 'closed', 'Закрыт без слияния'), any('Любое изменение')]
  const issue = [is('state', 'closed', 'Закрыта'), is('state', 'open', 'Открыта снова'), moved('comments', 'Новый комментарий'), any('Любое изменение')]
  const branch = [moved('commit', 'Новый коммит'), ...checks]
  const text: RuleChoice[] = [{ id: 'contains', label: 'Появится текст', ask: 'contains' }]
  const read: RuleChoice[] = [...text, { id: 'gone', label: 'Пропадёт текст', ask: 'gone' }, { id: 'number', label: 'Число перейдёт предел', ask: 'number' }]
  const folder = subject.kind === 'path' && subject.type === 'folder'
  const own: RuleChoice[] = {
    'github.pull': [...request, ...text], 'gitlab.merge_request': [...request, ...text], 'github.issue': [...issue, ...text], 'gitlab.issue': [...issue, ...text],
    'github.branch': branch, 'gitlab.branch': branch,
    'github.release': [any('Вышел новый выпуск'), ...text],
    'gitlab.pipeline': [is('checks', 'success', 'Сборка прошла'), is('checks', 'failure', 'Сборка не прошла'), moved('status', 'Состояние изменилось')],
    jira: [{ id: 'status', label: 'Перейдёт в статус', ask: 'status' as const }, moved('status', 'Статус изменится'), moved('comments', 'Новый комментарий'), any('Любое изменение'), ...text],
    grafana: [{ id: 'number', label: 'Число перейдёт предел', ask: 'number' as const }],
    repository: [any('Новый коммит'), ...text],
    path: folder ? [any('Что-то изменится в папке'), { ...text[0]!, label: 'Появится файл с именем' }] : [any('Файл изменится'), ...read],
  }[item] ?? [any('Любое изменение'), ...read]
  const all = words ? [...own, { id: 'words', label: 'Своими словами', ask: 'words' as const }] : own
  return facts ? all.filter(({ rule }) => rule?.kind !== 'status' || facts[rule.fact] !== rule.is) : all
}
/** The choice a saved rule came from. */
export function choiceOf(rule: ObservationRule, choices: readonly RuleChoice[]): string | undefined {
  const same = choices.find(choice => choice.rule && JSON.stringify(choice.rule) === JSON.stringify(rule))
  if (same) return same.id
  const ask = rule.kind === 'contains' ? rule.gone ? 'gone' : 'contains' : rule.kind === 'changed' ? undefined : rule.kind
  return choices.find(choice => choice.ask === ask && ask)?.id
}
/** `1 234,5` as a person writes it. */
export function typedNumber(text: string): number | undefined {
  const plain = text.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.').replace('−', '-')
  return /^-?\d+(?:\.\d+)?$/.test(plain) && Number.isFinite(Number(plain)) ? Number(plain) : undefined
}
/** The names of the lines of a chart, «checkout: 0,42», so that one of them can be followed. */
export function seriesNames(start: string): string[] {
  return [...new Set(start.split('\n').flatMap(line => { const at = line.lastIndexOf(': '); return at > 0 && at <= 120 ? [line.slice(0, at).trim()] : [] }))]
}
