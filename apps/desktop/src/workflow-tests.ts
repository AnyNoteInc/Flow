import type { Redactor } from '@flow/logging';
import { communicationPlan } from './comm-workflow';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { EngineTimeout, confirmLabStep, draftSeconds, executeDraft, withLab, type N8nApi, type PerformStep, type Runtime } from '@flow/engine';
import type { Storage } from '@flow/db';
import {
  dailyMailId, isDailyMail, mailSource, type Presets, type SourceKind, sameRevision, unseenTexts, workflowTestReport, type WorkflowTestInput, type WorkflowTestResult,
  type WorkflowTestStep, type WorkflowTestTarget, type VersionedWorkflow, type WorkflowDocument, type WorkflowValidation, type ServiceConnection,
} from '@flow/shared';
import { testedProfiles, expectedNode, localSummary, summaryFixture, TestFailure, type GraphAgent } from './summary';
import type { RoleBindings } from './role-bindings';
import { companySummary } from './company-summary';
import { dailyMailFixture, dailyMailPreview, substituteData, substituteValidation } from './substitute';
import type { MessageAreas } from './message-routing';
import type { WorkflowCatalog } from './workflow-catalog';

interface Options {
  redactor?:Redactor;
  home: string;
  catalog: WorkflowCatalog;
  history: Storage['graphs'];
  runtime: () => Runtime | undefined;
  agent: GraphAgent;
  presets?: () => Presets | undefined;
  bindings?: RoleBindings;
  available?: (source: SourceKind) => boolean;
  transcript: string;
  timeout?: number;
  /** S6-17.3c: outside the test profile a test runs on data built from the process (substitute.ts). */
  company?: Company;
  /** S8-11: each block as the check reaches and leaves it. */
  progress?: (step: WorkflowTestStep) => void;
}
interface Company { connection: (name: string) => ServiceConnection | undefined; area?: MessageAreas }

/** The live executor on substitute data, reporting in the shape of a test report. */
function substituteSummary(document: VersionedWorkflow, agent: GraphAgent, company: Company, presets?: Presets) {
  const steps = companySummary({ agent, ...substituteData(document.graph), connection: company.connection, ...(presets && { presets }) });
  return {
    apply: steps.apply,
    result() {
      const { summary, channel, events } = steps.result();
      if (!summary) throw new TestFailure('unexpectedStep');
      return { summary, ...(channel && { channel }), events, sent: 0 as const };
    },
  };
}

export function testPlan(input: WorkflowTestInput, document: VersionedWorkflow, agent: GraphAgent, signal: AbortSignal, presets?: Presets,redactor?:Redactor, company?: Company,
  progress?: Options['progress']) {
  const steps: string[] = [];
  let execution: string | undefined;
  let engine: { api: Pick<N8nApi, 'request'>; id: string } | undefined;
  let running = false;
  let failure: TestFailure | undefined;
  const mail = isDailyMail(document.graph);
  if (document.graph.id === dailyMailId && !mail) throw new TestFailure('forbidden');
  const delivery = document.graph.nodes.some(node=>node.type==='communicate') ? communicationPlan(document.graph,agent,presets,redactor,company && (company.area ?? (() => false))) : undefined;
  const summary = company ? substituteSummary(document, agent, company, presets) : localSummary(agent, undefined, presets);
  // A team approval waits for a person on the server. The test on recorded data has no
  // team inbox: the lab graph leaves the approval out and the plan records it as passed.
  const passApprovals = () => {
    while (steps.length && document.graph.nodes[steps.length]?.type === 'approval') steps.push(document.graph.nodes[steps.length]!.id);
  };
  const report = (nodeId: string, status: WorkflowTestStep['status'], summary?: string) =>
    progress?.({ testId: input.testId, workflowId: input.id, nodeId, status, ...(summary && { summary: summary.slice(0, 2000) }) });
  const perform: PerformStep = async (request, transport) => {
    const cancellation = transport ? AbortSignal.any([signal, transport]) : signal;
    if (running || failure || !engine || input.id !== document.graph.id || request.runId !== input.testId ||
        (execution && request.executionId !== execution)) {
      failure = new TestFailure('unexpectedStep');
      throw failure;
    }
    running = true;
    let node: ReturnType<typeof expectedNode> | undefined;
    try {
      cancellation.throwIfAborted();
      passApprovals();
      node = expectedNode(document, input.version, steps.length, request);
      const previous = document.graph.nodes[steps.length - 1];
      const preview = previous?.type==='wait' || previous?.type==='awaitReply';
      if ((node.type === 'wait' || node.type==='awaitReply' || node.type==='communicate' || node.type === 'browser') !== !!request.preview || request.resumeUrl ||
          request.response !== (preview ? 'reply' : undefined)) throw new TestFailure('unexpectedStep');
      await confirmLabStep(engine.api, request.executionId, engine.id);
      execution = request.executionId;
      report(node.id, 'running');
      const done = delivery ? await delivery.apply(node,cancellation,undefined,request.response && {outcome:request.response}) :
        mail ? dailyMailPreview : await summary.apply(node, cancellation, request.response);
      cancellation.throwIfAborted();
      steps.push(node.id);
      report(node.id, 'completed', done?.summary);
      return { runId: request.runId, outcome: 'next' };
    } catch (error) {
      failure = error instanceof TestFailure ? error : new TestFailure('unexpectedStep');
      if (node) report(node.id, 'failed');
      throw failure;
    } finally { running = false; }
  };
  return {
    perform, failure: () => failure,
    bind(api: Pick<N8nApi, 'request'>, id: string) {
      if (engine) throw new TestFailure('unexpectedStep');
      engine = { api, id };
    },
    finish(id: string) {
      if (failure) throw failure;
      if (!running) passApprovals();
      if (id !== execution || running || steps.length !== document.graph.nodes.length) throw new TestFailure('unexpectedStep');
      return { executionId: id, steps, ...(mail ? dailyMailPreview : (delivery ?? summary).result()) };
    },
  };
}

