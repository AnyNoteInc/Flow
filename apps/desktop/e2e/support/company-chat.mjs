// S8-07, S8-08: the chat of the rehearsal build (company-codex.mjs). It plays an agent that sorts a mailbox with Computer
// Use: asks before every call in a program, as the runtime of the ChatGPT app does, and calls Flow's own tools through the
// real gateway. No program is opened and no application of OpenAI is started.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const letters = ['Счёт за ноябрь — Бухгалтерия', 'Скидки недели — Магазин'];

export function companyChat({ home, args, send, record }) {
  const computer = args.some(value => value.startsWith('mcp_servers.cua_repl='));
  const { FLOW_LEASE: lease, FLOW_LEASE_THREAD: thread, FLOW_LEASE_SESSION: session, FLOW_GATEWAY_TOKEN: token } = process.env;
  const asked = new Map(), stops = new Map();

  async function call(method, params) {
    const url = /^url = "(http:\/\/127\.0\.0\.1:\d+\/mcp)"$/m.exec(readFileSync(join(home, 'config.toml'), 'utf8'))[1];
    const response = await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25',
        'x-flow-lease': lease, 'x-flow-thread': thread, 'x-flow-session': session } });
    return response.json();
  }
  // Codex reads the list once, when it starts: a server switched on later must come with another process (S8-06).
  let listed;
  const names = () => listed ??= call('tools/list', {}).then(({ result }) => result.tools.map(item => item.name));
  async function tool(name, input) {
    const { result, error } = await call('tools/call', { name, arguments: input });
    record({ tool: name, output: error ? 'refused' : result.structuredContent });
    if (error) throw new Error('Refused');
    return result.structuredContent;
  }
  function agent(threadId, turnId) {
    const note = (method, params) => send({ method, params: { threadId, turnId, ...params } });
    return {
      write: delta => note('item/agentMessage/delta', { itemId: 'text', delta }),
      /** One step in a program: its title is shown while it lasts, and the program is asked about before the call. */
      async step(title, call) {
        const item = { type: 'mcpToolCall', id: randomUUID(), server: 'cua_repl', tool: 'js', arguments: { title } };
        note('item/started', { item });
        const id = 'ask-' + randomUUID();
        const answer = new Promise(resolve => asked.set(id, resolve));
        send({ id, method: 'mcpServer/elicitation/request', params: { threadId, turnId, serverName: 'cua_repl', mode: 'form', message: 'Allow Computer Use to use "Почта"?',
          requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', tool_name: call,
            tool_params: { app: 'com.apple.mail' }, tool_params_display: [{ name: 'app', value: 'Почта' }] } } });
        const allowed = (await answer)?.action === 'accept';
        record({ asked: call, allowed });
        note('item/completed', { item });
        return allowed;
      },
      tool, names,
    };
  }
  const plays = [
    [/^Разбери почту/, async ({ step, write }) => {
      if (!await step('Читаю входящие письма', 'get_app_state')) return 'Доступа к Почте нет: письма не прочитаны.';
      write('Во входящих три письма. ');
      const { status } = await tool('confirm_action', { title: 'Удалить 2 письма', items: letters, app: 'com.apple.mail' });
      return status === 'waiting' ? 'Во входящих три письма. Перечень на удаление ждёт вашего решения.' : 'Перечень не создан.';
    }],
    [/^Человек разрешил карточку .*Удалить 2 письма/, async ({ step }) => await step('Удаляю письма из перечня', 'press_key') ?
      '## Готово\n\n| Письмо | Итог |\n| --- | --- |\n| Счёт за ноябрь | удалено |\n| Скидки недели | удалено |\n\n```mermaid\ngraph LR\n  A[Входящие] --> B[Корзина]\n```' :
      'Доступ к Почте отозван, письма на месте.'],
    // S8-10: an observation the person asked for in words. The answer to the card continues the conversation.
    [/^Следи за (\S+)( с моим входом)?/, async ({ tool }, _, [, link, login]) => {
      const found = await tool('watch_create', { title: 'Сборка магазина', link, ...(login && { login: true }), rule: { kind: 'contains', text: 'Готово' } });
      return found.status === 'waiting' ? 'Наблюдение ждёт вашего решения.' : 'Не вышло: ' + found.refused;
    }],
    [/^Человек разрешил карточку \S+ Наблюдение (\S+) поставлено/, async ({ tool }, _, [, id]) => {
      const { condition, everyMinutes } = await tool('watch_get', { id });
      return 'Слежу раз в ' + everyMinutes + ' мин.: ' + condition + '.';
    }],
    // S8-06: a server of the person, switched on in this very session. Its tools are named by the alias in the catalog.
    // A refusal comes in front of the next message.
    [/(?:^|\n)Найди PAY-241/, async ({ tool, names }) => {
      const name = part => names().then(all => all.find(item => item.startsWith('ext_') && item.endsWith('__' + part)));
      const { untrustedText } = await tool(await name('search'), { query: 'PAY-241' });
      const comment = await name('add_comment');
      if (!comment) return 'Нашёл PAY-241. Комментировать нельзя.';
      const { status } = await tool(comment, { target: 'PAY-241', text: 'Проверить повторное нажатие' });
      return (untrustedText.includes('PAY-241') ? 'Нашёл PAY-241. ' : 'Не нашёл. ') + (status === 'waiting' ? 'Комментарий ждёт вашего решения.' : 'Комментарий не создан.');
    }],
    [/^Человек разрешил карточку .*вызов выполнен/, async () => 'Комментарий к PAY-241 добавлен.'],
    // The step of a process that was given the server (S8-06): it asks for the same change, stops, and goes on with the decision.
    [/Событие прогона/, async ({ tool, names }, text) => {
      if (text.includes('С тех пор:')) return JSON.stringify({ report: text.includes('вызов выполнен') ? 'Комментарий к PAY-241 оставлен.' : 'Комментария нет.' });
      const name = (await names()).find(item => item.startsWith('ext_') && item.endsWith('__add_comment'));
      if (!name) return JSON.stringify({ report: 'Серверов у шага нет.' });
      const { status } = await tool(name, { target: 'PAY-241', text: 'Проверить повторное нажатие' });
      return JSON.stringify({ report: status === 'waiting' ? 'Комментарий ждёт решения.' : 'Комментарий не создан.' });
    }],
    // A process with an exact version: the card stands in the chat and its decision comes back by itself (S8-06).
    [/^Запусти процесс (\S+)/, async ({ tool }, text) => {
      const id = text.split(' ')[2], { revision, digest } = await tool('workflow_get', { id });
      const { cardId } = await tool('workflow_run', { id, version: { revision, digest } });
      return cardId ? 'Запуск ждёт вашего решения.' : 'Процесс запущен без вопроса.';
    }],
    [/^Человек разрешил карточку .*workflow_run/, async () => 'Процесс запущен.'],
    // S8-09: a summary goes into the notes with one call, and a later session finds one letter of it by a question.
    [/^Запомни сводку/, async ({ tool }) => {
      const { status, notes } = await tool('memory_save', { topic: 'Почта', items: Array.from({ length: 20 }, (_, i) =>
        `Письмо ${i + 1}: проект ${i === 6 ? 'Альфа' : 'Бета'}, этап ${i + 1} согласован.`) });
      return status === 'waiting' ? `Записи ждут вашего решения: ${notes}.` : 'Записей нет.';
    }],
    [/^Человек согласился с карточкой \S+: записи сохранены/, async () => 'Сводка сохранена.'],
    [/^Какой прогресс/, async ({ tool }) => (await tool('memory_search', { query: 'прогресс по проекту Альфе', limit: 1 })).items[0]?.fragment ?? 'Не нашёл.'],
    [/^Подожди/, ({ step }) => step('Жду', 'get_app_state').then(() => 'Готово.')],
  ];
  return {
    active: !!lease,
    servers: () => [...(lease ? [{ name: 'flow', runtimeStatus: 'connected', tools: {} }] : []),
      ...(computer ? [{ name: 'cua_repl', runtimeStatus: 'connected', tools: { js: {} } }] : [])],
    answered: ({ id, result }) => { asked.get(id)?.(result); asked.delete(id); },
    stop: ({ threadId }) => stops.get(threadId)?.(),
    async turn(threadId, turnId, text) {
      record({ chat: text, computer });
      if (lease) await names();
      const stopped = new Promise(resolve => stops.set(threadId, () => resolve('interrupted')));
      const [start, play] = plays.find(([start]) => start.test(text)) ?? [/^/, async () => 'Готово.'];
      let status = 'completed';
      const answer = await Promise.race([stopped.then(() => { status = 'interrupted'; }), play(agent(threadId, turnId), text, start.exec(text)).catch(error => { record({ failed: String(error) }); status = 'failed'; })]);
      if (answer) send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: answer } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
    },
  };
}
