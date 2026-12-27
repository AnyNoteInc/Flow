import type { ToolCatalog } from '@flow/mcp';
import { localDispatch } from '@flow/integrations';
import { controls, localProject, sourceIntervals, runPermitted } from './access';
import { withTrigger, commChannel, companyArea, deploymentView, pollableConnection, sourceKind, type ChannelConnection, type ServiceConnection, type SourceKind, type ImportGroup, type RoutedEvent } from '@flow/shared';
import { sessionRuns } from './session-runs';
import { watchService, type WatchAccount } from './watch-service';
import { workflowEditor } from './editor';
import { firstDate, nextDates, scheduleRunner } from './schedules';
import { communicationRuns } from './comm-workflow';
import { messageRouting, messageGrant, type MessageAreas } from './message-routing';
import { eventRouting } from './routing';
import { executionTools } from './execution-tools';
import { commandReview } from './command-review';
import { workflowTools } from './workflow-tools';
import type { Presets, ChatRouteOption, RunSummary, WorkflowTestTarget, AssistantRequest, AssistantReply, PublishInput, WorkflowActor, WorkflowTestInput, WorkflowTrigger } from '@flow/shared';
import { randomUUID } from 'node:crypto';
import { powerMonitor, powerSaveBlocker, shell } from 'electron';
import { join } from 'node:path';
import { companyComms, type ChannelProcesses } from './company-comms';
import { codexBinary } from './codex-binary';
import { companyFix } from './company-fix';
import { companyCheck } from './company-check';
import { dailyMail, type MailReader } from './daily-mail';
import { exchangeMail } from './exchange-mail';
import { repositoryCommands } from './repo-commands';
import type { Runtime } from '@flow/engine';
import type { GraphAgent } from './summary';
import { publicationService } from './publication';
import { workflowTests } from './workflow-tests';
import { graphRuns } from './graph-run';
import { proposeResult } from './run-result';
import { workflowDeployments } from './deployments';
import { workflowCatalog } from './workflow-catalog';
import { closedFolders, issueTopology } from '@flow/config';
import { issueTemplate } from './issue-template';
import { graphInspection, createRunQueue, installCheck, openBridge, rehearsal, type RehearsalOptions, type N8nApi } from '@flow/engine';
import { createPlayback, createScreenLock, type OpenReplay } from '@flow/screen';
import type { Storage } from '@flow/db';
import type { Redactor, SessionLogger } from '@flow/logging';
import { createVerification } from './verification';
import { companyIssueMatches, replayTarget } from '@flow/integrations';
import type { CompanySources } from './company-sources';
import { mailSource, Refusal, sameRevision, requests, type ComputerUseStatus, type InterfaceCheckTask, type InterfaceCheckAnswer, type ToolSubject, type EventChannel, type FlowEvents } from '@flow/shared';
import { replayDelivery } from './delivery';
import { companyDelivery } from './company-delivery';
import { issueComments } from './issue-comments';
import { telegramRecording } from './telegram-session';
import type { CommSession } from './comm-triage';
import { commService } from './comm-service';
import { startSources } from './sources';
import { relaySource } from './relay-source';
import { teamMode, type TeamMode } from './team-mode';
import type { Vault } from './secrets';
import { keepRunsAwake } from './power';
import type { Handlers } from './gateway';

import { repositoryHandlers } from './repositories';
import { mailWorkflow } from './mail-workflow';
import type { MailFixture } from './mailbox';
import { weeklyMemoryCleanup } from './memory-cleanup';
import { runLessons } from './run-lessons';
import { memoryTools } from './memory-tools';
import { observabilityTools, type ObservabilitySource } from './observability-tools';
import type { RoleBindings } from './role-bindings';
import type { ProcessMemories } from './process-memory';
import { browserSteps, type BrowserStepOptions } from './browser-step';
import type { Decision } from './computer-access';
import { callSteps, type CallStepOptions } from './call-step';

declare const QA_MAIL: MailFixture | null;
declare const TEST_TRANSCRIPT: string;
type Publish = <E extends EventChannel>(channel: E, payload: FlowEvents[E]) => void;

