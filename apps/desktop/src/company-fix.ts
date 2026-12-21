import { join } from 'node:path';
import type { Storage } from '@flow/db';
import { CompanyRepoError, companyWorktree, removeRunWorktree, type RunWorktree, type WorkResult } from '@flow/engine';
import type { Redactor } from '@flow/logging';
import { approvalContent, defaultPresets, inertText, testVerdict, type ApprovalContent, type RepositoryRecord, type DeliveryTarget, type RunSummary, type WorkflowTask, type WorkspaceLocation } from '@flow/shared';
import type { CompanySources } from './company-sources';
import { companyProject, processScope, repositoryTargets, validTarget } from './repositories';
import { testLines, type CommandResult } from './repo-commands';

interface Options {
  home: string;
  db: Storage;
  redactor: Pick<Redactor, 'text'>;
  gitlab: CompanySources['gitlab'];
  /** Tests only: clone a local bare repository instead of the GitLab remote. */
  transport?: { file: string };
  commands: {
    setup(command: string, cwd: string, signal?: AbortSignal): Promise<CommandResult>;
    test(command: string, cwd: string, place: { repository: string; temp: string }, signal?: AbortSignal): Promise<CommandResult>;
  };
}
export class FixUnavailable extends Error {
  constructor(readonly reason: 'repository' | 'gitlab' | 'setup' | 'unchanged' | 'size' | 'tests' | 'patch' | 'files') { super(reason); }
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
  /** Where an approved change of this run goes: a branch of its own and the default branch of the saved repository. */
  function target(run: Pick<RunSummary, 'id' | 'event'>): DeliveryTarget | undefined {
    const item = repository(run), access = gitlab();
    const project = item && access && companyProject(access.connection, item.remote);
    return project ? { repository: project, branch: 'flow/fix-' + run.id, base: item.defaultBranch } : undefined;
  }
  /** The worktrees of the runs at work, for an approved launch. */
  const open = new Map<string, (diff: string) => Promise<string>>();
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
    open.set(run.id, tree.approved);
    const issue = run.event.issue!;
    return {
      path: tree.path, branch: tree.branch,
      async apply(_round, proposal, authorize) {
        if (proposal) throw new FixUnavailable('patch');
        const diff = await tree.diff();
        if (!diff) throw new FixUnavailable('unchanged');
        if (diff.length > maxDiff) throw new FixUnavailable('size');
        await tree.actions(diff).catch(error => {
          throw error instanceof CompanyRepoError && error.reason === 'files' ? new FixUnavailable('files') : error;
        });
        authorize?.();
        const tests = item.test ? testLines(item.test, await commands.test(item.test, tree.path,
          { repository: join(home, workspace, 'repos', item.id), temp: tree.temp }), redactor) : [testVerdict.missing];
        // The tests must leave the change as the reviewer will see it.
        if (await tree.diff() !== diff) throw new FixUnavailable('tests');
        return { diff, tests };
      },
      verifyDiff: proposed => tree.verifyDiff(proposed),
      /** S6-17.4: the approved files as one commit in GitLab, then a check that GitLab holds exactly them. */
      async commit(approved, authorize, key) {
        const place = target(run), current = gitlab();
        if (!place || !current || !key) throw new FixUnavailable('gitlab');
        const actions = await tree.actions(approved);
        authorize?.();
        const sha = await current.commit({ project: place.repository, branch: tree.branch, start: tree.base, key, actions,
          message: ('Исправление ' + issue.shortId + ': ' + inertText(run.event.title, 180)).trim() });
        await tree.confirm(approved, sha);
        return sha;
      },
      close() { open.delete(run.id); return tree.close(); },
    };
  }
  /**
   * S6-15: a new checkout of the approved files for the launch, prepared by the approved setup command.
   * The launch has the person's rights, so nothing the agent left outside the diff may be in it.
   */
  async function checkout(run: Pick<RunSummary, 'id'>, diff: string, setup: string | undefined, signal: AbortSignal) {
    const approved = open.get(run.id);
    if (!approved) throw new FixUnavailable('repository');
    const path = await approved(diff);
    signal.throwIfAborted();
    if (setup && !(await commands.setup(setup, path, signal)).ok) throw new FixUnavailable('setup');
    return path;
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
  /** S6-17.3d3, S6-17.4: the Inbox card of a reviewed change and where an approval sends it. */
  function card(run: RunSummary, work: WorkResult, previousDraft?: string): ApprovalContent {
    const issue = run.event.issue;
    if (!issue || !repository(run) || !work.review || !work.proof || !work.verification) throw new FixUnavailable('repository');
    const place = target(run);
    if (!place) throw new FixUnavailable('gitlab');
    return approvalContent.parse({
      kind: 'change', project: run.event.project, issue: issue.shortId, round: work.round, report: work.report, review: work.review,
      proof: work.proof, diff: work.diff, tests: work.tests, verification: work.verification,
      draft: previousDraft ?? 'Исправили ошибку ' + issue.shortId + '. ' + work.report,
      target: place,
    });
  }
  return { repository, target, worktree, checkout, stranded, task, card };
}
export type CompanyFix = ReturnType<typeof companyFix>;
