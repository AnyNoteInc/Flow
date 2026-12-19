import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from './launch.mjs';
import { until } from './workflow.mjs';

export async function exerciseComm(body, flags, start = launch) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-comms-'));
  const external = [];
  let desktop;
  async function open() {
    if (desktop) await desktop.close();
    desktop = await start(home, flags);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(15_000);
    page.on('request', request => {
      if (/^(?:https?|wss?):/i.test(request.url()) && new URL(request.url()).hostname !== '127.0.0.1')
        external.push(request.method());
    });
    const session = await until(page, async () => {
      const chat = await window.flow.chat.state('main');
      return chat.route && { generation: chat.generation };
    });
    const accounts = () => page.evaluate(s => window.flow.comms.accounts(s), session);
    const configure = async (channel = 'mattermost', enabled = true, allowReply = enabled, purpose = 'personal') => {
      const {channel: kind, connection, revision} = (await accounts()).find(a => a.channel === channel && a.purpose === purpose);
      const item = {channel: kind, connection, revision};
      return page.evaluate(s => window.flow.comms.configure(s), { ...session, access: { ...item, enabled, allowReply } });
    };
    const refresh = (channel = 'mattermost') => page.evaluate(s => window.flow.comms.refresh(s), { ...session, channel });
    const list = (q = {}) => page.evaluate(s => window.flow.comms.list(s), { ...session, ...q });
    const detail = id => page.evaluate(s => window.flow.comms.get(s), { ...session, id });
    const decide = ({ id, version, digest }, decision, extra = {}) => page.evaluate(
      s => window.flow.inbox.decideMessage(s), { ...session, input: { id, version, digest, decision, ...extra } });
    return { page, session, accounts, configure, refresh, list, detail, decide, desktop };
  }
  try {
    await body({ open, home });
    await desktop?.close();
    desktop = undefined;
    assert.deepEqual(external, []);
    const logs = join(home, 'logs');
    for (const entry of await readdir(logs, { recursive: true })) {
      if (/\.(?:jsonl|log)$/.test(entry))
        assert.equal((await readFile(join(logs, entry), 'utf8')).includes('network.blocked'), false, 'Blocked TCP attempt');
    }
  } finally {
    try { await desktop?.close(); } finally { await rm(home, { recursive: true, force: true }); }
  }
}
