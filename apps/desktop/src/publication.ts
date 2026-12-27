import { createHash } from 'node:crypto';
import type { Storage } from '@flow/db';
import {
  describeGraphChanges, isDailyMail, mailSource, publicationContent, readsMailbox, resultPlace, publishInput, Refusal, sameRevision, unseenTexts, usesMemory, type GraphRevision, type PublicationCard,
  type PublicationDecision, type PublishInput, type WorkflowDocument, type WorkflowActor,
} from '@flow/shared';
import { rightChanges } from './right-changes';
import type { WorkflowCatalog } from './workflow-catalog';
import type { WorkflowTests } from './workflow-tests';

/**
 * The roles and connections a graph names. The publication card and «Расширения» (S7-12) both read them here,
 * so a step that reaches a connection cannot be shown in one and missed in the other.
 */
export function graphReferences(graph: WorkflowDocument) {
  const message = graph.trigger.kind === 'message' ? graph.trigger : undefined;
  const delivery = graph.nodes.find(node => node.type === 'communicate')?.parameters;
  return {
    roles: graph.nodes.flatMap(node => node.type === 'agent' ? [node.parameters.role] : []),
    connections: [...mailSource(graph) === 'okno' ? ['okno'] : [], ...message ? [message.connection] : [], ...delivery?.target === 'notice' ? [delivery.connection] : [],
      ...graph.nodes.flatMap(node => node.type === 'collect' ? [node.parameters.connection] : node.type === 'wait' ? [node.parameters.source] : [])],
  };
}

export function revisionOf({ digest, revision }: GraphRevision): GraphRevision { return { revision, digest }; }

// Never expose the account identifier itself in the publication sent to the renderer.
export function mailboxOwner(workflow: string, owner: string | undefined, source: string | undefined = 'com.apple.mail') {
  return owner && source ? createHash('sha256').update(JSON.stringify([workflow, source, owner])).digest('hex') : undefined;
}

