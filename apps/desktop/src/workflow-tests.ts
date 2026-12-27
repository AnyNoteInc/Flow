import type { Redactor } from '@flow/logging';
import { communicationPlan } from './comm-workflow';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { EngineTimeout, confirmLabStep, executeDraft, withLab, type N8nApi, type PerformStep, type Runtime } from '@flow/engine';
import type { Storage } from '@flow/db';
import {
  dailyMailId, isDailyMail, type Presets, type SourceKind, sameRevision, workflowTestReport, type WorkflowTestInput, type WorkflowTestResult,
  type WorkflowTestTarget, type VersionedWorkflow, type WorkflowDocument, type WorkflowValidation, type ServiceConnection,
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

export function testPlan(input: WorkflowTestInput, document: VersionedWorkflow, agent: GraphAgent, signal: AbortSignal, presets?: Presets,redactor?:Redactor, company?: Company) {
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
  const perform: PerformStep = async (request, transport) => {
    const cancellation = transport ? AbortSignal.any([signal, transport]) : signal;
    if (running || failure || !engine || input.id !== document.graph.id || request.runId !== input.testId ||
        (execution && request.executionId !== execution)) {
      failure = new TestFailure('unexpectedStep');
      throw failure;
    }
    running = true;
    try {
      cancellation.throwIfAborted();
      passApprovals();
      const node = expectedNode(document, input.version, steps.length, request);
      const previous = document.graph.nodes[steps.length - 1];
      const preview = previous?.type==='wait' || previous?.type==='awaitReply';
      if ((node.type === 'wait' || node.type==='awaitReply' || node.type==='communicate' || node.type === 'browser') !== !!request.preview ||
          // An agent always brings its resume endpoint (S8-06); in a trial run it has no servers and so nothing to wait for.
          (request.resumeUrl && node.type !== 'agent') || request.response !== (preview ? 'reply' : undefined)) throw new TestFailure('unexpectedStep');
      await confirmLabStep(engine.api, request.executionId, engine.id);
      execution = request.executionId;
      if (delivery) await delivery.apply(node,cancellation,undefined,request.response && {outcome:request.response});
      else if (!mail) await summary.apply(node, cancellation, request.response);
      cancellation.throwIfAborted();
      steps.push(node.id);
      return { runId: request.runId, outcome: 'next' };
    } catch (error) {
      failure = error instanceof TestFailure ? error : new TestFailure('unexpectedStep');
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
    // The fixed Apple Mail task has no repository, external tools or custom role files.
    if (isDailyMail(graph)) return { presets: settings, revision: undefined };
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
    // A live Codex answers slower than a recorded thread.
    const deadline = AbortSignal.timeout(options.timeout ?? (options.company ? 300_000 : 75_000));
    const signal = AbortSignal.any([controller.signal, deadline]);
    let plan: ReturnType<typeof testPlan> | undefined;
    try {
      const runtime = options.runtime();
      if (!runtime) throw new TestFailure('unavailable');
      const document = current(input);
      const validation = validate(document.graph);
      if (!validation.ok) return validation;
      history.forgetTest(input.id, input.version);
      const { presets: snapshot, revision: profileRevision } = configuration(document.graph);
      const profiles = testedProfiles(document.graph, snapshot);
      const fixed = isDailyMail(document.graph) || document.graph.nodes.some(node => node.type === 'communicate');
      const agent = fixed ? options.agent : options.bindings?.forGraph(options.agent, document.graph, profileRevision) ?? options.agent;
      const guard = testPlan(input, document, agent, signal, snapshot,options.redactor, options.company);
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
      const reason = controller.signal.aborted ? 'cancelled' : deadline.aborted || error instanceof EngineTimeout ? 'timeout' :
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
