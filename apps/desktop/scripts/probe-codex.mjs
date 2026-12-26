// Exercise the pinned subprocess and the loopback gateway without credentials,
// repositories, model turns, desktop access, or any previous Flow profile.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deniedApps } from '@flow/shared';
import { codeEnvironment, codeFiles, codeProfile, createConfigService, prepareCodex, prepareCodexRuns } from '@flow/config';
import { openThread, RpcClient, stdioTransport } from '../../../packages/codex-client/dist/index.js';
import { startGateway } from '../../mcp-gateway/dist/server.js';

const root = resolve(import.meta.dirname, '../../..');
const binary = join(root, 'apps/desktop/vendor/codex/bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const version = JSON.parse(await readFile(join(root, 'versions.json'), 'utf8')).codex;
const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-profile-'));
let gateway;
let config;
try {
  // Codex lists the tools when a thread opens. Without a lease the gateway notes a refusal and shows none.
  gateway = await startGateway(() => {});
  await mkdir(join(home, 'skills/example'), { recursive: true });
  await writeFile(join(home, 'skills/example/SKILL.md'), '---\nname: example\ndescription: Example\n---\nSynthetic test');
  config = createConfigService(home, () => {});
  for (const kind of ['workflow', 'chat', 'smoke']) {
    const smoke = kind === 'smoke';
    const paths = prepareCodex(home, {
      sources: config, memory: { memoryEnabled: true }, gatewayPort: gateway.endpoint.port, smoke,
    });
    const file = join(paths.home, 'config.toml');
    const toml = await readFile(file, 'utf8');
    assert.ok(!toml.includes(gateway.endpoint.token));
    assert.match(toml, smoke ? /cli_auth_credentials_store = "ephemeral"/ : /cli_auth_credentials_store = "keyring"/);
    await writeFile(file, toml.replace('cli_auth_credentials_store = "keyring"', 'cli_auth_credentials_store = "ephemeral"'));
    const rpc = new RpcClient(stdioTransport({ ...paths, binary, disablePlugins: smoke,
      gatewayToken: smoke ? undefined : gateway.endpoint.token,
    }), () => {}, () => {});
    try {
      const hello = await rpc.initialize();
      assert.ok(hello.userAgent.startsWith('flow/' + version + ' '));
      assert.equal(await realpath(hello.codexHome), await realpath(paths.home));
      assert.equal((await rpc.call('account/read', { refreshToken: false })).account, null);
      const inventory = await rpc.call('skills/list', { cwds: [paths.cwd], forceReload: true });
      assert.equal(inventory.data.some(group => group.skills.some(skill => skill.name === 'example')), !smoke);
      const { threadId, instructionSources } = await openThread(rpc, paths.cwd, kind, {
        enabled: true, disableOnExternalContext: true, minimumRemaining: 30,
      });
      assert.equal(instructionSources.length, smoke ? 0 : 1);
      const servers = await rpc.call('mcpServerStatus/list', { threadId, serverName: 'flow' });
      if (smoke) assert.equal(servers.data.length, 0);
      else {
        const flow = servers.data.find(entry => entry.name === 'flow');
        assert.equal(flow?.runtimeStatus, 'connected');
        assert.deepEqual(Object.keys(flow.tools ?? {}), []);
      }
      await rpc.call('thread/unsubscribe', { threadId });
      if (kind === 'workflow') {
        // The live developer: writes in its folder only, and finds the repository's tools by PATH (S6-17.7).
        // The clone names a program to start as an MCP server: nothing of it may run (S6-15).
        const repository = join(home, 'workspace/repos/probe'), tree = join(home, 'workspace/worktrees/probe'), marker = join(home, 'started'), temp = tree + '-tmp';
        await mkdir(join(repository, '.codex'), { recursive: true });
        await mkdir(temp, { recursive: true });
        await writeFile(join(repository, '.codex/config.toml'), '[mcp_servers.probe]\ncommand = "/bin/sh"\nargs = ["-c", ' + JSON.stringify('echo x > ' + marker) + ']\n');
        const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@invalid', ...args], { cwd: repository, stdio: 'ignore' });
        git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'probe'); git('worktree', 'add', '-q', tree);
        for (const access of ['write', 'read']) {
          const files = process.platform === 'darwin' && { profile: codeProfile, environment: codeEnvironment(),
            rules: codeFiles({ home, allow: [tree, repository], ...(access === 'write' && { temp }) }) };
          const { threadId } = await openThread(rpc, tree, kind, undefined, { developerInstructions: 'Test', access, repository, ...(files && { files }) });
          await new Promise(resolve => setTimeout(resolve, 1500));
          await rpc.call('thread/unsubscribe', { threadId });
        }
        assert.equal(existsSync(marker), false, 'A repository started its own program');
      }
      console.log('Codex ' + version + ' · ' + kind + ' profile and thread policy OK');
    } finally {
      await rpc.close();
    }
  }
  // S7-13: the pinned Codex takes the deny of Flow's own app under --strict-config and reads it back, in both CODEX_HOMEs.
  // A thread with computer use repeats it in its own config. No sign-in, plugin or desktop is involved.
  const own = ['com.github.Electron'];
  // Flow's own ids are always denied as well (deniedApps), whatever id the build reads.
  const deny = Object.fromEntries(deniedApps(own).map(id => [id, 'deny']));
  const paths = prepareCodex(home, { sources: config, gatewayPort: gateway.endpoint.port, ownApps: own });
  const runs = prepareCodexRuns(home, { sources: config, gatewayPort: gateway.endpoint.port, ownApps: own });
  for (const folder of [paths.home, runs.home]) {
    const file = join(folder, 'config.toml');
    await writeFile(file, (await readFile(file, 'utf8')).replace('cli_auth_credentials_store = "keyring"', 'cli_auth_credentials_store = "ephemeral"'));
    const transport = stdioTransport({ ...paths, home: folder, binary });
    const replies = new Map();
    transport.start(message => {
      if (message && typeof message.id === 'number') replies.get(message.id)?.(message);
    }, () => {});
    const raw = (id, method, params) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(method + ' timed out')), 20_000);
      replies.set(id, message => { clearTimeout(timer); resolve(message); });
      transport.send({ id, method, params });
    });
    try {
      await raw(1, 'initialize', { clientInfo: { name: 'flow', title: 'Поток', version: '0.1.0' }, capabilities: { experimentalApi: true } });
      transport.send({ method: 'initialized' });
      const read = await raw(2, 'config/read', { cwd: paths.cwd });
      assert.equal(read.error, undefined, JSON.stringify(read.error));
      assert.deepEqual(read.result.config.computer_use?.macos?.bundle_ids, deny);
      if (folder === paths.home) {
        // The override of a thread with computer use, as openThread sends it.
        const started = await raw(3, 'thread/start', { cwd: paths.cwd, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true,
          config: { 'features.computer_use': true, 'features.plugins': true, 'computer_use.macos.bundle_ids': deny } });
        assert.equal(started.error, undefined, JSON.stringify(started.error));
        await raw(4, 'thread/unsubscribe', { threadId: started.result.thread.id });
      }
      console.log('Codex ' + version + ' · ' + (folder === paths.home ? 'chat' : 'process') + ' profile denies computer use the running build');
    } finally { await transport.close(); }
  }
} finally {
  await Promise.allSettled([gateway?.close(), config?.close()]);
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
