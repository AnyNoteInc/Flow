import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { protocol, replayTransport, type Transport } from '@flow/codex-client';
import { computerMailTask, hostRequest, type HostMessage } from '@flow/shared';
import { createHost } from '../src/host.js';
import { mailPreviews, mailSummary } from '../src/computer-mail.js';

const since = '2026-12-20T06:00:00.000Z', until = '2026-12-21T06:00:00.000Z';
const task = { runId: randomUUID(), threadId: randomUUID(), model: 'gpt-test', since, until };
const letter = { date: '2026-12-20 09:00', sender: 'Вера', subject: 'PAY-241', summary: 'До пятницы проверить расчёт.' };
const source = { id: '1', subject: letter.subject, preview: 'Надо проверить расчёт до пятницы.' };
const report = { items: [{ id: '1', summary: letter.summary }] };
// S8-08: the runtime Flow starts from the signed application, not a plugin of Codex.
const computer = '/Applications/ChatGPT.app';
const server = { name: 'cua_repl', runtimeStatus: 'connected', tools: { js: {}, js_reset: {}, turn_ended: {} } };
const disabled = { name: 'flow', runtimeStatus: 'failed', tools: {}, toolsError: 'Token missing' };
const selection = { server: 'cua_repl', tool: 'js', arguments: { code: 'await cua.getApp("com.apple.mail")' } };
const local = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace('T', ' ');
const row = (fields: Record<string, string> = {}) => [
  '    AXRow',
  ...Object.entries({ unread: 'false', date: local(Date.parse(since)), sender: letter.sender, subject: letter.subject, preview: source.preview, ...fields })
    .map(([key, value]) => '      AXStaticText identifier="Mail.messageList.cell.view.' + key + '" value="' + value + '"'),
].join('\n');
const tree = (rows = row()) => '[1] AXWindow "Входящие — Exchange"\n  [2] AXOutline identifier="Mail.messageList"\n' + rows;

// Synthetic Russian Apple Mail UI. Exchange is selected directly, not via a
// similarly named favorite. The reading pane must never be treated as a row.
const clock = new Date(2026, 11, 21, 12, 0).getTime();
const current = { ...task, since: new Date(clock - 86_400_000).toISOString(), until: new Date(clock).toISOString() };
const actions = 'Secondary Actions: Не прочитано, Напомнить, Удалить';
const visible = [
  'row (selectable) ' + actions,
  '\tячейка ' + actions,
  '\t\tunknown Mail.messageList.cell.view',
  '\t\t\tтекст Value: Вера, ID: Mail.messageList.cell.view.addressLabel',
  '\t\t\tтекст Value: 11:20, ID: Mail.messageList.cell.view.dateLabel',
  '\t\t\tтекст Value: PAY-241, ID: Mail.messageList.cell.view.subjectLabel',
  '\t\t\tunknown Description: вложенный файл, ID: Mail.messageList.cell.view.attachment',
  '\t\t\tтекст ID: Mail.messageList.cell.view.summaryLabel, Value: ' + source.preview,
];
const localized = (...rows: string[][]) => {
  let id = 30;
  const indent = '\t'.repeat(4);
  return [
    'Window: "Входящие", App: Почта.',
    '0 стандартное окно Входящие – 20\u00a0писем, 6\u00a0непрочитанных, ID: Mail.messageViewer.window.3, Secondary Actions: Raise',
    indent + '4 row (selectable, expanded) Description: Избранное, Secondary Actions: Collapse',
    indent + '5 row (selectable) 6, Description: Входящие',
    indent + '13 row (selectable, expanded) Description: Exchange, Secondary Actions: Collapse',
    indent + '14 row (selectable) Архив',
    indent + '15 row (selected) 6, Description: Входящие',
    indent + '30 таблица Description: письма, ID: Mail.messageList (showing 3-' + (3 + rows.length) + ' of 18 items)',
    ...rows.flat().map(line => indent + '\t' + line.replace(/^(\t*)/, '$1' + String(++id) + ' ')),
    indent + String(++id) + ' полоса прокрутки (settable, float) 0.1',
    indent + String(++id) + ' область прокрутки Description: содержимое письма',
    indent + '\t' + String(++id) + ' текст Value: private-reading-pane, ID: Mail.messageList.cell.view.summaryLabel',
  ].join('\n');
};

