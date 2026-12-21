// Exercise the pinned subprocess and the loopback gateway without credentials,
// repositories, model turns, desktop access, or any previous Flow profile.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createConfigService, prepareCodex } from '@flow/config';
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
        const developer = await openThread(rpc, paths.cwd, kind, undefined, { developerInstructions: 'Test', access: 'write' });
        await rpc.call('thread/unsubscribe', { threadId: developer.threadId });
      }
      console.log('Codex ' + version + ' · ' + kind + ' profile and thread policy OK');
    } finally {
      await rpc.close();
    }
  }
} finally {
  await Promise.allSettled([gateway?.close(), config?.close()]);
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
