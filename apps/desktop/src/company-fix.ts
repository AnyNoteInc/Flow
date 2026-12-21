import type { Storage } from '@flow/db';
import { companyWorktree, removeRunWorktree, type RunWorktree, type WorkResult } from '@flow/engine';
import type { Redactor } from '@flow/logging';
import { approvalContent, defaultPresets, type ApprovalContent, type RepositoryRecord, type RunSummary, type ServiceConnection, type WorkflowTask, type WorkspaceLocation } from '@flow/shared';
import { processScope, repositoryTargets, validTarget } from './repositories';
import { testLines, type CommandResult } from './repo-commands';

interface Options {
  home: string;
  db: Storage;
  redactor: Pick<Redactor, 'text'>;
  gitlab: () => { connection: Extract<ServiceConnection, { kind: 'gitlab' }>; authorization: () => Promise<string> } | undefined;
  /** Tests only: clone a local bare repository instead of the GitLab remote. */
  transport?: { file: string };
  commands: {
    setup(command: string, cwd: string, signal?: AbortSignal): Promise<CommandResult>;
    test(command: string, cwd: string, signal?: AbortSignal): Promise<CommandResult>;
  };
}
export class FixUnavailable extends Error {
  constructor(readonly reason: 'repository' | 'gitlab' | 'setup' | 'unchanged' | 'size' | 'tests' | 'patch') { super(reason); }
}
const maxDiff = 32_768;

/**
 * S6-17.3d2: «Разбор ошибки Sentry» outside the test profile. A run works on the one repository the
 * process may show Codex (S6-13), and only when that repository is linked to the error's Sentry project.
 */
export function companyFix({ home, db, redactor, gitlab, commands, transport }: Options) {
  function repository(run: Pick<RunSummary, 'event'>): RepositoryRecord | undefined {
    const scope = processScope(db, 'sentry-fix');
    if (scope.code !== true || !run.event.issue) return undefined;
    const item = db.repos.get(scope.repository);
    return item && item.links.sentryProject === run.event.project && validTarget(item, repositoryTargets(db)) ? item : undefined;
  }
  async function worktree(run: RunSummary, workspace: WorkspaceLocation): Promise<RunWorktree> {
    const item = repository(run);
    if (!item) throw new FixUnavailable('repository');
    const access = gitlab();
    if (!access) throw new FixUnavailable('gitlab');
    const tree = await companyWorktree({ home, workspace, item, run: run.id, authorization: access.authorization,
      ...(access.connection.ca && { ca: access.connection.ca }), ...(transport && { transport }) });
    try {
      if (item.setup && !(await commands.setup(item.setup, tree.path)).ok) throw new FixUnavailable('setup');
    } catch (error) { await tree.close(); throw error; }
    const issue = run.event.issue!;
    return {
      path: tree.path, branch: tree.branch,
      async apply(_round, proposal, authorize) {
        if (proposal) throw new FixUnavailable('patch');
        const diff = await tree.diff();
        if (!diff) throw new FixUnavailable('unchanged');
        if (diff.length > maxDiff) throw new FixUnavailable('size');
        authorize?.();
        const tests = item.test ? testLines(item.test, await commands.test(item.test, tree.path), redactor) : ['Команда тестов не задана'];
        // The tests must leave the change as the reviewer will see it.
        if (await tree.diff() !== diff) throw new FixUnavailable('tests');
        return { diff, tests };
      },
      verifyDiff: proposed => tree.verifyDiff(proposed),
      async commit(approved, authorize) {
        authorize?.();
        return tree.commit(approved, 'Исправление ' + issue.shortId + ': ' + run.event.title.slice(0, 200));
      },
      close: () => tree.close(),
    };
  }
  async function stranded(run: RunSummary) {
    const item = repository(run) ?? db.repos.list().find(entry => entry.links.sentryProject === run.event.project);
    if (item) await removeRunWorktree({ home, workspace: db.getSettings('data').workspace ?? 'workspace', item, run: run.id });
  }
  /** What a live developer or reviewer thread is given: the scope, the error and the role's model. */
  function task(task: WorkflowTask): WorkflowTask {
    const run = db.runs.get(task.runId);
    const issue = run.event.issue;
    if (run.workflowId !== 'sentry-fix' || !issue || !repository(run)) throw new FixUnavailable('repository');
    const preset = (db.getSettings('codex').presets ?? defaultPresets)[task.role];
    return { ...task, scope: processScope(db, 'sentry-fix'),
      issue: { shortId: issue.shortId, title: run.event.title, link: issue.link, ...(run.event.level && { level: run.event.level }) },
      model: preset.model, effort: preset.effort };
  }
  /**
   * S6-17.3d3: the Inbox card of a reviewed change. It names no delivery target yet, so approving it
   * cannot publish anything: pushing and the merge request arrive with S6-17.4.
   */
  function card(run: RunSummary, work: WorkResult, previousDraft?: string): ApprovalContent {
    const issue = run.event.issue;
    if (!issue || !repository(run) || !work.review || !work.proof || !work.verification) throw new FixUnavailable('repository');
    return approvalContent.parse({
      kind: 'change', project: run.event.project, issue: issue.shortId, round: work.round, report: work.report, review: work.review,
      proof: work.proof, diff: work.diff, tests: work.tests, verification: work.verification,
      draft: previousDraft ?? 'Исправили ошибку ' + issue.shortId + '. ' + work.report,
    });
  }
  return { repository, worktree, stranded, task, card };
}
export type CompanyFix = ReturnType<typeof companyFix>;