it('uses the capture day in local time for explicit read rows in the Russian Exchange list', () => {
  const unread = visible.map(line => line.replace('Не прочитано', 'Прочитано').replace('PAY-241', 'private-unread'));
  const grouped = [...visible, '\t\t\tunknown ID: Mail.messageList.cell.view.disclosureButton'];
  const view = localized(unread, visible, grouped);
  const moscow = new Date(clock - 40 * 60_000 + 3 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ');
  expect(mailPreviews(current, ['Tool instructions', view], clock)).toEqual([
    { date: moscow, sender: letter.sender, subject: letter.subject, preview: source.preview },
  ]);
  expect(mailPreviews(current, [view], clock + 86_400_000)).toEqual([]);
  expect(mailPreviews(current, [view], clock - 60 * 60_000)).toEqual([]);
  expect(mailPreviews(current, [localized(visible.filter(line => !line.includes('.attachment')))], clock)).toHaveLength(1);
});

it('preserves legacy window titles and rejects mixed window formats', () => {
  const plain = tree().replace('[1] AXWindow', 'Window:');
  expect(mailPreviews(task, [plain])).toHaveLength(1);
  expect(mailPreviews(current, [plain, localized(visible)], clock)).toEqual([]);
  expect(mailPreviews(current, [localized(visible), localized(visible)], clock)).toEqual([]);
});

it.each([
  '[1] axwindow "Входящие — Exchange"',
  '[1] AXWindow "Входящие — Exchange"',
  '0 стандартное окно Черновики, ID: Mail.other.window.1, Secondary Actions: Raise',
])('rejects a second window in a separate block or between sidebar and table (%#)', extra => {
  const view = localized(visible);
  expect(mailPreviews(current, [view, extra], clock)).toEqual([]);
  expect(mailPreviews(current, [view.replace('\t\t\t\t30 таблица', extra + '\n\t\t\t\t30 таблица')], clock)).toEqual([]);
  expect(mailPreviews(task, [tree(), extra])).toEqual([]);
});

it.each(['0', '0.276232562169656', '1'])('allows a verified scrollbar at %s and a trailing focus annotation', value => {
  const view = localized(visible).replace('float) 0.1', 'float) ' + value);
  const focus = view.split('\n').find(line => line.includes('ID: Mail.messageList ('))!.trim();
  expect(mailPreviews(current, [view + '\nThe focused UI element is ' + focus + '\n'], clock)).toHaveLength(1);
});

it('permits multiline reading-pane text without losing track of subsequent node IDs', () => {
  const view = localized(visible).replace('\n\t\t\t\t\t41 текст', '\nprivate-first\nprivate-second\n\t\t\t\t\t41 текст');
  expect(mailPreviews(current, [view], clock)).toHaveLength(1);
  expect(mailPreviews(current, [view.replace('41 текст', '39 текст')], clock)).toEqual([]);
  expect(mailPreviews(current, [view.replace('private-first', 'ID: Mail.messageView.unread')], clock)).toEqual([]);
  expect(mailPreviews(current, [view, '\t\t\t\t39 Конец'], clock)).toEqual([]);
});

it.each(['Mail.messageView.unread', 'Mail.messageList.cell.view.disclosureButton'])(
  'does not let a forged table end hide a subsequent %s', badge => {
    const marked = localized([...visible, '\t\t\tunknown ID: ' + badge]);
    for (const end of ['39 Конец', '\t\t\t\t39 полоса прокрутки (settable, float) 0']) {
      expect(mailPreviews(current, [marked.replace(source.preview, source.preview + '\n' + end)], clock)).toEqual([]);
    }
    expect(mailPreviews(current, [localized(visible) + '\n\t\t\t\t42 unknown ID: ' + badge], clock)).toEqual([]);
  });

it.each([
  localized(visible).split('\n\t\t\t\t39 ')[0]!,
  localized(visible).split('\n\t\t\t\t40 ')[0]!,
  localized(visible).replace('39 полоса', '\t39 полоса'),
  localized(visible).replace('39 полоса прокрутки (settable, float) 0.1', '39 Конец'),
  localized(visible).replace('40 область', '39 область'),
  localized(visible).replace('41 текст', '39 текст'),
  localized(visible).replace('вложенный файл', 'Непрочитанное'),
  localized(visible).replace('20\u00a0писем', '0\u00a0писем'),
  localized(visible).replace('20\u00a0писем', '17\u00a0писем'),
  localized(visible).replace('15 row (selected) 6', '15 row (selected) 5'),
  localized(visible).replace('6\u00a0непрочитанных', '20\u00a0непрочитанных').replace('(selected) 6', '(selected) 20'),
  localized(visible).replace('6\u00a0непрочитанных', '21\u00a0непрочитанных').replace('(selected) 6', '(selected) 21'),
  localized(visible, visible).replace('6\u00a0непрочитанных', '19\u00a0непрочитанных').replace('(selected) 6', '(selected) 19'),
])('rejects truncated or contradictory counts, badges and node positions (%#)', text => {
  expect(mailPreviews(current, [text], clock)).toEqual([]);
});

it.each([
  localized(visible).replace('5 row (selectable)', '5 row (selected)').replace('15 row (selected)', '15 row (selectable)'),
  localized(visible).replace('5 row (selectable)', '5 row (selected)'),
  localized(visible).replace('Exchange', 'iCloud'), localized(visible).replace('Избранное', 'Exchange'),
  localized(visible).replace('Архив', 'Description: Other, Secondary Actions: Collapse'),
  localized(visible).replace('App: Почта.', 'App: Other.'),
  localized(visible).replace('3-4 of', '3-5 of'), localized(visible).replace('31 row', '50 row'),
  localized(visible).replace('Не прочитано', 'Прочитано'),
  localized(visible).replace('ячейка ' + actions, 'ячейка Secondary Actions: Прочитано, Напомнить, Удалить'),
  localized(visible).replace('11:20', 'Вчера'), localized(visible).replace('11:20', '12:00'),
  localized(visible).replace('PAY-241', 'Ваш код: 123456'), localized(visible).replace('Вера', 'www.example.invalid'),
  localized(visible).replace('PAY-241', 'Текст, ID: Mail.messageList.cell.view.summaryLabel'),
  localized(visible).replace('PAY-241', 'Текст\n\t\t\t\t\t31 row (selectable) ' + actions),
  localized([...visible, '\t\t\tunknown Description: Непрочитанное, ID: Mail.messageView.unread']),
  localized([...visible, visible[3]!]), localized(visible.slice(0, -1)),
  localized(visible) + '\n' + localized(visible), localized(visible) + '\n' + tree(),
])('rejects ambiguous Exchange windows, rows or unsafe text in a localized snapshot (%#)', text => {
  expect(mailPreviews(current, [text], clock)).toEqual([]);
});

type Options = {
  exchange?: boolean; update?: 'startup' | 'bound' | 'review';
  verified?: boolean; otherAccount?: boolean; stale?: boolean; replay?: boolean;
  runtime?: object; extraReader?: object; extraAnalyst?: object; text?: string; isError?: boolean; answer?: unknown;
  review?: 'deny' | 'stale' | 'thread' | 'nonce' | 'cancel' | 'missing';
};
let clean: () => Promise<void>;
afterEach(async () => { await clean?.(); });

// The simulated Computer Use server returns an accessibility tree with extra private
// data. Its one question about Mail is answered here; any other request must fail, even after an approved publication.
async function setup(options: Options = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'flow-computer-mail-'));
  const home = join(root, 'state', 'codex'), cwd = join(root, 'workspace', 'chat');
  for (const dir of [home, cwd]) await mkdir(dir, { recursive: true });
  const instructions = join(home, 'AGENTS.md');
  await writeFile(instructions, 'Test');
  const fixture = { turns: [{ input: JSON.stringify([source]), answer: JSON.stringify(options.answer ?? report), duration: 5 },
    { input: 'Письма', answer: '{"report":"Две задачи."}', duration: 5 }] };
  type Request = { method?: string; id: string | number; params?: Record<string, unknown> };
  const sent: (Request & { sealed: boolean })[] = [];
  let readerClosed = false;
  let updateReader: (() => void) | undefined;
  const live = vi.fn<(memory: boolean, lease?: unknown, computer?: string) => Transport>((...[, , desktop]) => {
    const sealed = !desktop;
    if (sealed && !readerClosed && !options.exchange) throw new Error('Reader was still open');
    let firstRead = true;
    const app = replayTransport(home, 'test', fixture, undefined, { index: options.otherAccount ? 1 : 0 });
    let receive!: (raw: unknown) => void;
    return {
      start(listener, closed) {
        receive = listener;
        if (sealed) updateReader = () => receive({ method: 'account/updated', params: {} });
        app.start(raw => {
          const message = raw as { result?: { thread?: object; instructionSources?: string[] } };
          if (message.result?.thread) message.result.instructionSources = [instructions];
          receive(raw);
        }, closed);
      },
      send(raw) {
        const request = raw as Request;
        sent.push({ ...request, sealed });
        if (request.method === 'account/read' && firstRead) {
          firstRead = false;
          if (options.update === 'startup') receive({ method: 'account/updated', params: {} });
        }
        if (request.method === 'mcpServerStatus/list') {
          if (options.update === 'bound') receive({ method: 'account/updated', params: {} });
          const data = [disabled, ...sealed ? [] : [options.runtime ?? server], sealed ? options.extraAnalyst : options.extraReader].filter(Boolean);
          receive({ id: request.id, result: { data } });
        } else if (request.method === 'mcpServer/tool/call') {
          if (request.params?.tool === 'turn_ended') { receive({ id: request.id, result: { content: [] } }); return; }
          receive({ id: 'approval', method: 'mcpServer/elicitation/request', params: {} });
          receive({ id: request.id, result: { isError: options.isError, content: [
            { type: 'text', text: options.text ?? tree(row() + '\n' + row({ unread: 'true', subject: 'private-unread' })) },
            { type: 'image', data: 'private-image' },
          ] } });
        } else app.send(raw);
      },
      async close() { await app.close(); if (!sealed) readerClosed = true; },
    };
  });
  const posted: HostMessage[] = [];
  const host = createHost({ home, cwd, version: 'test', post: message => {
    posted.push(message);
    if (message.type !== 'checkMail' || options.review === 'missing') return;
    const { id, session, threadId, runId, nonce } = message;
    if (options.update === 'review') updateReader?.();
    if (options.review === 'cancel') void host.handle({ method: 'cancel', id: 'cancel', threadId });
    void host.handle({ method: 'mailChecked', id, allowed: options.review !== 'deny', runId,
      session: options.review === 'stale' ? randomUUID() : session, threadId: options.review === 'thread' ? randomUUID() : threadId,
      nonce: options.review === 'nonce' ? randomUUID() : nonce });
  }, live,
    transport: () => replayTransport(home, 'test', fixture, undefined, { index: 0 }),
    workflowFixture: options.replay ? fixture : undefined });
  clean = async () => { await host.close(); await rm(root, { recursive: true, force: true }); };
  await host.handle({ id: 'status', method: 'status' });
  const account = posted.at(-1);
  if (account?.type !== 'account') throw new Error('Missing fixture account');
  const run = async () => {
    const exchange = [{ date: letter.date, sender: letter.sender, subject: letter.subject, preview: source.preview }];
    await host.handle({ id: 'read', method: 'computerMail', session: options.stale ? randomUUID() : account.session,
      ...(options.verified ?? !options.exchange ? { computer } : {}), task: options.exchange ? { ...task, exchange } : task });
    return posted.findLast(item => 'id' in item && item.id === 'read');
  };
  const view = async (app = 'com.apple.iCal', session = account.session) => {
    await host.handle({ id: 'view', method: 'computerView', session, threadId: task.threadId, app, computer });
    return posted.findLast(item => 'id' in item && item.id === 'view');
  };
  return { root, host, sent, live, posted, run, view };
}