export async function createProcesses(db: Storage, logs: SessionLogger, publish: Publish, redactor: Redactor,
  home: string, agent: RehearsalOptions['agent'], computer: () => Promise<ComputerUseStatus>,
  openReplay: OpenReplay, graphAgent: GraphAgent, runtime: () => Runtime | undefined, restart: () => void,
  assist: (input: AssistantRequest) => Promise<AssistantReply>,
  acceptedDraft: (thread: string, target: WorkflowTestTarget) => void,
  account: WatchAccount & CommSession & { computerMail?: MailReader; decided?: (conversation: string, decision: Decision) => boolean; interfaceCheck?: (task: InterfaceCheckTask, signal: AbortSignal, job: { workflowId: string }) => Promise<InterfaceCheckAnswer>;
    /** One screen for the chat, the interface checks and the mail summary. */
    withScreen?: ReturnType<typeof createScreenLock> }, revokeTools: () => void, memories: ProcessMemories, bindings?: RoleBindings,
  teamOptions?: { vault: Pick<Vault, 'put' | 'resolve' | 'remove'>; version: string; deviceName: string },
  company?: CompanySources, channels?: ChannelProcesses, observability?: ObservabilitySource,
  /** S7-08, S8-08: tools of the built-in browser and of programs, so that the access settings show them with the rest. */
  browser?: ToolCatalog,
  /** S7-09: what the browser step of a process needs besides the runs. */
  browserStep?: Omit<BrowserStepOptions, 'db' | 'queue' | 'redactor'>,
  /** S8-06: the calls on servers that agents of runs asked for. */
  serverCalls?: CallStepOptions['calls']) {
  const replay = db.runs.mode === 'replay';
  // S6-17.3a: outside the test profile, events come from the company connectors process.
  const live = replay ? undefined : company;
  function sentryConnection() {
    const found = db.companyConnections.list().find(item => item.connection.kind === 'sentry')?.connection;
    return found?.kind === 'sentry' ? found : undefined;
  }
  // S6-17.5c: the mailbox and the chosen chats of the saved connections.
  const area: MessageAreas | undefined = live && ((trigger, post) => companyArea(db.companyConnections.list().map(view => view.connection), trigger, post));
  const slots = db.getSettings('codex').slots ?? 1;
  const automated = replay && process.env.FLOW_TEST_SENTRY !== '0';
  let sentry: { sample: () => Promise<string> } | undefined;
  let shuttingDown = false;
  function context(run: string, fields: Record<string, string | number> = {}) {
    const { workflowId, event } = db.runs.get(run);
    return { run, data: { workflowId, repo: event.project, ...fields } };
  }
  const playback = createPlayback(
    view => publish('agent.screen', view),
    (view, message) => logs.log('info', 'screen.' + view.state, message, {
      source: 'codex-host', ...context(view.runId), thread: view.threadId,
    }),
  );
  const checks = createVerification(home, db, replay, computer, playback, openReplay, account.owner);
  const withScreen = account.withScreen ?? createScreenLock();
  // S6-17.3d2: outside the test profile the fix works on a company repository; tests run in the Codex sandbox.
  const fix = live && companyFix({ home, db, redactor, gitlab: () => live.gitlab(),
    commands: repositoryCommands({ codexHome: join(home, 'state', 'codex'), codex: codexBinary(),
      closed: () => closedFolders(db.folders.list().map(folder => folder.path)) }) });
  // S6-17.3d3: outside the test profile Codex checks the started application after the person approved it.
  // S7-13: in a tab of the built-in browser with the browser tools, never with computer use in a window of Flow.
  const checkTabs = browserStep?.tools;
  const liveCheck = fix && account.interfaceCheck && checkTabs && companyCheck({ home, db, fix, owner: account.owner,
    tab: (run, address, signal) => checkTabs.checkTab(run, address, signal), check: account.interfaceCheck });
  // S6-17.3e1: the built-in «Разбор ошибок» runs on recorded errors in the test profile and on company errors outside it.
  const builtin = automated || !!fix;
  const work = rehearsal({
    ...(fix && { worktree: fix.worktree, stranded: fix.stranded }),
    home, workspace: () => db.getSettings('data').workspace, permission: liveCheck ? liveCheck.permission : checks.permission,
    verify: liveCheck ? (...args) => withScreen(args[3], () => liveCheck.verify(...args)) : checks.verify,
    session() {
      const user = account.owner(), session = account.sessionId();
      if (!user || !session) throw new Error('No active session');
      return () => {
        if (user !== account.owner() || session !== account.sessionId()) throw new Error('Changed session');
      };
    },
    guard: (run, role) => {
      if (fix) {
        const permitted = () => { if (run.workflowId !== 'sentry-fix' || !fix.repository(run)) throw new Error('Unauthorized role'); };
        permitted();
        return permitted;
      }
      if (!bindings || run.workflowId !== 'sentry-fix' || !runPermitted(db, run)) throw new Error('Unauthorized role');
      return bindings.lock(role, localProject.id, run.workflowId);
    },
    async agent(task, signal) {
      // The cancellation key is local. Only a successful host reply supplies the
      // actual thread identity. Never record prompts, comments, patches or frames.
      const fields = { role: task.role, round: task.round };
      const label = task.role === 'developer' ? 'Разработчик' : 'Ревьюер';
      const scope = context(task.runId, fields);
      logs.log('info', 'codex.turn.start', label + ' · круг ' + task.round, { source: 'codex-host', ...scope });
      try {
        const answer = await agent(fix ? fix.task(task) : task, signal);
        logs.log('info', 'codex.turn.completed', label + ' завершил работу', {
          ...scope, source: 'codex-host', thread: answer.threadId,
          data: { ...scope.data, model: answer.model, outcome: answer.outcome },
        });
        return answer;
      } catch (error) {
        logs.log(signal.aborted ? 'warn' : 'error', 'codex.turn.interrupted', 'Работа агента прервана',
          { ...scope, source: 'codex-host' });
        throw error;
      }
    },
    delivery: replay ? replayDelivery(db, checks.checkEvidence, undefined, account.owner) :
      fix && live ? companyDelivery({ db, fix, gitlab: () => live.gitlab(), owner: account.owner, checkEvidence: checks.checkEvidence, redactor, logs }) : undefined,
    approval: async (run, result) => {
      const previous = db.inbox.list({ runId: run.id, status: 'returned' })[0];
      if (fix) {
        const content = fix.card(run, result, previous?.content.kind === 'change' ? previous.content.draft : undefined);
        if (content.kind !== 'change' || [content.report, content.review, content.diff, ...content.tests, content.draft]
          .some(value => redactor.containsSecret(value))) throw new Error('Unsafe evidence');
        const identity = account.owner();
        if (!identity) throw new Error('Missing reviewer');
        db.inbox.create(run.id, content, identity);
        return;
      }
      if (!replay || !run.event.issue || !result.review || !result.proof || !result.verification) throw new Error('Missing evidence');
      const draft = previous?.content.kind === 'change' ? previous.content.draft :
        'Исправили повторную оплату. Теперь второй клик не создаёт ещё один платёж. Тесты пройдены.';
      for (const value of [result.report, result.review, result.diff, ...result.tests, draft, result.verification.message]) {
        if (value.length > 32768 || redactor.containsSecret(value)) throw new Error('Unsafe evidence');
      }
      const identity = account.owner();
      if (!identity) throw new Error('Missing reviewer');
      db.inbox.create(run.id, {
        kind: 'change', project: run.event.project, issue: run.event.issue.shortId, round: result.round,
        report: result.report, review: result.review, proof: result.proof, diff: result.diff, tests: result.tests,
        verification: result.verification, draft, target: replayTarget(run.id),
      }, identity);
    },
    decision: run => db.inbox.latest(run.id),
  });
  const catalog = replay || live ? workflowCatalog(home, db.graphs, redactor) : undefined;
  const exchange = live && process.platform === 'darwin' ? exchangeMail(home, redactor.containsSecret) : undefined;
  const digest = live && catalog && account.computerMail && dailyMail({
    db, catalog, account, memories, withScreen, status: computer, read: account.computerMail, exchange,
    warn: (run, message) => logs.log('warn', 'mail.unavailable', message, context(run)),
  });
  const sessions = sessionRuns();
  // The original one-argument IPC cancellation uses the last detail explicitly
  // requested by this window. Overview actions carry their own revision.
  const viewed = new Map<string, number>();
  const profiles = new Map<string, Presets>();
  const presets = () => db.getSettings('codex').presets;
  let watches: ReturnType<typeof watchService> | undefined = undefined;
  let comms: (Omit<ReturnType<typeof commService>, 'handlers'> & { handlers: Handlers }) | undefined = undefined;
  let companyChannels: ReturnType<typeof companyComms> | undefined = undefined;
  const runAccess=()=>comms?.grants()??[];
  function readable(id:string) {
    return db.runs.visible(id,runAccess());
  }
  const communication = communicationRuns({db,redactor,account,queue:()=>queue,routes:()=>routing?.messages,waits:()=>watches?.waits,
    changed:()=>publish('comms.changed',null)});
  const comments = live && issueComments({ db, account, jira: () => live.jira(), redactor, logs, changed: () => publish('comments.changed', null) });
  const waits = serverCalls && callSteps({ db, queue: () => queue, calls: serverCalls, redactor,
    log: (level, event, message, run) => logs.log(level, event, message, { source: 'engine', run }) });
  const graph = graphRuns(catalog, graphAgent, run => {
    const { id,event } = run;
    if (commChannel.safeParse(event.source).success && !routing?.messages?.forStep(run)) throw new Error('Missing message grant');
    if (event.source === 'watch') sessions.owner(id);
    if (event.source === 'chat') return db.chats.input(id, sessions.owner(id));
  }, (ctx, node) => {
    if (!watches) throw new Error('Watch unavailable');
    watches.waits.register(ctx, node);
  }, id => profiles.get(id), db.access.enabled, bindings,communication,
  live && { mail: digest, recent: db.routing.recent, connection: name => db.companyConnections.get(name)?.connection,
    comment: (run, body) => comments ? comments.propose(run, body) : undefined, area: area!,
    note: (run, plan, report) => proposeResult(db, memories, run, plan, report) }, () => steps, (run, step) => db.runs.output(run, step, account.owner()), waits);
  const mail = replay && catalog?.mailTemplate && QA_MAIL ? mailWorkflow(home, db, QA_MAIL, redactor, memories, graphAgent, () => queue,
    account.owner, account.sessionId, () => { publish('mail.changed', null); publish('memory.changed', null); }) : undefined;
  /** The built-in mail summary, or a process with the block «Письма» (S8-11). */
  function readsLetters(of: Pick<RunSummary, 'workflowId' | 'version'> | undefined) {
    return !!of?.version && !!mailSource(db.graphs.get(of.workflowId, of.version.revision).graph);
  }
  function permitted(run: RunSummary):boolean {
    if (readsLetters(run)) return !!digest?.permitted(run);
    if (mail?.matches(run)) return mail.permitted(run);
    if (fix && run.workflowId === 'sentry-fix' && !fix.repository(run)) return false;
    return (!commChannel.safeParse(run.event.source).success || !!routing?.messages?.permitted(run)) && runPermitted(db,run);
  }
  function cancelForbidden() {
    for (const run of [...db.runs.stranded(), ...db.runs.unstarted()]) if (!permitted(run)) queue.cancel(run.id);
  }
  function checkMessageRuns() {
    for (const run of [...db.runs.stranded(),...db.runs.unstarted()]) {
      if (commChannel.safeParse(run.event.source).success && !permitted(run)) queue.cancel(run.id);
    }
  }
  const diagnostics = new Map<string, () => void>();
  const lessons = runLessons(db, memories, work.checkSession, graphAgent, redactor, logs);
  // S7-09: the browser step; the test profile and the pilot run it on this computer, never the team server.
  const steps = browserStep && (replay || live) ? browserSteps({ ...browserStep, db, redactor, queue: () => queue, presets }) : undefined;
  const queue: ReturnType<typeof createRunQueue> = createRunQueue({
    store: db.runs, slots, redactor, canRun: permitted, recoveryIds: work.recoveryIds,
    // On the way out too: the run then goes on after the next start.
    recoverable: run => !!steps && permitted(run) && steps.recoverable(run),
    reopen: async (run, port) => steps && !shuttingDown && permitted(run) ? steps.reopen(run, port) : undefined,
    authorize: ctx => mail?.matches(ctx.run) ? mail.authorize(ctx) : ctx.run.version ? graph.authorize(ctx) :
      (ctx.request.kind !== 'checkout' || db.access.enabled('sentry')) && work.authorize(ctx),
    execute: ctx => mail?.matches(ctx.run) ? mail.execute(ctx) : (ctx.run.version ? graph : work).execute(ctx),
    async cleanup(run) {
      const diagnostic = diagnostics.get(run.id);
      diagnostics.delete(run.id);
      if (diagnostic && !shuttingDown && run.status === 'completed') {
        try { diagnostic(); }
        catch { logs.log('warn', 'memory.diagnostic.skipped', 'Не удалось подготовить заметку о проверке', { run: run.id }); }
      }
      if (mail?.matches(run)) return;
      if (run.version) return graph.cleanup(run);
      try { await lessons.reflect(run); }
      finally { await work.cleanup(run); }
    },
    validateCompletion: (run, steps) => mail?.matches(run) ? mail.complete(run, steps.length) :
      (!commChannel.safeParse(run.event.source).success || permitted(run)) && (run.version ? graph : work).validateCompletion(run, steps),
  });
  const power = keepRunsAwake(powerSaveBlocker, () => logs.log('warn', 'power.failed', 'Не удалось изменить запрет сна'));
  queue.events.on('capacity', () => publish('runs.capacity', null));
  queue.events.on('changed', event => {
    if (event.finishedAt) {
      steps?.ended(event);
      viewed.delete(event.id);
      sessions.finish(event.id);
      profiles.delete(event.id);
    } else if (event.version && event.status === 'queued' && !profiles.has(event.id)) {
      const snapshot = presets();
      if (snapshot) profiles.set(event.id, snapshot);
    }
    mail?.changed(event);
    communication.transition(event);
    watches?.waits.changed(event);
    power.changed(event);
    if (!commChannel.safeParse(event.event.source).success || readable(event.id)) publish('runs.changed', event);
    if (event.status === 'waiting') {
      const [item] = db.inbox.list({ runId: event.id, status: 'pending' });
      if (item && db.inbox.visible(item.id,account.owner())) {
        publish('inbox.new', item);
        logs.log('info', 'inbox.new', item.content.kind === 'computer' ?
          'Запрошен доступ к тестовому окну' : 'Изменение ждёт вашего решения', {
          ...context(event.id, { itemId: item.id }),
          thread: item.content.kind === 'computer' ? item.content.threadId : undefined,
        });
      }
    } else if (['failed', 'interrupted', 'cancelled'].includes(event.status)) {
      playback.invalidate(event.id);
      for (const item of db.inbox.expire(event.id)) if (db.inbox.visible(item.id,account.owner())) publish('inbox.changed', item);
    }
  });
  queue.events.on('step', ({ runId, id, status, kind }) => {
    if (kind === 'develop' && status === 'running') playback.discard(runId);
    if (readable(runId)) publish('run.step', { runId, stepId: id, status });
  });
  queue.events.on('log', ({ run, event, message, thread, stepId, model }) => {
    if (commChannel.safeParse(db.runs.get(run).event.source).success) {
      // The general journal must not reveal a reply, the deadline branch, or
      // content extracted from correspondence. Details have a scoped reader.
      if (readable(run)) logs.log('info','run.progress','Изменилось состояние процесса',
        {source:'engine',run,data:stepId?{stepId}:undefined});
      return;
    }
    const level = event.endsWith('.failed') ? 'error' : event.endsWith('.interrupted') ? 'warn' : 'info';
    const fields = { ...(stepId ? { stepId } : {}), ...(model ? { model } : {}) };
    logs.log(level, event, message, { source: 'engine', ...context(run, fields), thread });
  });
  if (replay) await queue.recover(['engine-check', 'sentry-fix', ...db.runs.stranded().map(run => run.workflowId)]);
  else if (live) await queue.recover(['engine-check', 'sentry-fix', ...db.runs.stranded().map(run => run.workflowId)]);
  const bridge = replay || live ? await openBridge(queue.perform) : undefined;
  const template = issueTemplate({
    home,
    attach(api, workflow) {
      if (shuttingDown || !builtin) throw new Error('Disabled workflow');
      queue.attach(api, workflow);
    },
    onChange(summary) {
      publish('workflows.changed', summary);
      if (summary.state === 'active' && (sentry || fix) && !shuttingDown) {
        routing?.recover();
        commands?.recover('execution');
      }
      if (summary.state === 'active') logs.log('info', 'workflow.active', 'Процесс «Разбор ошибок» готов');
      else if (summary.draft || summary.state === 'unavailable') {
        logs.log('warn', 'workflow.' + summary.state, summary.state === 'lastValid' ?
          'Шаблон изменён. Используем последнюю проверенную версию.' : 'Не удалось загрузить процесс «Разбор ошибок».');
      }
    },
  });
  const editor = catalog && workflowEditor(home, runtime, catalog, redactor);
  const tests = catalog && workflowTests({ home, redactor, catalog, history: db.graphs, runtime, presets, bindings, available: db.access.enabled, agent: graphAgent, transcript: TEST_TRANSCRIPT,
    progress: step => publish('workflows.testStep', step),
    ...(live && { company: { connection: (name: string) => db.companyConnections.get(name)?.connection, area } }) });
  let team = undefined as TeamMode | undefined;
  const deploy = catalog && tests && workflowDeployments(db, catalog, tests, queue, (item, stage) => {
    publish('workflows.changed', item);
    logs.log(['failed', 'blocked'].includes(stage) ? 'warn' : 'info', 'workflow.' + stage, {
      ready: 'Версия процесса запущена', inactive: 'Новые запуски отключены', failed: 'Не удалось применить решение',
      blocked: 'Нужно новое согласование', applying: 'Применяем решение', offline: 'Движок отключён',
    }[stage], { data: { workflowId: item.id } });
  },graph=>messageGrant(db,account,graph,area),
  // The team publisher exists only in team mode with an enrolled device (S5-09).
  () => team?.publisher(), digest?.ready);
  const cleanup = weeklyMemoryCleanup({
    db, memories, agent: graphAgent, redactor,
    sessionId: () => account.owner() ? account.sessionId() : undefined,
    reserve: () => shuttingDown ? undefined : queue.reserveMaintenance(),
    changed: () => publish('memory.changed', null),
    failed: () => logs.log('warn', 'memory.cleanup.skipped', 'Не удалось проверить заметки. Проверка повторится позже.'),
  });
  let commMaintenance: ((now:number) => number | undefined) | undefined;
  const schedules = deploy && scheduleRunner({ db, deploy, mailReady: digest?.scheduleReady, maintenance: now => {
      let next: number | undefined;
      try { next = commMaintenance?.(now); }
      catch { logs.log('warn','comm.schedule.failed','Не удалось проверить напоминания.'); }
      const memory = cleanup.tick(now);
      return next === undefined ? memory : Math.min(next,memory ?? Infinity);
    },
    changed: () => publish('schedules.changed', null), blocked: askAgain,
    failed: workflowId => logs.log('warn', 'schedule.failed', 'Не удалось запустить расписание', { data: { workflowId } }),
  });
  if (schedules) {
    powerMonitor.on('suspend', schedules.suspend);
    powerMonitor.on('resume', schedules.resume);
    memories.onSettings(() => { cleanup.revoke(); schedules.tick(); });
    schedules.tick();
  }
  const reviews = catalog && tests && publicationService(catalog, tests, db, item => {
    publish('inbox.publication', item);
    logs.log('info', 'publication.' + item.status, 'Обновлено согласование процесса', {
      data: { workflowId: item.content.workflowId, itemId: item.id, revision: item.content.version.revision, action: item.content.action },
    });
  },graph=>messageGrant(db,account,graph,area), account.owner, exchange?.fingerprint);
  /** A deadline met a process that waits for a new decision: ask for it instead of passing the deadline over in silence. */
  function askAgain(id: string) {
    if (shuttingDown || deploy?.blocked(id) !== 'rights') return;
    try { reviews?.renew(id); } catch { logs.log('warn', 'publication.renew.failed', 'Не удалось подготовить запрос решения', { data: { workflowId: id } }); }
  }
  function publications() {
    if (!reviews || shuttingDown) throw new Error('Approvals unavailable');
    return reviews;
  }
  function testing() {
    if (!tests || shuttingDown) throw new Error('Unavailable');
    return tests;
  }
  function reconcileFiles(notify = false) {
    if (!catalog || shuttingDown) return;
    try {
      for (const item of catalog.list()) if (notify) publish('workflows.changed', deploy?.summary(item.id) ?? item);
      reviews?.refresh();
    } catch { logs.log('warn', 'workflow.scan.failed', 'Не удалось прочитать каталог процессов'); }
  }
  reconcileFiles();
  function drafts() {
    if (!catalog || shuttingDown) throw new Error('Drafts unavailable');
    return catalog;
  }
  /** A cron line may pass the schema and still never come, such as the 31st of February. */
  function checkTrigger(trigger: WorkflowTrigger) {
    try { firstDate(trigger); } catch { throw new Refusal('INVALID_REQUEST'); }
  }
  function saved(result: ReturnType<ReturnType<typeof drafts>['save']>) {
    reviews?.refresh(result.graph.id);
    publish('workflows.changed', deploy?.summary(result.graph.id) ?? drafts().summary(result.graph.id));
    logs.log('info', 'workflow.draft', 'Сохранён черновик процесса', { data: { workflowId: result.graph.id, revision: result.revision } });
    return result;
  }
  function request(command: PublishInput, actor?: WorkflowActor) {
    if (deploy?.busy(command.id)) throw new Error('Deployment in progress');
    return publications().request(command, actor);
  }
  function list() {
    return requests['workflows.list'].result.parse([...(builtin ? [template.summary()] : []),
      ...(catalog?.list().map(item => deploy?.summary(item.id) ?? item) ?? [])]);
  }
  async function test(input: WorkflowTestInput, check?: () => void) {
    const pending = testing().test(input, check);
    reviews?.refresh(input.id);
    const result = await pending;
    if (!shuttingDown) {
      reviews?.refresh(input.id);
      logs.log(result.ok ? 'info' : 'warn', 'workflow.test', result.ok ? 'Черновик проверен' : 'Проверка остановлена',
        { data: { workflowId: input.id, revision: input.version.revision, result: result.ok ? 'ok' : result.reason } });
    }
    return result;
  }
  const commands = catalog && commandReview(db, catalog, item => publish('inbox.command', item), saved, acceptedDraft,
    (conversation, news) => { account.decided?.(conversation, news); });
  const routing = commands && deploy && catalog && eventRouting({
    messages: messageRouting({db,account,catalog,deploy,sessions,area,observe:(event,owner)=>watches?.engine.message(owner,event.id),checked:report=>{
      const current=tests?.checked({id:report.id,version:report.version});
      return !!current && current.profileRevision===report.profileRevision &&
        JSON.stringify(current.profiles)===JSON.stringify(report.profiles);
    },connected:channel=>!shuttingDown && !!comms?.connected(channel)}),
    db, redactor, commands, queue, deploy, catalog, observe: id=>watches?.engine.observe(id), builtinReady: () => !shuttingDown && builtin &&
      ['active', 'lastValid'].includes(template.summary().state), notify: item => publish('inbox.command', item),
    ...(live && { issues: (event: RoutedEvent) => companyIssueMatches(event, sentryConnection()) }),
    ...(fix && { builtinFits(event: RoutedEvent) {
      if (fix.repository({ event })) return true;
      logs.log('warn', 'route.repository', 'Разбор ошибки не запущен: к проекту Sentry не привязан репозиторий с доступом Codex к коду', {
        source: 'connectors', data: { project: event.project } });
      return false;
    } }),
  });
  const connected = new Set<SourceKind>();
  function sourceStatus(id: SourceKind, online: boolean) {
    if (online) connected.add(id); else connected.delete(id);
    watches?.engine.checked(id, online);
    publish('connector.status', { id, status: online ? 'online' : 'offline' });
  }
  const sources = replay && routing ? startSources(home, db, logs, routing.accept, sourceStatus, routing.validate) : undefined;
  if (live && routing) live.start(routing.accept, routing.validate, sourceStatus);
  const feed = sources ?? (live && routing ? live : undefined);
  // Relay events for personal workflows come through the team core with the device token (S5-15):
  // the desktop holds no relay token. Outside team mode, or with the setting off, the loop stays idle.
  const relay = sources && routing ? relaySource({
    feed: async () => team?.relayFeed(), validate: routing.validate, accept: routing.accept, logs,
    status: online => logs.log(online ? 'info' : 'warn', 'relay.status', online ? 'Relay подключён' : 'Relay недоступен', { source: 'connectors' }),
  }) : undefined;
  // Team mode (S5-09): enrollment, connection state, the publisher and team cards, all through
  // the connectors process. Like the relay source it needs the replay connectors profile.
  team = sources && teamOptions ? teamMode({
    db, vault: teamOptions.vault, home, transport: sources.team, logs,
    device: { name: teamOptions.deviceName, platform: process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin',
      version: teamOptions.version },
    changed: view => publish('team.changed', view),
    cards: () => publish('team.cards', null),
    runs: () => publish('team.runs', null),
    reachable: () => { void deploy?.teamChanged(); },
    relay: () => relay?.restart(),
  }) : undefined;
  if (team) {
    powerMonitor.on('suspend', team.suspend);
    powerMonitor.on('resume', team.resume);
    team.start();
  }
  if (relay) {
    powerMonitor.on('suspend', relay.suspend);
    powerMonitor.on('resume', relay.resume);
    relay.start();
  }
  comms = companyChannels = live && channels ? companyComms({ db, auth: account, redactor, logs, processes: channels,
    jobs: { agent: graphAgent, reserve: () => shuttingDown ? undefined : queue.reserveMaintenance() },
    changed: () => publish('comms.changed', null), statusChanged: () => publish('comms.status', null), reschedule: () => schedules?.tick(),
    accessChanged: () => { checkMessageRuns(); watches?.engine.permissions(); reviews?.refresh(); },
    messages: routing?.messages, workflow: communication }) : undefined;
  comms ??= sources && commService(db, account, sources.openStream, redactor, () => publish('comms.changed', null),
    { agent: graphAgent, reserve: () => shuttingDown ? undefined : queue.reserveMaintenance() }, localDispatch(home), telegramRecording(home,redactor),
    () => publish('comms.status',null), () => schedules?.tick(),routing?.messages, () => { checkMessageRuns(); watches?.engine.permissions(); reviews?.refresh(); },communication);
  watches = (replay || live) && catalog && deploy ? watchService(db,account,publish,logs,redactor,catalog,deploy,sessions.start,queue,
    channel=>!shuttingDown && !!comms?.connected(channel), live && (() => db.companyConnections.list().flatMap(({ connection }) => {
      const item = pollableConnection.safeParse(connection);
      return item.success ? [item.data] : [];
    }))) : undefined;
  if (comms) {
    commMaintenance = comms.tick;
    powerMonitor.on('suspend', comms.suspend);
    powerMonitor.on('resume', comms.wake);
    queue.events.on('capacity', comms.kick);
    comms.resume(); schedules?.tick();
  }
  routing?.recover();
  function configureSources() {
    if (!feed || shuttingDown) return;
    const polled = live?.polled() ?? [];
    for (const id of sourceKind.options) {
      // A recorded Sentry starts with its sample; a company system needs its saved connection.
      if (db.access.enabled(id) && (live ? polled.includes(id) : id !== 'sentry' || sentry)) {
        feed.enable(id);
        feed.interval(id, sourceIntervals(db, id));
      } else {
        feed.disable(id);
        connected.delete(id);
      }
    }
    watches?.engine.permissions();
  }
  configureSources();
  commands?.recover();
  const inspect = catalog ? graphInspection(home, runtime) : undefined;
  const tools = catalog && tests && inspect && commands ?
    { ...memoryTools(home, db, memories), ...watches?.tools,
      // S6-17.6: Grafana, Elasticsearch and Jaeger of the saved connections.
      ...(live && observability && observabilityTools(observability)), ...workflowTools({ catalog, list, inspect, tests, test, saved, request, commands }), ...browser,
      ...deploy && executionTools({ db, deploy, queue, catalog, commands, logs, redactor,
        builtinReady: () => !shuttingDown && (replay ? !!sentry : builtin) && template.summary().state === 'active' }) } : {};
  /** Which processes may start depends on the settings: tell the window, and let one go on whose approval fits again. */
  function rightsChanged() {
    reconcileFiles(true);
    void deploy?.reconsider().then(() => { if (!shuttingDown) schedules?.tick(); })
      .catch(() => logs.log('warn', 'workflow.reconsider.failed', 'Не удалось перепроверить процессы после смены прав'));
  }
  function accessUpdated(sourcesChanged: boolean) {
    comms?.revoke(); comms?.resume(); revokeTools(); lessons.revoke(); cleanup.revoke();
    if (sourcesChanged) {
      configureSources();
      tests?.accessChanged();
    }
    cancelForbidden();
    rightsChanged();
    publish('settings.accessChanged', null);
  }
  const access = (replay || !!live) && controls(db, tools, id => connected.has(id),
    edit => {
      if (edit.kind !== 'tool') return accessUpdated(edit.kind === 'domain' || edit.kind === 'source');
      // S8-13: every call reads the right anew, so the turns that go on keep their other tools.
      reviews?.refresh();
      publish('settings.accessChanged', null);
    });
  const handlers: Handlers = {
    ...catalog && repositoryHandlers(db, account.owner, redactor,
      () => ['sentry-fix', ...catalog.list().filter(row => row.state === 'active').map(row => row.id)].slice(0, 100),
      () => { comms?.abortPreviews(); revokeTools(); if (live) cancelForbidden(); rightsChanged(); publish('settings.accessChanged', null); publish('memory.changed', null); }),
    ...access && { 'settings.access': access.read, 'settings.editAccess': access.edit },
    ...watches?.handlers,
    ...(comments ? comments.handlers : {}),
    // The training mailbox. «Входящие» ask for its cards in every build.
    ...(mail ? mail.handlers : { 'inbox.mail': () => [] }),
    ...comms?.handlers,
    // Without the connectors profile the desktop stays in Solo and shows that.
    ...!team && {
      'team.status': () => deploymentView.parse({ mode: 'solo', server: null, enrolled: false, problem: null,
        status: { state: 'solo', server: null, user: null, checkedAt: null, version: null, engine: null, agents: null } }),
      'team.cards': () => [],
      'team.overview': () => null,
    },
    ...team && {
      'team.status': () => team!.view(),
      'team.enroll': input => team!.enroll(input),
      'team.mode': mode => team!.setMode(mode),
      'team.forget': () => team!.forget(),
      'team.relayEvents': enabled => team!.setRelayEvents(enabled),
      'team.cards': () => team!.cards(),
      'team.overview': () => team!.overview(),
      'team.decide': decision => team!.decide(decision),
    },
    'schedules.list': () => schedules?.list() ?? [],
    'schedules.preview': trigger => nextDates(trigger).map(date => date.toISOString()),
    'schedules.save': ({ id, version, trigger }) => {
      const draft = drafts().get(id).draft;
      if (!draft || !sameRevision(draft, version)) throw new Refusal('CONFLICT');
      checkTrigger(trigger);
      return saved(drafts().save({ graph: withTrigger(draft.graph,trigger), expected: version }));
    },
    'schedules.control': input => {
      if (!schedules || shuttingDown) throw new Error('Unavailable');
      schedules.control(input);
      if (!input.enabled && readsLetters(db.schedules.get(input.workflowId))) cancelForbidden();
      reviews?.refresh(input.workflowId);
      return null;
    },
    'connectors.sample': example => {
      if (!sources || shuttingDown) throw new Error('Unavailable');
      return sources.sample(example);
    },
    'rules.sample': async () => {
      if (!sentry || shuttingDown || !routing) throw new Error('Unavailable');
      const id = await sentry.sample();
      const outcomes = routing.results(id);
      return outcomes[0] ?? { kind: db.routing.deliveries(id).some(route => !route.delivered) ? 'pending' : 'skipped' };
    },
    'rules.list': () => routing?.list().filter(rule => !redactor.containsSecret(JSON.stringify(rule))) ?? [],
    'rules.save': rule => {
      if (!routing || shuttingDown) throw new Error('Unavailable');
      const result = routing.save(rule);
      reviews?.refresh();
      publish('rules.changed', result);
      return result;
    },
    'inbox.commands': () => commands ? db.commands.list() : [],
    'inbox.retryCommand': id => {
      if (!commands || shuttingDown) throw new Error('Unavailable');
      return commands.retry(id);
    },
    'inbox.decideCommand': input => {
      if (!commands || shuttingDown) throw new Error('Unavailable');
      const result = commands.decide(input);
      routing?.flush();
      return result;
    },
    'workflows.edit': target => editor && !shuttingDown ? editor.open(target) : { status: 'unavailable' },
    'workflows.assist': input => {
      const record = drafts().get(input.id);
      if (!sameRevision(input.version, record.draft) || record.conflict || record.applied?.status === 'archived')
        throw new Error('Stale workflow');
      return assist(input);
    },
    'workflows.requestPublication': command => request(command),

    'workflows.retryDeployment': async id => {
      if (!deploy || shuttingDown || deploy.state(id) !== 'failed') throw new Error('Not retryable');
      await deploy.retry(id, restart);
      return null;
    },
    'inbox.publications': () => reviews?.list() ?? [],
    'inbox.decidePublication': async command => {
      if (!deploy || deploy.busy(db.publications.get(command.id).content.workflowId)) throw new Error('Unavailable');
      const item = publications().decide(command);
      if (item.status === 'approved') {
        if (readsLetters(item.content)) cancelForbidden();
        checkMessageRuns();
        await deploy.apply(item.content.workflowId);
        schedules?.tick();
        publish('schedules.changed', null);
      }
      return item;
    },
    'workflows.validate': graph => testing().validate(graph),
    'workflows.lastTest': target => testing().checked(target),
    'workflows.cancelTest': id => { testing().cancel(id); return null; },
    'workflows.test': test,
    'workflows.list': list,

    'workflows.builtin': () => builtin || replay ? issueTopology() : [],
    'workflows.get': id => ({ ...drafts().get(id), deployment: deploy?.state(id), blocked: deploy?.blocked(id) }),
    'workflows.version': ({ id, revision }) => drafts().version(id, revision),
    'workflows.saveDraft': input => { checkTrigger(input.graph.trigger); return saved(drafts().save(input)); },
    'workflows.create': input => saved(drafts().create(input)),
    'workflows.remove': input => {
      if (deploy?.busy(input.id)) return { ok: false, reason: 'changed' };
      const result = drafts().remove(input);
      if (result.ok) {
        // A card that asked to publish the draft has nothing to publish.
        reviews?.refresh(input.id);
        publish('workflows.changed', drafts().summary(input.id));
        logs.log('info', 'workflow.removed', 'Черновик процесса удалён', { data: { workflowId: input.id } });
      }
      return result;
    },
    'workflows.restore': input => saved(drafts().restore(input)),
    'screen.status': id => replay && readable(id) ? playback.status(id) : null,
    'screen.takeover': async id => {
      if (!replay || shuttingDown) throw new Error('Inactive');
      if (!readable(id.runId)) throw new Error('Unknown run');
      await playback.takeover(id);
      return null;
    },
    'screen.release': async id => {
      if (!replay || shuttingDown) throw new Error('Inactive');
      if (!readable(id.runId)) throw new Error('Unknown run');
      await playback.release(id);
      return null;
    },
    'inbox.drafts': () => replay || live ? db.deliveries.drafts(account.owner()) : [],
    'inbox.preview': async input => {
      const owner = account.owner(), session = account.sessionId();
      if (!owner || !session || !db.inbox.visible(input.id,owner)) throw new Error('Unavailable');
      const result = await checks.preview(input);
      if (account.owner() !== owner || account.sessionId() !== session) throw new Error('Account changed');
      return result;
    },
    'inbox.list': filter => replay || live ? db.inbox.list(filter, { owner: account.owner() }) : [],
    'inbox.decide': async raw => {
      if (shuttingDown || (replay ? !sentry : !fix)) throw new Error('Unavailable workflow');
      if ('patch' in raw && redactor.containsSecret(raw.patch)) throw new Error('Sensitive text');
      if (!db.inbox.visible(raw.id,account.owner())) throw new Error('Unavailable');
      const pending = db.inbox.get(raw.id);
      work.checkSession(pending.runId);
      if (raw.decision === 'approve') {
        if (pending.status !== 'pending' || pending.version !== raw.version || pending.digest !== raw.digest) {
          throw new Error('Stale approval');
        }
        await checks.checkEvidence(pending);
        try { await work.checkReviewed(pending.runId, pending.content.kind === 'change' ? pending.content.diff : undefined); }
        catch (error) {
          const now = db.inbox.get(pending.id);
          if (now.status === 'pending' && now.version === pending.version && now.digest === pending.digest)
            queue.cancel(pending.runId);
          throw error;
        }
        if (fix) {
          // Outside the test profile the run's repository must still be the one the process may show Codex.
          if (!fix.repository(db.runs.get(pending.runId)) || pending.content.kind === 'computer' && !db.access.application())
            throw new Error('Permission revoked');
        } else {
          if (!db.access.repo(localProject.id) || !db.access.enabled('sentry')) throw new Error('Permission revoked');
          if (pending.content.kind === 'computer' ? !db.access.application() : !db.access.enabled('gitlab'))
            throw new Error('Permission revoked');
        }
        if (shuttingDown || (replay ? !sentry : !fix)) throw new Error('Unavailable workflow');
      }
      work.checkSession(pending.runId);
      if (raw.decision === 'edit') db.inbox.decide(raw);
      else queue.resume(pending.runId, () => db.inbox.decideAndResume(raw));
      const item = db.inbox.get(raw.id);
      if (!db.inbox.visible(item.id,account.owner())) throw new Error('Account changed');
      publish('inbox.changed', item);
      if (pending.content.kind === 'computer') {
        logs.log('info', 'inbox.computer.' + raw.decision, raw.decision === 'approve' ?
          'Доступ к тестовому окну разрешён' : 'Доступ к тестовому окну отклонён',
        { ...context(item.runId, { itemId: item.id }), thread: pending.content.threadId });
        return null;
      }
      logs.log('info', 'inbox.' + raw.decision, {
        approve: 'Изменения одобрены', reject: 'Изменения отклонены',
        return: 'Отправлено на доработку', edit: 'Черновик ответа изменён',
      }[raw.decision], context(item.runId, { itemId: item.id }));
      return null;
    },
    'runs.overview': () => {
      if ((!replay && !live) || shuttingDown) throw new Error('Disabled workflow');
      const runId = playback.heldBy();
      const state = runId && playback.status(runId)?.state;
      return { ...queue.overview(runAccess()), screen: runId && state && !['done', 'stopped'].includes(state)
        ? { runId, manual: state === 'paused' || state === 'resuming' } : null };
    },
    'runs.control': input => {
      if ((!replay && !live) || shuttingDown) throw new Error('Disabled workflow');
      if (input.kind!=='pause' && !readable(input.runId)) throw new Error('Unknown run');
      queue.control(input);
      if (input.kind === 'priority') publish('runs.changed', db.runs.get(input.runId));
      if (input.kind === 'pause') logs.log('info', input.paused ? 'queue.paused' : 'queue.resumed',
        input.paused ? 'Запуск очереди приостановлен' : 'Запуск очереди возобновлён');
      else if (!commChannel.safeParse(db.runs.get(input.runId).event.source).success)
        logs.log('info', 'queue.' + input.kind, input.kind === 'cancel' ? 'Прогон отменён вручную' : 'Приоритет изменён',
        context(input.runId, input.kind === 'priority' ? { priority: input.priority } : {}));
      return null;
    },
    'runs.list': () => replay || live ? db.runs.list(runAccess()) : [],
    'runs.get': id => {
      if (!replay && !live) throw new Error('Disabled workflow');
      if (!readable(id)) throw new Error('Unknown run');
      const owner=account.owner();
      const detail = { ...db.runs.detail(id), delivery: db.deliveries.read(id,owner) };
      if (owner && commChannel.safeParse(detail.event.source).success && detail.event.externalId) {
        detail.conversationId=db.comms(owner).events.read(detail.event.externalId)?.thread;
      }
      if (!detail.finishedAt) viewed.set(id, detail.controlRevision);
      return detail;
    },
    'runs.recent': query => replay || live ? db.runs.recent(query, runAccess()) : [],
    'runs.output': ({ runId, stepId }) => {
      if ((!replay && !live) || !readable(runId)) throw new Error('Unknown run');
      return db.runs.output(runId, stepId, account.owner()) ?? null;
    },
    // S6-17.4: the merge request of a run in the person's browser. The address comes from the receipt and the saved connection.
    'runs.openMergeRequest': async id => {
      if (!live || !readable(id)) throw new Error('Unknown run');
      const result = db.deliveries.read(id, account.owner()), origin = live.gitlab()?.connection.origin;
      if (!result || result.stage === 'push' || !origin ||
          result.mr.url !== origin + result.target.repository + '/-/merge_requests/' + result.mr.iid) throw new Error('No merge request');
      await shell.openExternal(result.mr.url);
      return null;
    },
    'runs.start': async ({ workflowId, priority, version }) => {
      if (version && deploy && !shuttingDown) return { runId: deploy.enqueue(workflowId, version, undefined, priority).run.id };
      if (workflowId === 'sentry-fix' && sentry && routing && !shuttingDown && ['active', 'lastValid'].includes(template.summary().state)) {
        const result = routing.results(await sentry.sample()).find(item => item.kind === 'run' && item.workflowId === workflowId);
        if (result?.kind !== 'run') throw new Error('No authorized run');
        return { runId: result.runId };
      }
      if ((!replay && !live) || workflowId !== 'engine-check') throw new Error('Disabled workflow');
      const { run } = queue.enqueue(workflowId, {
        source: 'manual', key: randomUUID(), title: 'Проверка движка', project: 'demo', time: new Date().toISOString(),
      }, priority);
      try {
        if (account.owner()) diagnostics.set(run.id, memories.session().observeDiagnostic(run.id));
      } catch { logs.log('warn', 'memory.diagnostic.unavailable', 'Библиотека памяти недоступна', { run: run.id }); }
      return { runId: run.id };
    },
    'runs.cancel': id => {
      const revision = viewed.get(id);
      if (revision === undefined) throw new Error('Read the current run first');
      return handlers['runs.control']!({ kind: 'cancel', runId: id, revision });
    },
  };
  return {
    handlers, tools,runAccess,
    /** S7-09: the browser steps of runs, for the decisions on their cards. */
    browserSteps: steps,
    /** S8-06: what became of a call an agent of a run asked for. */
    callDecided: waits?.decided,
    /** S7-13: the running interface check a gateway subject belongs to, for the browser tools of its tab. */
    checkSubject: (subject: ToolSubject) => liveCheck ? liveCheck.subject(subject) : undefined,
    activeWorkflow: (id: string) => !!catalog?.list().some(row => row.state === 'active' && row.id === id),
    /** S7-12: the draft and published graphs, read only, for who uses an extension. A damaged record is skipped. */
    graphs() {
      if (!catalog || shuttingDown) return [];
      return catalog.list().flatMap(({ id }) => {
        try {
          const { draft, published } = catalog.get(id);
          return [{ id, draft: draft?.graph ?? null, published: published?.graph ?? null }];
        } catch { return []; }
      });
    },
    imported(groups: ImportGroup[], ruleIds: string[]) {
      if (groups.some(id => id === 'repos' || id === 'permissions' || id === 'connections')) accessUpdated(groups.includes('connections'));
      if (groups.includes('watches') && !groups.includes('connections')) configureSources();
      for (const id of ruleIds) {
        const rule = db.routing.get(id);
        if (rule && !rule.contains && !redactor.containsSecret(JSON.stringify(rule))) publish('rules.changed', rule);
      }
      if (groups.includes('codex') || groups.includes('rules')) reviews?.refresh();
      if (groups.includes('schedules')) publish('schedules.changed', null);
      if (groups.includes('processes')) cleanup.revoke();
      if (groups.includes('repos') || groups.includes('processes')) publish('memory.changed', null);
    },
    stageWorkflow(graph: Parameters<ReturnType<typeof drafts>['save']>[0]['graph']) {
      if (drafts().files.ids().includes(graph.id)) throw new Error('Existing workflow file');
      return saved(drafts().save({ graph, expected: null }, { by: 'file', tool: 'import' }));
    },
    watchSession() {
      if (!shuttingDown) { comms?.resume(); watches?.session(); schedules?.tick(); }
    },
    targets(): ChatRouteOption[] {
      if (!catalog || !deploy || shuttingDown) return [];
      return catalog.list().flatMap(({ id, state }) => {
        if (state !== 'active' || deploy.state(id) !== 'ready') return [];
        const { published } = catalog.get(id);
        if (!published || published.graph.trigger.kind !== 'chat') return [];
        const { revision, digest, graph } = published;
        return [{ kind: 'process' as const, id, version: { revision, digest }, name: graph.name }];
      });
    },
    closeSessionRuns() {
      if (shuttingDown) return;
      for (const run of [...db.runs.stranded(), ...db.runs.unstarted()]) if (readsLetters(run)) queue.cancel(run.id);
      comms?.revoke(); viewed.clear(); diagnostics.clear(); lessons.revoke(); cleanup.revoke(); mail?.revoke(); watches?.waits.revoke(); sessions.revoke(queue.cancel);
      for (const id of work.expiredSessions()) queue.cancel(id);
    },
    dispatchMessage({ id, version }: Pick<ChatRouteOption, 'id' | 'version'>, runId: string, current: () => string | undefined) {
      const source = catalog?.get(id).published;
      if (shuttingDown || !current() || !deploy || !source || !sameRevision(source, version) ||
          source.graph.trigger.kind !== 'chat') throw new Error('Chat workflow unavailable');
      return sessions.start(runId, current, canStart => deploy.enqueue(id, version, {
        source: 'chat', key: runId, project: source.graph.project, time: new Date().toISOString(), title: 'Сообщение из чата',
      }, 0, { id: runId, canStart }).run.id);
    },
    resize: queue.resize,
    /** Someone signed in to a messenger or left it (S6-17.5b). */
    sessionChanged(connection: ChannelConnection, state: 'ready' | 'left') {
      if (!shuttingDown) companyChannels?.sessionChanged(connection, state);
    },
    connectionChanged(before?: ServiceConnection, after?: ServiceConnection) {
      if (!shuttingDown) companyChannels?.connectionChanged(before, after);
    },
    profilesChanged() { reviews?.refresh(); },
    configureSources,
    configChanged() {
      reconcileFiles(true);
      if (!shuttingDown && builtin) void template.refresh();
    },
    screenClosed() {
      viewed.clear();
      void editor?.close();
      const run = playback.heldBy();
      if (run && !shuttingDown && db.runs.get(run).status === 'running') queue.cancel(run);
    },
    engine: {
      slots, bridge: bridge?.credentials,
      async onReady(api: N8nApi) {
        if ((!replay && !live) || shuttingDown) return;
        const check = await installCheck(api);
        if (shuttingDown) return;
        queue.connect(api, [check]);
        if (mail) {
          try { await mail.connect(api); }
          catch { logs.log('warn', 'mail.template.unavailable', 'Учебный почтовый процесс недоступен'); }
        }
        if (builtin) await template.connect(api);
        await deploy?.connect(api);
        if (shuttingDown) return;
        if (automated && routing && sources) {
          sentry = { sample: async () => (await sources.sample({ source: 'sentry', action: 'created' }))[0]! };
          configureSources();
        }
        routing?.recover();
        commands?.recover('execution');
        schedules?.connect();
      },
      onDisconnect() {
        mail?.disconnect();
        schedules?.disconnect();
        deploy?.disconnect();
        template.disconnect();
        if (sources) { sources.disable('sentry'); connected.delete('sentry'); }
        sentry = undefined;
        queue.disconnect();
      },
    },
    async close() {
      shuttingDown = true;
      steps?.close();
      lessons.close();
      memories.onSettings();
      if (schedules) {
        powerMonitor.off('suspend', schedules.suspend);
        powerMonitor.off('resume', schedules.resume);
        schedules.close();
      }
      template.disconnect();
      if (comms) {
        powerMonitor.off('suspend', comms.suspend);
        powerMonitor.off('resume', comms.wake);
        queue.events.off('capacity', comms.kick);
        await comms.close();
      }
      if (relay) {
        powerMonitor.off('suspend', relay.suspend);
        powerMonitor.off('resume', relay.resume);
        relay.close();
      }
      if (team) {
        powerMonitor.off('suspend', team.suspend);
        powerMonitor.off('resume', team.resume);
        team.close();
      }
      const stopping = sources?.close();
      sentry = undefined;
      try { await Promise.allSettled([cleanup.close(), queue.close(), stopping, watches?.close(), tests?.close(), deploy?.close(), inspect?.close(), editor?.close()]); }
      finally {
        power.close();
        await Promise.all([checks.close(), bridge?.close()]);
      }
    },
  };
}
