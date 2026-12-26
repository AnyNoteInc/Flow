// S8-08: the pinned Codex passes a question of the Computer Use runtime on to Flow, and its answer back, under the exact
// settings of a chat. A stand-in asks; no program, sign-in or application of OpenAI is involved.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chatFiles, computerSettings, createConfigService, prepareCodex } from '@flow/config';
import { openThread, RpcClient, stdioTransport } from '@flow/codex-client';

if (process.platform !== 'darwin') {
  console.log('Computer Use works on macOS only: nothing to check here');
  process.exit(0);
}
const binary = resolve('vendor/codex/bin/codex');
const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-probe-computer-'));
let config;
try {
  config = createConfigService(home, () => {});
  const paths = prepareCodex(home, { sources: config, memory: { memoryEnabled: true } });
  const file = join(paths.home, 'config.toml');
  await writeFile(file, (await readFile(file, 'utf8')).replace('cli_auth_credentials_store = "keyring"', 'cli_auth_credentials_store = "ephemeral"'));
  const bundle = '/Applications/ChatGPT.app';
  // The settings of the application, with the stand-in in place of its program.
  const settings = computerSettings(bundle, paths.home, binary).map(value =>
    value.replace(/command="[^"]*",args=\["[^"]*"\]/, 'command=' + JSON.stringify(process.execPath) + ',args=[' + JSON.stringify(resolve('scripts/support-computer.mjs')) + ']'));
  assert.ok(settings.some(value => value.includes('support-computer.mjs')));
  const asked = [];
  let allow = true;
  const base = stdioTransport({ ...paths, binary, settings });
  // The client of Flow calls no tool of the runtime itself: the agent does. Here the call goes past the client.
  const replies = new Map();
  const call = params => new Promise((done, fail) => {
    const id = 'probe-' + replies.size, timer = setTimeout(() => fail(new Error('No answer')), 30_000);
    replies.set(id, message => { clearTimeout(timer); if (message.error) fail(new Error(message.error.message)); else done(message.result); });
    base.send({ id, method: 'mcpServer/tool/call', params });
  });
  const rpc = new RpcClient({ ...base, start: (receive, closed) => base.start(message => {
    const reply = !message.method && replies.get(message.id);
    if (reply) reply(message); else receive(message);
  }, closed) }, () => {}, () => {}, async prompt => { asked.push(prompt.ask); return allow; });
  try {
    await rpc.initialize();
    const { threadId } = await openThread(rpc, paths.cwd, 'chat', { enabled: false, disableOnExternalContext: true, minimumRemaining: 30 },
      { developerInstructions: 'Проверка', desktop: chatFiles(bundle, paths.cwd) });
    for (allow of [true, false]) {
      const { content } = await call({ threadId, server: 'cua_repl', tool: 'js', arguments: { code: '' } });
      assert.equal(content[0].text, allow ? 'accept' : 'decline');
    }
    assert.deepEqual(asked, Array(2).fill({ app: 'com.apple.calculator', name: 'Calculator', call: 'get_app_state' }));
    console.log('Codex asks Flow before Computer Use enters a program: OK');
  } finally { await rpc.close(); }
} finally {
  await config?.close();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