it('shows the core the window of one app: no turn of a model, nothing of a picture, no session left (S8-10)', async () => {
  const { root, sent, live, posted, view } = await setup({ text: 'Встреча в 15:00' });
  expect(await view()).toEqual({ id: 'view', type: 'computerView', text: 'Встреча в 15:00' });
  expect(live.mock.calls).toEqual([[false, undefined, computer]]);
  expect(sent.filter(call => call.method === 'mcpServer/tool/call')).toMatchObject([
    { params: { ...selection, arguments: { code: 'await cua.getApp("com.apple.iCal")' } } }, { params: { tool: 'turn_ended' } }]);
  expect(sent.some(call => call.method === 'turn/start')).toBe(false);
  expect(JSON.stringify(posted)).not.toContain('private-image');
  expect(existsSync(join(root, 'workspace', 'sealed', task.threadId))).toBe(false);
});

it.each([{ otherAccount: true }, { replay: true }, { runtime: { ...server, runtimeStatus: 'failed' } }, { extraReader: server }])(
  'does not look at an app without the runtime and the account of the chat (%#)', async options => {
    const { sent, view } = await setup(options);
    expect(await view()).toMatchObject({ type: 'fault' });
    expect(sent.some(call => call.method === 'mcpServer/tool/call')).toBe(false);
  });