export function workflowTests(options: Options) {
  const { history, catalog } = options;
  const fixtures = options.company ? substituteValidation(options.company.connection, options.company.area) : summaryFixture(options.transcript);
  let pending: { id: string; controller: AbortController; result: Promise<WorkflowTestResult> } | undefined;
  let closed = false;
  function validate(graph: WorkflowDocument): WorkflowValidation {
    if (closed || graph.nodes.some(node => (node.type === 'collect' || node.type === 'wait') &&
        options.available?.(node.parameters.source) === false)) return { ok: false, reason: 'unavailable' };
    return fixtures.validate(graph);
  }
  function configuration(graph: WorkflowDocument) {
    const settings = options.presets?.();
    // A process that reads letters has no repository, external tools or custom role files.
    if (mailSource(graph)) return { presets: settings, revision: undefined };
    return options.bindings?.configuration(graph, settings) ?? { presets: settings, revision: undefined };
  }
  function checked(target: WorkflowTestTarget) {
    const saved = history.tested(target.id, target.version);
    if (saved?.fixture !== (options.company && target.id === dailyMailId ? dailyMailFixture : fixtures.fixture)) return null;
    const { graph } = catalog.version(target.id, target.version.revision);
    try {
      const next = configuration(graph);
      return saved.profileRevision === next.revision &&
        isDeepStrictEqual(saved.profiles ?? testedProfiles(graph), testedProfiles(graph, next.presets)) ? saved : null;
    } catch { return null; }
  }
  function current(input: WorkflowTestInput) {
    const { draft, applied } = catalog.get(input.id);
    if (!draft || !sameRevision(input.version, draft) || applied?.status === 'archived') throw new TestFailure('stale');
    return draft;
  }
  async function run(input: WorkflowTestInput, controller: AbortController, check?: () => void): Promise<WorkflowTestResult> {
    let deadline: AbortSignal | undefined;
    let plan: ReturnType<typeof testPlan> | undefined;
    try {
      const runtime = options.runtime();
      if (!runtime) throw new TestFailure('unavailable');
      const document = current(input);
      // The graph decides how long its check may take; an empty n8n needs up to 75 seconds more to start.
      deadline = AbortSignal.timeout(options.timeout ?? 85_000 + draftSeconds(document.graph) * 1000);
      const signal = AbortSignal.any([controller.signal, deadline]);
      const validation = validate(document.graph);
      if (!validation.ok) return validation;
      if (unseenTexts(document.graph).length) return { ok: false, reason: 'text' };
      history.startTest(input.id, input.version);
      const { presets: snapshot, revision: profileRevision } = configuration(document.graph);
      const profiles = testedProfiles(document.graph, snapshot);
      const fixed = !!mailSource(document.graph) || document.graph.nodes.some(node => node.type === 'communicate');
      const agent = fixed ? options.agent : options.bindings?.forGraph(options.agent, document.graph, profileRevision) ?? options.agent;
      const guard = testPlan(input, document, agent, signal, snapshot,options.redactor, options.company, options.progress);
      plan = guard;
      const execution = await withLab(runtime, join(options.home, 'state', 'n8n'), signal,
        api => executeDraft(api, document.graph, input.testId, id => guard.bind(api, id)), guard.perform);
      signal.throwIfAborted();
      current(input);
      const final = configuration(document.graph);
      if (profileRevision !== final.revision || !isDeepStrictEqual(profiles, testedProfiles(document.graph, final.presets)))
        throw new TestFailure('stale');
      const report = workflowTestReport.parse({ ok: true, profiles, ...(profileRevision && { profileRevision }), ...input, ...plan.finish(execution),
        fixture: validation.fixture, finishedAt: new Date().toISOString() });
      check?.();
      history.recordTest(report);
      return report;
    } catch (error) {
      const reason = controller.signal.aborted ? 'cancelled' : deadline?.aborted || error instanceof EngineTimeout ? 'timeout' :
        plan?.failure()?.reason ?? (error instanceof TestFailure ? error.reason : 'engine');
      return { ok: false, reason };
    }
  }
  function test(input: WorkflowTestInput, check?: () => void): Promise<WorkflowTestResult> {
    if (closed || pending) return Promise.resolve({ ok: false, reason: closed ? 'unavailable' : 'busy' });
    const controller = new AbortController();
    const result = run(input, controller, check).finally(() => { pending = undefined; });
    pending = { id: input.testId, controller, result };
    return result;
  }
  return {
    validate, checked, test,
    /** What the agent blocks would work with in a run started now. */
    profiles: (graph: WorkflowDocument) => testedProfiles(graph, configuration(graph).presets),
    accessChanged() { pending?.controller.abort(); },
    cancel(id: string) { if (pending?.id === id) pending.controller.abort(); },
    async close() {
      closed = true;
      pending?.controller.abort();
      await pending?.result;
    },
  };
}
export type WorkflowTests = ReturnType<typeof workflowTests>;
