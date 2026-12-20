import { z } from 'zod';
import { gitRevision, gitlabProjectPath, mergeRequest, type MergeRequest } from '@flow/shared';
import { ApiFailure, call, type ApiTransport } from './company-api.js';

// GitLab self-hosted (S6-08, question 5). Writes reach GitLab only from the delivery that the
// inbox approved; this client makes each of them safe to repeat. A commit carries a
// `Flow-Delivery:` trailer and a comment a hidden marker, so a retry after a lost answer finds
// the first attempt instead of making a second one. GitLab itself keeps one open merge request
// per source and target branch. The commit goes through the Commits API: no git process and no
// token outside the process that holds this client.

/** Developer: may push to unprotected branches and open merge requests. */
const developer = 30;
const access = z.looseObject({ access_level: z.int() }).nullish();
const projectBody = z.looseObject({
  id: z.int().positive(), path_with_namespace: z.string(), default_branch: z.string().nullish(), archived: z.boolean().optional(),
  permissions: z.looseObject({ project_access: access, group_access: access }).optional(),
});
const branchBody = z.looseObject({
  name: z.string(), protected: z.boolean().optional(),
  commit: z.looseObject({ id: gitRevision, message: z.string() }),
});
const commitBody = z.looseObject({ id: gitRevision, message: z.string() });
const mrBody = z.looseObject({
  id: z.int().positive(), iid: z.int().positive(), title: z.string(), state: z.string(),
  source_branch: z.string(), target_branch: z.string(), sha: gitRevision.nullish(), web_url: z.string(),
});
const noteBody = z.looseObject({ id: z.int().positive(), body: z.string() });
const pipelineBody = z.looseObject({ id: z.int().positive(), sha: z.string(), status: z.string() });

/** Branch names Flow writes: below flow/, nothing git or GitLab would read specially. */
export const deliveryBranch = z.string().max(200).regex(/^flow\/[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/).refine(name => !name.endsWith('.lock') && !name.includes('..'));
/** One delivery: the run and the approved digest. */
export const deliveryKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/);
export const fileAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['create', 'update']), file_path: z.string().min(1).max(1024), content: z.string().max(8 * 1024 * 1024), encoding: z.literal('base64') }),
  z.strictObject({ action: z.literal('delete'), file_path: z.string().min(1).max(1024) }),
  z.strictObject({ action: z.literal('move'), file_path: z.string().min(1).max(1024), previous_path: z.string().min(1).max(1024),
    content: z.string().max(8 * 1024 * 1024).optional(), encoding: z.literal('base64').optional() }),
]).refine(item => [item.file_path, 'previous_path' in item ? item.previous_path ?? '' : ''].every(path =>
  !path.startsWith('/') && !path.split('/').some(part => part === '..' || part === '.git')), 'Unsafe file path');
export type FileAction = z.infer<typeof fileAction>;

const parse = <T extends z.ZodType>(schema: T, value: unknown): z.infer<T> => {
  const result = schema.safeParse(value);
  if (!result.success) throw new ApiFailure('incompatible');
  return result.data;
};
const trailer = (key: string) => 'Flow-Delivery: ' + key;
const marker = (key: string) => '<!-- flow:' + key + ' -->';
const hasTrailer = (message: string, key: string) => message.split('\n').some(line => line.trim() === trailer(key));
const pipelineStatus = (status: string) =>
  status === 'success' ? 'success' : status === 'failed' ? 'failed' :
    ['created', 'waiting_for_resource', 'preparing', 'pending', 'running'].includes(status) ? 'running' : undefined;

export interface GitlabProject { id: number; path: string; defaultBranch: string }

