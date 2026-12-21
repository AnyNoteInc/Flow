import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// S6-17.7, S6-16: Sentry, GitLab and Jira of a made-up company on loopback, over HTTPS with the company's own
// certificate authority. Answers follow the recordings in packages/integrations/src/fixtures/company,
// which were written from the systems' documentation. Git is served by git's own http-backend.
const recorded = resolve(import.meta.dirname, '../../../../packages/integrations/src/fixtures/company');
const sample = async name => JSON.parse(await readFile(join(recorded, name + '.json'), 'utf8'));
const identity = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Company', GIT_AUTHOR_EMAIL: 'dev@company.invalid',
  GIT_COMMITTER_NAME: 'Company', GIT_COMMITTER_EMAIL: 'dev@company.invalid' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, ...identity } });

function certificates(folder, names) {
  const run = (...args) => execFileSync('openssl', args, { cwd: folder, stdio: 'ignore' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Company Test CA');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=' + names[0]);
  run('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-extfile', 'san.ext');
}

export async function companyServer({ files, project, sentryProject, organization, tokens }) {
  const folder = await mkdtemp(join(await realpath(tmpdir()), 'flow-server-'));
  await writeFile(join(folder, 'san.ext'), 'subjectAltName=DNS:sentry.localhost,DNS:gitlab.localhost,DNS:jira.localhost\n');
  certificates(folder, ['gitlab.localhost']);
  const origin = join(folder, 'git', project + '.git');
  await mkdir(dirname(origin), { recursive: true });
  git(folder, 'init', '-q', '--bare', '--initial-branch=main', origin);
  const author = join(folder, 'author');
  git(folder, 'init', '-q', '--initial-branch=main', author);
  git(author, 'remote', 'add', 'origin', origin);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(author, path)), { recursive: true });
    await writeFile(join(author, path), text);
  }
  git(author, 'add', '--all');
  git(author, 'commit', '-q', '-m', 'Base');
  git(author, 'push', '-q', 'origin', 'HEAD:main');

  const [sentryRoot, sentryOrganization, sentryIssue, gitlabProject, gitlabBranch, gitlabCommit, gitlabRequest, jiraInfo, jiraUser, jiraRights, jiraComment] = await Promise.all([
    'sentry-api-root', 'sentry-organization', 'sentry-issues', 'gitlab-project', 'gitlab-branch', 'gitlab-commit', 'gitlab-merge-request',
    'jira-server-info', 'jira-myself', 'jira-mypermissions', 'jira-comment'].map(sample));
  const seen = [], issues = [], mergeRequests = [], comments = [];
  let port = 0, writing = Promise.resolve();
  const place = name => `https://${name}.localhost:${port}/`;
  const branchOf = name => { try { return git(origin, 'rev-parse', '--verify', '-q', 'refs/heads/' + name).trim(); } catch { return undefined; } };

  /** GitLab's Commits API: whole files on a new branch from start_sha. */
  async function commit(body) {
    assert.equal(branchOf(body.branch), undefined);
    const copy = await mkdtemp(join(folder, 'commit-'));
    git(folder, 'clone', '-q', origin, copy);
    git(copy, 'checkout', '-q', '-b', body.branch, body.start_sha);
    for (const action of body.actions) {
      const path = join(copy, action.file_path);
      if (action.action === 'delete') { await rm(path); continue; }
      if (action.action === 'chmod') { await chmod(path, action.execute_filemode ? 0o755 : 0o644); continue; }
      assert.equal(action.encoding, 'base64');
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, Buffer.from(action.content, 'base64'));
    }
    git(copy, 'add', '--all');
    git(copy, 'commit', '-q', '-m', body.commit_message);
    git(copy, 'push', '-q', 'origin', body.branch);
    const id = git(copy, 'rev-parse', 'HEAD').trim();
    return { ...gitlabCommit, id, short_id: id.slice(0, 8), title: body.commit_message.split('\n')[0], message: body.commit_message, parent_ids: [body.start_sha] };
  }
  function sentry(method, path, query) {
    const base = '/api/0/organizations/' + organization + '/';
    if (method !== 'GET') return [405, { detail: 'Method not allowed' }];
    if (path === '/api/0/') return [200, sentryRoot];
    if (path === base) return [200, { ...sentryOrganization, slug: organization }];
    if (path === base + 'projects/') return [200, [{ id: '12', slug: sentryProject, name: sentryProject, platform: 'node' }]];
    if (path === base + 'issues/') return [200, query.getAll('project').includes('12') ? issues.filter(issue =>
      !query.get('start') || Date.parse(issue.firstSeen) >= Date.parse(query.get('start'))) : []];
    return [404, { detail: 'The requested resource does not exist' }];
  }
  async function gitlab(method, path, query, body) {
    const { id } = gitlabProject, base = '/api/v4/projects/' + id;
    if (path === '/api/v4/version') return [200, { version: '17.5.0', revision: 'abcdef' }];
    if (path === '/api/v4/merge_requests') return [200, []];
    if (path === '/api/v4/projects/' + encodeURIComponent(project)) return [200, { ...gitlabProject, path_with_namespace: project, web_url: place('gitlab') + project }];
    if (path.startsWith(base + '/repository/branches/')) {
      const name = decodeURIComponent(path.slice((base + '/repository/branches/').length)), head = branchOf(name);
      return head ? [200, { ...gitlabBranch, name, commit: { ...gitlabBranch.commit, id: head, message: git(origin, 'log', '-1', '--format=%B', head) } }] :
        [404, { message: '404 Branch Not Found' }];
    }
    if (path === base + '/repository/commits' && method === 'POST') return [201, await commit(body)];
    if (path === base + '/merge_requests' && method === 'GET') return [200, mergeRequests.filter(item =>
      item.source_branch === query.get('source_branch') && item.target_branch === query.get('target_branch') && item.state === query.get('state'))];
    if (path === base + '/merge_requests' && method === 'POST') {
      const iid = 18 + mergeRequests.length;
      const opened = { ...gitlabRequest, id: 5241 + iid, iid, title: body.title, description: body.description, state: 'opened', source_branch: body.source_branch,
        target_branch: body.target_branch, sha: branchOf(body.source_branch), web_url: place('gitlab') + project + '/-/merge_requests/' + iid };
      mergeRequests.push(opened);
      return [201, opened];
    }
    if (path === base + '/pipelines') return [200, []];
    return [404, { message: '404 Not Found' }];
  }
  /** Comments are kept with the hidden property by which the application finds its own. */
  function jira(method, path, body) {
    const base = '/rest/api/2/', [, key] = /^\/rest\/api\/2\/issue\/([A-Z]+-\d+)\/comment$/.exec(path) ?? [];
    if (path === base + 'serverInfo') return [200, jiraInfo];
    if (path === base + 'myself') return [200, jiraUser];
    if (path === base + 'mypermissions') return [200, jiraRights];
    if (path === base + 'search') return [200, { startAt: 0, maxResults: 50, total: 0, issues: [] }];
    if (key && method === 'GET') return [200, { comments: comments.filter(item => item.issue === key) }];
    if (key && method === 'POST') {
      const made = { ...jiraComment, id: String(20002 + comments.length), body: body.body, properties: body.properties, issue: key };
      comments.push(made);
      return [201, made];
    }
    return [404, { errorMessages: ['Not found'], errors: {} }];
  }
  /** Reading only: the token of a run never pushes with git. */
  function clone(request, response, url) {
    if (!(url.pathname.endsWith('/info/refs') && url.searchParams.get('service') === 'git-upload-pack') && !url.pathname.endsWith('/git-upload-pack')) {
      response.writeHead(403).end();
      return;
    }
    const backend = spawn('git', ['http-backend'], { env: { PATH: process.env.PATH, HOME: folder, ...identity, GIT_PROJECT_ROOT: join(folder, 'git'), GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers['content-type'] ?? '',
      HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '', HTTP_GIT_PROTOCOL: request.headers['git-protocol'] ?? '' }, stdio: ['pipe', 'pipe', 'ignore'] });
    request.pipe(backend.stdin);
    backend.stdin.on('error', () => {});
    let head = Buffer.alloc(0), started = false;
    backend.stdout.on('data', chunk => {
      if (started) return void response.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      started = true;
      const fields = head.subarray(0, end).toString('latin1').split('\r\n').map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]);
      const status = fields.find(([name]) => name.toLowerCase() === 'status');
      response.writeHead(status ? Number(status[1].slice(0, 3)) : 200, Object.fromEntries(fields.filter(field => field !== status)));
      response.write(head.subarray(end + 4));
    });
    backend.stdout.on('end', () => response.end());
  }
  async function answer(request, response) {
    const url = new URL(request.url, 'https://' + request.headers.host), system = url.hostname.split('.')[0];
    const authorization = request.headers.authorization, api = url.pathname.startsWith('/api/') || system === 'jira';
    seen.push({ system, method: request.method, path: url.pathname, authorization });
    const reply = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    const expected = system !== 'gitlab' ? 'Bearer ' + tokens[system] : api ? 'Bearer ' + tokens.gitlab :
      'Basic ' + Buffer.from('oauth2:' + tokens.gitlab).toString('base64');
    if (authorization !== expected) return reply(401, { message: '401 Unauthorized' });
    if (!api) return system === 'gitlab' ? clone(request, response, url) : reply(404, {});
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    if (system === 'jira') return reply(...jira(request.method, url.pathname, body));
    if (system === 'sentry') return reply(...sentry(request.method, url.pathname, url.searchParams));
    const next = writing.then(() => gitlab(request.method, url.pathname, url.searchParams, body));
    writing = next.catch(() => {});
    reply(...await next);
  }
  const options = { key: await readFile(join(folder, 'server.key')), cert: await readFile(join(folder, 'server.pem')) };
  // Names under .localhost resolve to either loopback address, so the port answers on both.
  const servers = [createServer(options), createServer(options)];
  for (const server of servers) server.on('request', (request, response) =>
    void answer(request, response).catch(error => { console.error('Company server:', error); if (!response.headersSent) response.writeHead(500); response.end(); }));
  const listen = (server, number, host) => new Promise((accept, reject) => { server.once('error', reject); server.listen(number, host, accept); });
  await listen(servers[0], 0, '127.0.0.1');
  port = servers[0].address().port;
  await listen(servers[1], port, '::1');
  return {
    ca: await readFile(join(folder, 'ca.pem'), 'utf8'), origins: { sentry: place('sentry'), gitlab: place('gitlab'), jira: place('jira') }, seen, mergeRequests, comments, branchOf,
    writes: () => seen.filter(item => item.method !== 'GET' && !item.path.endsWith('/git-upload-pack')),
    show: (branch, path) => git(origin, 'show', branch + ':' + path),
    log: branch => git(origin, 'log', '--format=%s', branch).trim().split('\n'),
    files: (base, branch) => git(origin, 'diff', '--name-only', base, branch).trim().split('\n'),
    fail(title) {
      const now = new Date().toISOString();
      const issue = { ...sentryIssue[0], id: String(7001 + issues.length), shortId: 'CHECKOUT-' + (7 + issues.length), title, firstSeen: now, lastSeen: now,
        permalink: 'https://elsewhere.invalid/issues/1/', project: { id: '12', slug: sentryProject, name: sentryProject } };
      issues.unshift(issue);
      return issue;
    },
    async close() {
      for (const server of servers) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
      await rm(folder, { recursive: true, force: true });
    },
  };
}
