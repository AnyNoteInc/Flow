import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from './launch.mjs';
import { until } from './workflow.mjs';
import { stageFourProfiles, verifyRun } from './stage-four.mjs';

export function testComm(name, options, body, flags) {
  if (typeof options === 'function') {
    flags = body;
    body = options;
    options = {};
  }
  stageFourProfiles(name, options, start => exerciseComm(body, flags, start));
}

export async function exerciseComm(body, flags, start = launch) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-comms-'));
  const external = [];
  let desktop;
  async function close() {
    if (!desktop) return;
    await desktop.close();
    desktop = undefined;
  }
  async function open() {
    await close();
    const launched = await start(home, flags);
    desktop = launched;
    launched.once('close', () => { if (desktop === launched) desktop = undefined; });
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
    await close();
    assert.deepEqual(external, []);
    await verifyRun(home);
  } finally {
    try { await close(); } finally { await rm(home, { recursive: true, force: true }); }
  }
}

export async function loadConversations(app) {
  for (const channel of ['mattermost','mail','telegram']) {
    await app.configure(channel);
    await app.refresh(channel);
  }
  const all=await until(app.page,async s=>{
    const {rows}=await window.flow.comms.list(s);
    return rows.length===9 && rows.every(r=>r.status!=='analyzing') && rows;
  },app.session);
  assert.equal(all.filter(row=>row.status==='draft').length,3);
  return channel=>all.find(r=>r.status==='draft' && r.channel===channel);
}