export function publicationService(catalog: WorkflowCatalog, tests: Pick<WorkflowTests, 'checked' | 'validate' | 'profiles'>,
  db: Storage, changed: (card: PublicationCard) => void, grant?: (graph:WorkflowDocument)=>string, owner?: () => string | undefined,
  exchangeSource?: () => string | undefined) {
  const store = db.publications;
  function describe(input: PublishInput, requester: WorkflowActor) {
    const { id, version, action } = publishInput.parse(input);
    const record = catalog.get(id);
    const { applied, draft, published } = record;
    if (record.conflict || record.damagedDraft || applied?.status === 'archived') throw new Error('Unsafe source');
    // The running version is approved again as it is: the draft may already be another one (S8-11).
    const again = action === 'publish' && applied?.status === 'active' && sameRevision(version, applied);
    const selected = action === 'publish' && !again ? draft : published;
    if (!selected || !sameRevision(version, selected)) throw new Refusal('CONFLICT');
    const { graph } = selected;
    const previous = store.latest(id);
    const mailbox = action === 'publish' ? mailSource(graph) : undefined;
    const mail = !!mailbox, summary = isDailyMail(graph);
    // Its check stays the one the person approved it with. A process that reads letters depends on the model of that check.
    // To stop a process its draft and its check do not matter: an edit in the chat leaves that card alone.
    const checked = action === 'publish' ? tests.checked(input) : null;
    const report = checked ?? (again && !mail && sameRevision(previous?.card.content.version, version) ? previous!.card.content.report : null);
    const message = graph.trigger.kind === 'message' ? graph.trigger : undefined;
    const exchange = mailbox === 'okno';
    const source = exchange ? exchangeSource?.() : 'com.apple.mail';
    const commGrant = mail ? source && mailboxOwner(id, owner?.(), source) : message && action === 'publish' ? grant?.(graph) : undefined;
    if (exchange && (!commGrant || db.runs.mode !== 'live')) throw new Error('Exchange unavailable');
    if (mail && !exchange && (!commGrant || db.runs.mode !== 'live' || !db.access.application()))
      throw new Error('Apple Mail access unavailable');
    if (action === 'publish') {
      if (unseenTexts(graph).length) throw new Error('Hidden text');
      const validation = tests.validate(graph);
      const sameModel = !mail || previous?.card.content.report?.profiles?.[0]?.model === report?.profiles?.[0]?.model;
      if (!report || !validation.ok || report.fixture !== validation.fixture || report.steps.length !== graph.nodes.length ||
          !report.steps.every((step, index) => graph.nodes[index]?.id === step) ||
          (sameModel && applied?.status === 'active' && sameRevision(version, applied) && previous?.stage === 'applied' &&
            previous.card.content.commGrant === commGrant && previous.rights === store.rights(id, version.revision) && previous.card.content.report?.fixture === report.fixture)) throw new Error('Fresh test required');
    } else if (!applied || (action === 'unpublish' && applied.status !== 'active')) throw new Error('Not active');
    const renewed = again && previous?.stage === 'applied' && previous.rights !== store.rights(id, version.revision);
    const author = db.graphs.author(id, version.revision);
    const changes = action === 'publish' ? describeGraphChanges(published?.graph, graph) :
      [action === 'unpublish' ? 'Остановить новые прогоны' : 'Остановить новые прогоны и переместить процесс в архив'];
    // An approval of an earlier release has no list of its settings, and then the line says only that they changed.
    const differ = renewed && previous.settings ? rightChanges(previous.settings, store.settings(id, version.revision)) : [];
    if (renewed) changes.push('Настройки доступа, которыми пользуется процесс, изменились. Сам процесс прежний.', ...differ);
    if (mailbox && !summary) changes.push(
      exchange ? 'Процесс читает «Входящие» вашего ящика Exchange: «Поток» запускает ~/.local/bin/perry tools okno mcp serve --confirm с настройками okno. Разрешён только поиск search_mail.' :
        'Процесс читает через Computer Use видимый список писем в Apple Mail. Должна быть открыта папка «Входящие» рабочего ящика Exchange.',
      graph.nodes.some(node => node.type === 'letters' && node.parameters.since === 'run') ?
        'За запуск — до 50 уже прочитанных писем с прошлого прогона, но не старше недели. В первый раз — за сутки.' : 'За запуск — до 50 уже прочитанных писем за последние сутки с учётом сна.',
      'Модель получит отправителей, темы и видимые фрагменты. Процесс не открывает письма, вложения и ссылки, ничего не меняет и не отправляет.',
      'У агентов этого процесса нет инструментов, серверов MCP, браузера и памяти Codex. Тексты писем и отчёты видны только вашей учётной записи.',
      ...exchange ? ['При изменении программы или настроек okno потребуется новая публикация.'] : [],
    );
    else if (exchange) changes.push(
      'Ежедневно и при ручном запуске «Поток» запускает ~/.local/bin/perry tools okno mcp serve --confirm с настройками okno. Разрешён только поиск search_mail в папке «Входящие» текущего ящика Exchange.',
      'Поиск возвращает заголовки и фрагменты уже прочитанных писем за календарные даты. «Поток» отбирает последние сутки с учётом сна и письма за предыдущие шесть дней, по которым ещё не было сводки.',
      'Модель получит темы и фрагменты до 50 писем. Процесс не открывает письма, вложения и ссылки, ничего не меняет и не отправляет.',
      'При изменении программы или настроек потребуется новая публикация. Для сохранения сводок в памяти нужно отдельное подтверждение во «Входящих».',
    );
    else if (mail) changes.push(
      'Публикация разрешит ежедневно и при ручном запуске проверять через Computer Use видимый список писем. В Apple Mail должна быть открыта папка «Входящие» рабочего ящика Exchange.',
      'Модель получит тему и видимый фрагмент только тех писем, которые распознаны как прочитанные. Процесс не открывает письма, вложения и ссылки, ничего не меняет и не отправляет.',
      'За запуск отберём до 50 видимых писем за последние сутки. После сна учтём пропущенное время. Письма вне видимого списка в сводку не попадут.',
      'Сводки появятся во «Входящих». Для сохранения в памяти «Потока» нужно отдельное подтверждение.',
    );
    if (action === 'publish' && graph.nodes.some(node => node.type === 'draft' && node.parameters.channel === 'memory'))
      changes.push('Итог прогона станет предложением заметки. Для сохранения в памяти процесса нужно отдельное решение во «Входящих».');
    if (message && action === 'publish') changes.push('Запуск по новому сообщению · ' + message.source + ' · ' +
      message.connection + ' · ' + message.scope + '. Каждый ответ требует отдельного одобрения.');
    const delivery = graph.nodes.find(n=>n.type==='communicate')?.parameters;
    if (delivery && action==='publish') changes.push(delivery.target==='notice' ?
      'Бот Mattermost · уведомление в #' + delivery.room + ' после одобрения. Текст беседы в канал не копируется.' :
      'Один фрагмент сообщения получит аналитик без инструментов и памяти. Ответ в исходной беседе после одобрения.');
    const reply = graph.nodes.find(node=>node.type==='awaitReply');
    if (reply && action==='publish') changes.push('В исходной беседе ждём ответ до ' + reply.parameters.timeoutSeconds +
      ' с. Если ответа нет, подготовим черновик напоминания. Для отправки потребуется новое решение.');
    // A team copy, or the withdrawal of one, is approved for the server enrolled now and no other (S5-14).
    const team = graph.deployment === 'team' || (!!applied && catalog.version(id, applied.revision).graph.deployment === 'team');
    const settings = db.team.get();
    if (team && !settings.device) throw new Error('Team server required');
    if (team) changes.push('Сервер команды · ' + settings.server);
    const wait = graph.nodes.find(node => node.type === 'wait');
    if (wait) {
      const { source, target, timeoutMinutes } = wait.parameters;
      changes.push('Ожидание ответа · ' + source + ' · ' + target + ' · до ' + timeoutMinutes + ' мин.');
    }
    const site = graph.nodes.find(node => node.type === 'browser')?.parameters;
    return publicationContent.parse({
      kind: 'publication', action, workflowId: id, name: graph.name, project: graph.project, trigger: graph.trigger,
      version, previous: applied, draft: action === 'publish' && draft && !again ? revisionOf(draft) : null, author, requester, report, changes,
      ...commGrant && {commGrant}, bindings: store.bindings(id), routes: db.routing.list().filter(rule => rule.workflowId === id && rule.enabled)
        .map(rule => [rule.source, rule.project, rule.eventType, rule.state, rule.minimum, rule.contains,
          'приоритет ' + rule.priority, rule.inbox === 'ask' ? 'через «Входящие»' : 'в очередь'].filter(Boolean).join(' · ')),
      rights: store.rights(id, version.revision), agents: graph.nodes.filter(node => node.type === 'agent'),
      connections: graphReferences(graph).connections,
      channels: graph.nodes.flatMap(node => node.type === 'communicate' && message ?
        [node.parameters.target==='origin'?message.source:node.parameters.room] : node.type === 'draft' && !delivery && !resultPlace.safeParse(node.parameters.channel).success ? [node.parameters.channel] : []),
      // No network, repository or Code node is representable in the current allowlist.
      addresses: [], codeNodes: [],
      // The agents of a process that reads letters reach no code.
      repositories: mailSource(graph) ? [] : store.settings(id, version.revision).repos.map(repo => repo.id),
      ...action === 'publish' && { memory: usesMemory(graph), profiles: tests.profiles(graph), ...!checked && { earlier: true } },
      ...team && { server: settings.device!.server },
      ...mailbox && !summary && { mailbox }, ...site && { browser: site },
    });
  }
  function now({ content }: PublicationCard) {
    try {
      return describe({ id: content.workflowId, action: content.action, version: content.version }, content.requester);
    } catch { return null; }
  }
  // At startup the catalogue is scanned before the app-server returns its account, and the check of an agent depends on
  // whose profile it was. Keep the request private until the owner can be checked. Never defer decide().
  function waitingForAccount({ content }: PublicationCard) {
    return content.action === 'publish' && (readsMailbox(content) || content.agents.length > 0) && !!owner && !owner();
  }
  function refresh(id?: string) {
    for (const card of store.list(true)) {
      if (id && card.content.workflowId !== id) continue;
      if (waitingForAccount(card)) continue;
      if (JSON.stringify(card.content) !== JSON.stringify(now(card))) changed(store.expire(card.id));
    }
  }
  return {
    refresh,
    list() { refresh(); return store.list().filter(card => !waitingForAccount(card)); },
    request(input: PublishInput, requester: WorkflowActor = { by: 'user', tool: 'requestPublication' }) {
      if (requester.by !== 'user') {
        // Only the person puts another question in place of the person's own (S8-11).
        refresh(input.id);
        const mine = store.list(true).find(({ content }) => content.workflowId === input.id && content.requester.by === 'user');
        if (mine?.content.action === input.action && sameRevision(mine.content.version, input.version)) return { id: mine.id };
        if (mine) throw new Refusal('CONFLICT');
      }
      const item = store.create(describe(input, requester));
      changed(item);
      return { id: item.id };
    },
    /**
     * The process stopped because settings it uses changed: the question goes to «Входящие» by itself (S8-11).
     * A card that waits already comes first, whoever asked. A refusal of the same question stands, so it is not asked again.
     */
    renew(id: string) {
      const { published } = catalog.get(id);
      if (!published) return;
      refresh(id);
      const rights = store.rights(id, published.revision);
      if (store.list().some(({ status, content }) => content.workflowId === id && (status === 'pending' ||
          (status === 'rejected' && content.action === 'publish' && content.rights === rights && sameRevision(content.version, published))))) return;
      this.request({ id, action: 'publish', version: revisionOf(published) }, { by: 'system', tool: 'rights' });
    },
    decide(input: PublicationDecision) {
      const card = store.get(input.id);
      const result = store.decide(input, now(card));
      changed(result);
      return result;
    },
  };
}
export type PublicationService = ReturnType<typeof publicationService>;