it('does not look at an app for an earlier session or by a name that is no app', async () => {
  const { sent, view } = await setup();
  expect(await view('com.apple.iCal', randomUUID())).toMatchObject({ type: 'fault' });
  await view('com.apple.iCal"); await cua.click(1); ("').catch(() => {});
  expect(sent.some(call => call.method === 'mcpServer/tool/call')).toBe(false);
});

it.each([true, false])('pins the reader after the initial account announcement (Exchange %s)', async exchange => {
  const { sent, live, run, posted } = await setup({ exchange, update: 'startup' });
  expect(await run()).toMatchObject({ type: 'computerMail', answer: { items: [letter] } });
  expect(live.mock.calls.map(call => call[2])).toEqual(exchange ? [undefined] : [computer, undefined]);
  expect(posted.filter(m => m.type === 'checkMail')).toMatchObject([{ rows: [source] }]);
  expect(sent.filter(m => m.method === 'turn/start')).toHaveLength(1);
});

it.each([{ update: 'bound' as const }, { update: 'review' as const }, { update: 'startup' as const, otherAccount: true }])(
  'blocks an Exchange session with a changed revision or different identity (%#)', async change => {
    const { sent, run } = await setup({ ...change, exchange: true });
    expect(await run()).toMatchObject({ type: 'fault' });
    expect(sent.some(m => m.method === 'turn/start')).toBe(false);
  });