export function gitlabApi(transport: ApiTransport) {
  const projects = (id: number) => `api/v4/projects/${id}`;
  /** A project and whether this token may write to it. Archived or read-only projects refuse here. */
  async function project(path: string): Promise<GitlabProject> {
    const name = gitlabProjectPath.parse(path);
    const body = parse(projectBody, (await call(transport, { path: 'api/v4/projects/' + encodeURIComponent(name), query: [] })).body);
    const level = Math.max(body.permissions?.project_access?.access_level ?? 0, body.permissions?.group_access?.access_level ?? 0);
    if (body.archived || level < developer) throw new ApiFailure('permissions');
    if (body.path_with_namespace.toLowerCase() !== name.toLowerCase()) throw new ApiFailure('incompatible');
    return { id: body.id, path: body.path_with_namespace, defaultBranch: body.default_branch ?? 'main' };
  }
  async function branch(target: GitlabProject, name: string) {
    try {
      const response = await call(transport, { path: `${projects(target.id)}/repository/branches/${encodeURIComponent(name)}`, query: [] });
      return parse(branchBody, response.body);
    } catch (error) {
      if (error instanceof ApiFailure && error.kind === 'address') return undefined;
      throw error;
    }
  }
  /**
   * The approved files as one commit on a new branch from `base`. Repeating it returns the
   * commit made the first time. A branch that exists without this delivery's trailer is
   * someone else's, and nothing is written to it.
   */
  async function commit(input: { project: GitlabProject; branch: string; base: string; message: string; key: string; actions: FileAction[] }) {
    const name = deliveryBranch.parse(input.branch);
    const key = deliveryKey.parse(input.key);
    const actions = z.array(fileAction).min(1).max(500).parse(input.actions);
    const existing = await branch(input.project, name);
    if (existing) {
      if (hasTrailer(existing.commit.message, key)) return { sha: existing.commit.id, created: false };
      throw new ApiFailure('conflict');
    }
    const message = input.message.trim().slice(0, 2000) + '\n\n' + trailer(key);
    try {
      const response = await call(transport, { method: 'POST', path: `${projects(input.project.id)}/repository/commits`, query: [],
        body: { branch: name, start_branch: input.base, commit_message: message, actions } });
      const made = parse(commitBody, response.body);
      if (!hasTrailer(made.message, key)) throw new ApiFailure('incompatible');
      return { sha: made.id, created: true };
    } catch (error) {
      // GitLab answers 400 when the branch appeared meanwhile: perhaps our own earlier attempt.
      if (!(error instanceof ApiFailure) || !['incompatible', 'conflict'].includes(error.kind)) throw error;
      const raced = await branch(input.project, name);
      if (raced && hasTrailer(raced.commit.message, key)) return { sha: raced.commit.id, created: false };
      throw error;
    }
  }
  async function findMergeRequest(target: GitlabProject, source: string, base: string) {
    const response = await call(transport, { path: `${projects(target.id)}/merge_requests`, query: [
      ['source_branch', source], ['target_branch', base], ['state', 'opened'], ['per_page', '2']] });
    const found = parse(z.array(mrBody), response.body);
    if (found.length > 1) throw new ApiFailure('incompatible');
    return found[0];
  }
  function result(target: GitlabProject, body: z.infer<typeof mrBody>, source: string, base: string, sha?: string): MergeRequest {
    if (body.source_branch !== source || body.target_branch !== base || (sha && body.sha && body.sha !== sha)) throw new ApiFailure('incompatible');
    const url = new URL(body.web_url);
    if (!url.pathname.endsWith('/' + target.path + '/-/merge_requests/' + body.iid)) throw new ApiFailure('incompatible');
    return mergeRequest.parse({ iid: body.iid, title: body.title, url: body.web_url });
  }
  /** Opens the merge request, or returns the open one for this branch. */
  async function openMergeRequest(input: { project: GitlabProject; branch: string; base: string; title: string; description: string; sha?: string }) {
    const name = deliveryBranch.parse(input.branch);
    const title = mergeRequest.shape.title.parse(input.title.trim());
    const open = await findMergeRequest(input.project, name, input.base);
    if (open) return { mr: result(input.project, open, name, input.base, input.sha), created: false };
    try {
      const response = await call(transport, { method: 'POST', path: `${projects(input.project.id)}/merge_requests`, query: [],
        body: { source_branch: name, target_branch: input.base, title, description: input.description.slice(0, 20_000), remove_source_branch: true } });
      return { mr: result(input.project, parse(mrBody, response.body), name, input.base, input.sha), created: true };
    } catch (error) {
      if (!(error instanceof ApiFailure) || error.kind !== 'conflict') throw error;
      const raced = await findMergeRequest(input.project, name, input.base);
      if (!raced) throw error;
      return { mr: result(input.project, raced, name, input.base, input.sha), created: false };
    }
  }
  /** A comment on a merge request, posted once per key. */
  async function comment(input: { project: GitlabProject; iid: number; body: string; key: string }) {
    const key = deliveryKey.parse(input.key);
    const path = `${projects(input.project.id)}/merge_requests/${z.int().positive().parse(input.iid)}/notes`;
    const notes = parse(z.array(noteBody), (await call(transport, { path, query: [['sort', 'desc'], ['order_by', 'created_at'], ['per_page', '100']] })).body);
    const previous = notes.find(note => note.body.includes(marker(key)));
    if (previous) return { id: previous.id, created: false };
    const text = input.body.trim().slice(0, 10_000);
    if (!text) throw new Error('Empty comment');
    const response = await call(transport, { method: 'POST', path, query: [], body: { body: text + '\n\n' + marker(key) } });
    return { id: parse(noteBody, response.body).id, created: true };
  }
  /** The status of the merge request's latest pipeline, as watches see it. */
  async function pipeline(target: GitlabProject, iid: number) {
    const response = await call(transport, { path: `${projects(target.id)}/merge_requests/${iid}/pipelines`, query: [['per_page', '1']] });
    const latest = parse(z.array(pipelineBody), response.body)[0];
    return latest && { id: latest.id, sha: latest.sha, status: pipelineStatus(latest.status) };
  }
  return { project, branch, commit, openMergeRequest, comment, pipeline };
}
export { pipelineStatus as gitlabPipelineStatus };