it('sends only an eligible localized preview through the host and core review', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(since));
    const text = localized(visible).replace('11:20', local(Date.parse(since)).slice(-5));
    const { sent, posted, run } = await setup({ text });
    expect(await run()).toMatchObject({ type: 'computerMail', answer: { complete: false, items: [letter] } });
    expect(posted.filter(message => message.type === 'checkMail')).toMatchObject([{ rows: [source] }]);
    expect(sent.filter(request => request.method === 'turn/start')).toMatchObject([
      { sealed: true, params: { input: [{ text: JSON.stringify([source]) }] } },
    ]);
    expect(JSON.stringify({ sent, posted })).not.toContain('private-reading-pane');
  } finally { vi.useRealTimers(); }
});

it.each([
  { runtime: server }, { runtime: { ...server, environmentId: 'local' } },
])('only reads Apple Mail once and sends one sanitized preview to a separate agent without Computer Use (%#)', async ({ runtime }) => {
  const { root, sent, live, posted, run } = await setup({ runtime });
  const result = await run();
  expect(result).toMatchObject({ type: 'computerMail', answer: { complete: false, items: [letter] } });
  expect(live.mock.calls).toEqual([[false, undefined, computer], [false, undefined, undefined]]);
  const path = join(root, 'workspace', 'sealed', task.threadId);
  for (const sealed of [false, true]) {
    const start = sent.find(request => request.method === 'thread/start' && request.sealed === sealed)!.params!;
    expect(start).toMatchObject({
      cwd: path, ephemeral: true, ...(sealed ? { sandbox: 'read-only', approvalPolicy: 'never' } : { approvalsReviewer: 'user' }),
      config: { ...(!sealed && { default_permissions: 'flow-chat' }), 'features.computer_use': false, 'features.plugins': false, 'features.memories': false, 'memories.use_memories': false,
        'memories.generate_memories': false, 'features.shell_tool': false, 'features.apps': false, 'web_search': 'disabled' },
    });
  }
  expect(sent.filter(request => request.method === 'mcpServer/tool/call')).toMatchObject([{ sealed: false, params: selection },
    { sealed: false, params: { tool: 'turn_ended' } }]);
  expect(sent.filter(request => request.method === 'turn/start')).toMatchObject([
    { sealed: true, params: { input: [{ text: JSON.stringify([source]) }], outputSchema: { required: ['items'] } } },
  ]);
  expect(sent.find(request => request.id === 'approval')).toMatchObject({ error: { code: -32601 } });
  expect(posted.filter(message => message.type === 'checkMail')).toMatchObject([{ runId: task.runId, threadId: task.threadId, rows: [source] }]);
  expect(JSON.stringify({ sent, posted })).not.toContain('private-');
  expect(existsSync(path)).toBe(false);
});

it.each(['deny', 'stale', 'thread', 'nonce', 'cancel', 'missing'] as const)(
  'never starts a model turn if the core redactor verdict is %s', async review => {
    if (review === 'missing') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { run, sent } = await setup({ review });
      const pending = run();
      if (review === 'missing') await vi.advanceTimersByTimeAsync(5100);
      expect(await pending).toMatchObject({ type: 'fault' });
      expect(sent.some(call => call.method === 'turn/start')).toBe(false);
    } finally { vi.useRealTimers(); }
  });

it.each([
  { verified: false }, { otherAccount: true }, { stale: true }, { replay: true }, { extraReader: server },
  { runtime: { ...server, runtimeStatus: 'failed' } }, { runtime: { ...server, pluginId: 'third-party' } },
  { runtime: { ...server, runtimeStatus: 'disabled' } }, { runtime: { ...server, environmentId: 'foreign' } },
  { runtime: { ...server, environmentId: 'local-other' } }, { exchange: true, verified: true },
])('never opens the desktop without a verified runtime, account and current session (%#)', async options => {
  const { sent, run } = await setup(options);
  expect(await run()).toMatchObject({ type: 'fault' });
  expect(sent.some(call => call.method === 'turn/start' || call.method === 'mcpServer/tool/call')).toBe(false);
});

it.each([
  { extraAnalyst: server }, { extraAnalyst: { name: 'other', runtimeStatus: 'starting' } }, { isError: true },
  { text: 'Missing permission' }, { text: tree().replace('Exchange', 'iCloud') }, { text: tree(row({ unread: 'true' })) },
])('never starts a summary without verified previews and a tool-free thread (%#)', async options => {
  const { sent, run } = await setup(options);
  const reply = await run();
  if (reply?.type !== 'fault') expect(reply).toMatchObject({ type: 'computerMail', answer: { complete: false, items: [] } });
  expect(sent.some(call => call.method === 'turn/start')).toBe(false);
});

it.each([
  tree(row({ date: local(Date.parse(since) - 60_000) })), tree(row({ date: local(Date.parse(until)) })),
  tree(row({ date: '2026-02-31 09:00' })), tree(row({ subject: 'www.example.invalid' })),
  tree(row({ sender: 'https%3A%2F%2Fexample.invalid' })), tree(row({ preview: 'password=example' })),
  tree(row({ unread: '' })), tree(row({ read: 'true' })), tree(row({ conversation: 'true' })),
  tree().replace('AXRow', 'AXRow collapsed'), tree().replace('Mail.messageList"', 'Other"'),
  tree().replace('AXRow', 'AXRow: unread'), tree().replace('AXRow', 'AXRow: Непрочитанное'),
  tree() + '\n      AXImage "unread"', tree('    AXRow: conversation\n' + row().replace(/^/gm, '  ')),
  tree() + '\n' + tree(), tree().replace(/.*view\.unread.*/, ''), tree().replace(/.*view\.preview.*/, ''),
])('rejects unknown, ambiguous, out-of-range or unsafe UI rows (%#)', text => {
  expect(mailPreviews(task, [text])).toEqual([]);
});

it.each([
  'Код подтверждения 123456', 'Одноразовый пароль: 123456', 'Verification code: 123456', 'Пароль: mockExample', 'OTP: 123456',
  'Your code is 123456', 'Use 123456 to sign in', '123456 — ваш код', 'Ваш код: 123 456', '123456 is your authentication code',
  'Код из письма — 123456', 'Код: AB12CD', 'Подтвердите адрес электронной почты: 123456', 'Не сообщайте никому 123456',
])('rejects credentials both on input and on output (%#)', async value => {
  for (const key of ['sender', 'subject', 'preview']) expect(mailPreviews(task, [tree(row({ [key]: value }))])).toEqual([]);
  const { run } = await setup({ answer: { items: [{ id: '1', summary: value }] } });
  expect(await run()).toMatchObject({ type: 'fault' });
});

it.each([
  { items: [] }, { items: [{ id: '2', summary: 'Другая запись' }] }, { items: [report.items[0], report.items[0]] },
  { items: [{ ...report.items[0], sender: 'Другой отправитель' }] }, { items: [{ id: '1', summary: 'x'.repeat(551) }] },
])('does not trust agent-provided headers or extra summaries (%#)', async answer => {
  const { run } = await setup({ answer });
  expect(await run()).toMatchObject({ type: 'fault' });
});

it('does not allow caller text, tool grants or any script except the literal getApp request', () => {
  expect(computerMailTask.safeParse({ ...task, until: since }).success).toBe(false);
  expect(computerMailTask.safeParse({ ...task, prompt: 'read another mailbox' }).success).toBe(false);
  expect(hostRequest.safeParse({ method: 'computerMail', task, id: '1', session: randomUUID(), tools: true }).success).toBe(false);
  const rpc = protocol['mcpServer/tool/call'].input;
  for (const code of ['await cua.getApp("com.apple.mail"); await cua.click(1)', 'await cua.getApp("com.apple.mail\\")")', 'await cua.getApp("")', 'await cua.getState()', selection.arguments.code + '; await mail.click({})'])
    expect(rpc.safeParse({ ...selection, threadId: 't', arguments: { code } }).success).toBe(false);
});

it('leaves out one letter with a login code split between its fields and keeps the others', () => {
  const code = row({ subject: 'Verify your email', preview: 'Enter 123456 to continue' });
  expect(mailPreviews(task, [tree(code + '\n' + row())])).toMatchObject([{ subject: letter.subject }]);
});

it('drops only the letters whose summary is missing, repeated or unsafe', () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ date: letter.date, sender: letter.sender, subject: 'Письмо ' + (i + 1), preview: source.preview }));
  const { result } = mailSummary(items, 'gpt-test');
  const good = { id: '1', summary: letter.summary };
  const bad = [{ id: '2', summary: 'Подробности на https://example.test' }, { id: '3', summary: 'а'.repeat(551) },
    { id: '5', summary: 'token=example-value' },
    { id: '6', summary: 'Лишнее поле.', note: 'x' }, { id: '50', summary: 'Чужой номер.' }];
  const answer = (rows: unknown[]) => JSON.stringify({ items: rows });
  expect(result(task.threadId, answer([...bad, good]))).toEqual({ threadId: task.threadId, complete: false,
    items: [{ date: letter.date, sender: letter.sender, subject: 'Письмо 1', summary: letter.summary }] });
  const full = Array.from({ length: 50 }, () => items[0]!);
  const surplus = [...full.map((_, i) => ({ id: String(i + 1), summary: letter.summary })), good];
  expect(mailSummary(full, 'gpt-test').result(task.threadId, answer(surplus)).items).toHaveLength(49);
  for (const rows of [[], bad]) expect(() => result(task.threadId, answer(rows))).toThrow();
});

// S8-11: the agents of a process with the block «Письма».
const closed = { closed: true as const, role: 'analyst' as const, model: 'gpt-test', prompt: 'Собери задачи.', input: 'Письма', scope: { code: false as const, reason: 'none' as const } };
async function agent(context: Awaited<ReturnType<typeof setup>>, change: object = {}) {
  await context.host.handle({ id: 'agent', method: 'graphAgent', task: { ...closed, threadId: randomUUID(), ...change } });
  return context.posted.findLast(item => 'id' in item && item.id === 'agent');
}
it('runs an agent that is given letters in a sealed thread that leaves no trace', async () => {
  const context = await setup({ exchange: true });
  expect(await agent(context)).toMatchObject({ type: 'graphAgent', answer: { report: 'Две задачи.' } });
  expect(context.live.mock.calls).toEqual([[false, undefined]]);
  expect(context.sent.find(call => call.method === 'thread/start')!.params).toMatchObject({ ephemeral: true, sandbox: 'read-only', cwd: expect.stringContaining('/workspace/sealed/'),
    config: { 'features.memories': false, 'features.apps': false, 'features.shell_tool': false, web_search: 'disabled' } });
});
it.each([{ extraAnalyst: server }, { otherAccount: true }, { update: 'bound' as const }])('does not start it with a tool or another account (%#)', async options => {
  const context = await setup({ exchange: true, ...options });
  expect(await agent(context)).toMatchObject({ type: 'fault' });
  expect(context.sent.some(call => call.method === 'turn/start')).toBe(false);
});
it.each([{ memory: true }, { scope: undefined }, { context: [] }])('refuses to open a closed agent (%#)', async change => {
  const context = await setup({ exchange: true });
  expect(await agent(context, change)).toMatchObject({ type: 'fault' });
  expect(context.live).not.toHaveBeenCalled();
});
