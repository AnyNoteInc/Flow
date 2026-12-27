import { describe, expect, it } from 'vitest';
import {
  cleanGraph, copyGraph, dailyMailGraph, duplicateStep, graphIssues as everyIssue, insertStep, mailSource, moveStep, newStep, offeredSteps, orderIssue, patchGraph, placeAt, places,
  processTemplate, relink, removeStep, replaceStep, stepCatalog, summaryGraph, templateGraph, saveDraftInput, triggerCatalog, triggerIssue, usesMemory, describeGraphChanges, whyNot, withoutRemovedSteps, workflowDocument, workflowTrigger,
  type GraphNode, type StepType, type WorkflowDocument,
} from '../src/index.js';

const graphIssues = (graph: WorkflowDocument, live = true) => everyIssue(graph, live);
const parameters: Record<StepType, object> = {
  letters: { source: 'apple', since: 'run' }, agent: { role: 'analyst', model: 'default', prompt: 'Задача' }, draft: { channel: 'run' },
  browser: { url: 'https://portal.example.ru/', task: 'Прочитай страницу', signin: 'saved' }, collect: { source: 'sentry', connection: 'sentry' },
  wait: { source: 'gitlab', target: 'group/project!1', timeoutMinutes: 60 }, communicate: { target: 'origin' }, awaitReply: { timeoutSeconds: 60 }, approval: {},
};
const types = Object.keys(parameters) as StepType[];
const step = (type: StepType, i: number) => ({ id: type.toLowerCase() + '-' + i, name: type + ' ' + i, type, position: [i * 250, 0], parameters: parameters[type] }) as GraphNode;
function graphOf(sequence: StepType[], extra: Partial<WorkflowDocument> = {}): WorkflowDocument {
  const base: WorkflowDocument = { schemaVersion: 1, id: 'process', name: 'Процесс', project: 'personal', trigger: { kind: 'manual' }, nodes: [], connections: {}, ...extra };
  return relink(base, sequence.map(step));
}
function sequences(length: number): StepType[][] {
  return length === 0 ? [[]] : sequences(length - 1).flatMap(start => types.map(type => [...start, type]));
}

describe('orderIssue', () => {
  it('agrees with the schema for every short order', () => {
    for (const deployment of [undefined, 'team'] as const) for (const length of [1, 2, 3, 4]) for (const sequence of sequences(length)) {
      const message = sequence.includes('communicate') || sequence.includes('awaitReply');
      const graph = graphOf(sequence, { ...(deployment && { deployment }), ...(message && {
        schemaVersion: 2, trigger: { kind: 'message', source: 'mattermost', connection: 'team', scope: 'room' } }) });
      if (message) graph.nodes = graph.nodes.map(node => node.type === 'draft' ? { ...node, parameters: { channel: 'mattermost' } } : node);
      expect([sequence.join(), !orderIssue(graph, graph.nodes)]).toEqual([sequence.join(), workflowDocument.safeParse(graph).success]);
    }
  });
  it('closes a process with letters to sites, other starts and the team', () => {
    expect(orderIssue({}, [{ type: 'letters' }, { type: 'agent' }, { type: 'browser' }])).toContain('«Браузер» не работают в одном процессе');
    expect(orderIssue({ deployment: 'team' }, [{ type: 'letters' }, { type: 'agent' }])).toBe('«Письма» работают только на этом компьютере.');
    for (const kind of workflowTrigger.options.map(option => option.shape.kind.value)) {
      expect(!triggerIssue([{ type: 'letters' }], { kind })).toBe(kind === 'manual' || kind === 'schedule');
      expect(!triggerIssue([{ type: 'agent' }, { type: 'communicate' }], { kind })).toBe(kind === 'message');
    }
    const chat = graphOf(['letters', 'agent'], { trigger: { kind: 'chat' } });
    expect(workflowDocument.safeParse(chat).success).toBe(false);
    expect(graphIssues(chat)).toEqual([{ field: 'trigger', text: 'Процесс с блоком «Письма» запускается вручную или по расписанию.' }]);
    expect(whyNot(graphOf(['agent'], { trigger: { kind: 'chat' } }), 'letters')).toBe('Процесс с блоком «Письма» запускается вручную или по расписанию.');
  });
});

describe('places', () => {
  const graph = graphOf(['agent', 'agent', 'draft']);
  it('names where a block may stand, and why it may not', () => {
    expect(places(graph, 'agent')).toEqual([null, 'agent-0', 'agent-1']);
    expect(places(graph, 'letters')).toEqual([null]);
    expect(places(graph, 'draft')).toEqual([]);
    expect(whyNot(graph, 'draft')).toBe('В процессе может быть один «Результат».');
    expect(whyNot(graph, 'browser')).toBeUndefined();
    expect(whyNot(graphOf(['agent', 'browser']), 'letters')).toContain('письма не должны попасть на сайт');
  });
  it('takes the place nearest to the point', () => {
    expect(placeAt(graph, 'agent', { x: -200, y: 0 })).toBeNull();
    expect(placeAt(graph, 'agent', { x: 380, y: 20 })).toBe('agent-1');
    expect(placeAt(graph, 'agent', { x: 2000, y: 0 })).toBe('agent-1'); // never after the result
    expect(placeAt(graph, 'draft', { x: 0, y: 0 })).toBeUndefined();
  });
});

describe('edits', () => {
  it('leaves every block where it was after a block is added and removed again', () => {
    const graph = templateGraph('review', 'process');
    graph.nodes[1]!.position = [310, 120];
    for (const after of [null, 'author', 'reviewer'])
      expect(removeStep(insertStep(graph, newStep(graph, 'browser'), after), 'browser')).toEqual(graph);
  });
  it('keeps every step linked after an insert, a move, a rename and a removal', () => {
    let graph = templateGraph('review', 'process');
    graph = insertStep(graph, { ...newStep(graph, 'browser'), parameters: parameters.browser } as GraphNode, 'author');
    expect(graph.nodes.map(node => [node.id, node.position[0]])).toEqual([['author', 0], ['browser', 250], ['reviewer', 500], ['result', 750]]);
    graph = moveStep(graph, 'browser', null);
    expect(graph.nodes.map(node => [node.id, node.position[0]])).toEqual([['browser', 0], ['author', 250], ['reviewer', 500], ['result', 750]]);
    graph = replaceStep(graph, { ...graph.nodes[1]!, name: 'Писатель' });
    expect(graph.connections['Писатель']!.main[0][0].node).toBe('Проверка');
    expect(workflowDocument.parse(graph)).toEqual(graph);
    graph = removeStep(graph, 'browser');
    expect(workflowDocument.parse(graph).nodes.map(node => node.id)).toEqual(['author', 'reviewer', 'result']);
    expect(moveStep(graph, 'author', 'missing')).toBe(graph);
    expect(() => insertStep(graph, graph.nodes[0]!, 'missing')).toThrow('Unknown block');
  });
  it('takes a pair away together', () => {
    expect(removeStep(graphOf(['agent', 'approval', 'draft'], { deployment: 'team' }), 'agent-0').nodes.map(node => node.type)).toEqual(['draft']);
    expect(removeStep(graphOf(['agent', 'communicate', 'awaitReply', 'draft']), 'awaitreply-2').nodes.map(node => node.type)).toEqual(['agent', 'communicate']);
  });
  it('applies the changes of an agent through the same functions', () => {
    const graph = summaryGraph('digest', 'billing', 'billing'), expected = { revision: 1, digest: 'a'.repeat(64) };
    const apply = (...changes: unknown[]) => patchGraph(graph, { id: 'digest', expected, changes } as never);
    const link = 'Сверься с https://wiki.example.ru/rules?tab=2 и ответь.';
    const next = apply({ op: 'instruction', node: 'analyst', prompt: link }, { op: 'add', after: 'analyst', step: step('agent', 1) },
      { op: 'move', node: 'agent-1', after: 'source' }, { op: 'rename', name: 'Сводка' });
    expect(next).toMatchObject({ name: 'Сводка', nodes: [{ id: 'source' }, { id: 'agent-1' }, { id: 'analyst', parameters: { prompt: link } }, { id: 'message' }] });
    expect(apply({ op: 'remove', node: 'message' }).nodes).toHaveLength(2);
    for (const change of [{ op: 'remove', node: 'other' }, { op: 'move', node: 'analyst', after: 'other' }, { op: 'instruction', node: 'message', prompt: 'x' },
      { op: 'add', after: 'analyst', step: graph.nodes[0] }, { op: 'remove', node: 'analyst' }]) expect(() => apply(change)).toThrow();
  });
  it('gives every new block a free id and a name', () => {
    let graph = templateGraph('blank', 'process');
    for (const type of ['agent', 'agent', 'draft', 'letters'] as const) {
      const added = newStep(graph, type);
      graph = insertStep(graph, added, places(graph, type).at(-1)!);
    }
    expect(graph.nodes.map(node => node.name)).toEqual(['Письма', 'Агент', 'Агент 2', 'Агент 3', 'Результат']);
    expect(new Set(graph.nodes.map(node => node.id)).size).toBe(5);
  });
});

describe('graphIssues', () => {
  it('names the block and the field, in words', () => {
    let graph = templateGraph('blank', 'process');
    graph = insertStep(graph, newStep(graph, 'browser'), null);
    expect(graphIssues(graph)).toEqual([
      { node: 'browser', field: 'url', text: 'Нужен адрес целиком, например https://portal.example.ru/.' },
      { node: 'browser', field: 'task', text: 'Заполните это поле.' },
    ]);
    graph = replaceStep(removeStep(graph, 'browser'), { ...graph.nodes[1]!, name: ' '.repeat(3) });
    expect(graphIssues(graph)).toEqual([{ node: 'agent', field: 'name', text: 'Заполните это поле.' }]);
    const twins = graphOf(['agent', 'agent']);
    twins.nodes[1]!.name = twins.nodes[0]!.name;
    expect(graphIssues(twins).map(({ node, field }) => [node, field])).toEqual([['agent-0', 'name'], ['agent-1', 'name']]);
    expect(graphIssues({ ...templateGraph('blank', 'process'), project: 'Мой проект', trigger: { kind: 'schedule', cron: '70 9 * * *', timeZone: 'Europe/Moscow', catchUp: false } }))
      .toEqual([{ field: 'cron', text: 'Проверьте пять полей cron.' }, { field: 'project', text: 'Строчные латинские буквы, цифры, дефис и подчёркивание.' }]);
  });
  it('puts the mark of a wait at the field that is wrong (S8-10)', () => {
    const found = (parameters: object) => {
      const base = graphOf(['wait', 'agent']);
      const graph = replaceStep(base, { ...base.nodes[0]!, parameters: { subject: { kind: 'page', url: 'https://portal.example.ru/build', login: false }, rule: { kind: 'changed' },
        everyMinutes: 15, timeoutMinutes: 60, ...parameters } } as GraphNode);
      expect(workflowDocument.safeParse(cleanGraph(graph)).success).toBe(!graphIssues(graph).length);
      return graphIssues(graph).map(({ node, field }) => [node, field]);
    };
    expect(found({})).toEqual([]);
    expect(found({ timeoutMinutes: 0 })).toEqual([['wait-0', 'timeoutMinutes']]);
    expect(found({ subject: { kind: 'page', url: '', login: false } })).toEqual([['wait-0', 'url']]);
    expect(found({ rule: { kind: 'contains', text: '' } })).toEqual([['wait-0', 'text']]);
    expect(found({ rule: { kind: 'changed', fact: 'checks' } })).toEqual([['wait-0', 'parameters']]);
  });
  it('says exactly nothing for a graph that can be saved, spaces aside', () => {
    const graph = templateGraph('review', 'process');
    graph.nodes[0]!.name = ' Автор ';
    graph.name += ' ';
    expect(graphIssues(graph)).toEqual([]);
    expect(workflowDocument.parse(cleanGraph(graph))).toEqual(templateGraph('review', 'process'));
  });
  it('names what the released app no longer has, and one press leaves a process that can be saved', () => {
    const old = graphOf(['collect', 'agent', 'wait', 'draft'], { trigger: { kind: 'event', source: 'sentry', event: 'issue.created' } });
    expect(graphIssues(old).map(({ node, field }) => [node, field])).toEqual([[undefined, 'trigger'], ['collect-0', 'type'], ['wait-2', 'type']]);
    // The training profile keeps its recorded events, but no profile has the channels.
    expect(graphIssues(old, false)).toEqual([]);
    expect(graphIssues(graphOf(['agent', 'communicate']), false).map(({ field }) => field)).toContain('type');
    for (const length of [1, 2, 3, 4]) for (const sequence of sequences(length)) {
      const message = sequence.includes('communicate') || sequence.includes('awaitReply');
      const graph = graphOf(sequence, message ? { schemaVersion: 2, trigger: { kind: 'message', source: 'mattermost', connection: 'team', scope: 'room' } } : {});
      if (!workflowDocument.safeParse(graph).success) continue;
      const kept = sequence.filter(type => !['collect', 'wait', 'communicate', 'awaitReply'].includes(type));
      if (!kept.includes('agent')) { expect(kept).toEqual([]); continue; }
      expect(graphIssues(withoutRemovedSteps(graph, true))).toEqual([]);
    }
  });
  it('gives the agent of a process with letters no servers', () => {
    const served = (type: StepType[]) => {
      const graph = graphOf(type), agent = graph.nodes.find(node => node.type === 'agent')!;
      return replaceStep(graph, { ...agent, parameters: { ...parameters.agent, servers: ['docs'] } } as GraphNode);
    };
    expect(graphIssues(served(['agent']))).toEqual([]);
    expect(graphIssues(served(['letters', 'agent']))).toEqual([{ node: 'agent-1', field: 'servers', text: 'В процессе с «Письмами» агент работает без серверов MCP.' }]);
  });
  it('allows a whole https link in an instruction and explains the rest', () => {
    const issue = (prompt: string) => {
      const graph = templateGraph('blank', 'process'), node = graph.nodes[0]!;
      const next = replaceStep(graph, { ...node, parameters: { ...node.parameters, prompt } } as GraphNode), found = graphIssues(next);
      expect(workflowDocument.safeParse(cleanGraph(next)).success).toBe(!found.length);
      return found[0]?.text;
    };
    for (const text of ['https://portal.example.ru/a?b=1&c=2#part', 'См. (https://wiki.example.ru/x), потом https://a.example.ru.', 'HTTPS://PORTAL.EXAMPLE.RU/'])
      expect(issue(text)).toBeUndefined();
    const key = 'Похоже на ключ или пароль. Уберите его из текста.', address = 'Ссылка может быть только вида https://адрес, без имени и пароля.';
    for (const text of ['http://portal.example.ru', 'ftp://a.example.ru', 'xhttps://a.example.ru', 'https://', 'https:// a.example.ru', 'file:///etc', 'https://a.example.ru/https://b.example.ru',
      'https://a.example.ru\\b', 'javascript://a.example.ru']) expect([text, issue(text)]).toEqual([text, address]);
    for (const text of ['https://user:pass@a.example.ru', 'https://user@a.example.ru', 'https://a.example.ru/?token=abc', 'https://a.example.ru/?%74oken=abc', 'https://a.example.ru/?code=1',
      'password: qwerty']) expect([text, issue(text)]).toEqual([text, key]);
    expect(issue('Покажи {{ $json }}')).toContain('Уберите выражение');
    expect(issue('x'.repeat(2001))).toBe('Не больше 2000 символов.');
    // Names stay without links.
    const graph = templateGraph('blank', 'process');
    expect(workflowDocument.safeParse({ ...graph, name: 'https://portal.example.ru' }).success).toBe(false);
  });
});

it('describes every block and start, and offers nothing that no longer works', () => {
  expect(Object.keys(stepCatalog).toSorted()).toEqual(types.toSorted());
  // «Ваше решение» works only on the team stand, so it is neither offered nor gone.
  for (const type of types) expect(!stepCatalog[type].retired).toBe(type === 'approval' || (offeredSteps as readonly StepType[]).includes(type));
  for (const option of workflowTrigger.options) expect(triggerCatalog[option.shape.kind.value].title).toBeTruthy();
});

it('starts from a template or a copy that can be saved as it is', () => {
  for (const template of processTemplate.options) expect(graphIssues(templateGraph(template, 'process'))).toEqual([]);
  expect(templateGraph('day', 'process').trigger).toEqual({ kind: 'schedule', cron: '0 9 * * 1-5', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, catchUp: true });
  for (const source of ['apple', 'okno'] as const) {
    const copy = copyGraph(dailyMailGraph(source), 'mail-copy', 'Моя сводка');
    expect(copy).toMatchObject({ id: 'mail-copy', name: 'Моя сводка', memory: false, trigger: { kind: 'schedule', cron: '0 9 * * *' },
      nodes: [{ type: 'letters', parameters: { source, since: 'day' } }, { type: 'agent' }, { type: 'draft', parameters: { channel: 'memory' } }] });
    expect(mailSource(copy)).toBe(source);
    expect(mailSource(dailyMailGraph(source))).toBe(source);
  }
  const graph = summaryGraph('digest', 'billing', 'billing');
  expect(copyGraph(graph, 'digest-2', 'Копия')).toEqual({ ...graph, id: 'digest-2', name: 'Копия' });
  expect(mailSource(graph)).toBeUndefined();
});

it('duplicates a block right after itself under a free name, and refuses what may stand only once', () => {
  const graph = templateGraph('review', 'process');
  const first = duplicateStep(graph, 'author');
  if ('refused' in first) throw new Error(first.refused);
  const second = duplicateStep(first.graph, first.id);
  if ('refused' in second) throw new Error(second.refused);
  expect(second.graph.nodes.map(node => node.name)).toEqual(['Автор', 'Автор 2', 'Автор 3', 'Проверка', 'Результат']);
  expect(second.graph.nodes[2]!.parameters).toEqual(graph.nodes[0]!.parameters);
  expect(graphIssues(second.graph)).toEqual([]);
  // The id a renamed block keeps does not make a hole in the names.
  const renamed = { ...graph, nodes: graph.nodes.map((node, i) => i ? node : { ...node, id: 'agent-2' }) };
  expect(duplicateStep(renamed, 'agent-2')).toMatchObject({ graph: { nodes: [{ name: 'Автор' }, { name: 'Автор 2' }, {}, {}] } });
  expect(newStep(renamed, 'agent')).toMatchObject({ id: 'agent', name: 'Агент' });
  expect(duplicateStep(templateGraph('letters', 'mail'), 'letters')).toHaveProperty('refused');
});

it('adds a wait that names what is still missing, one field at a time', () => {
  let graph = templateGraph('review', 'process');
  const added = newStep(graph, 'wait');
  graph = insertStep(graph, added, 'author');
  const says = (patch: object) => graphIssues(replaceStep(graph, { ...added, parameters: { ...added.parameters, ...patch } } as GraphNode));
  expect(graphIssues(graph)).toEqual([{ node: 'wait', field: 'url', text: 'Нужен адрес целиком, например https://portal.example.ru/.' }]);
  const page = { kind: 'page', url: 'https://portal.example.ru/', login: false };
  expect(says({ subject: page })).toEqual([]);
  expect(says({ subject: page, rule: { kind: 'contains', text: '' } })).toEqual([{ node: 'wait', field: 'text', text: 'Допишите условие.' }]);
  const board = { kind: 'grafana', origin: 'https://grafana.example.ru', dashboard: 'shop', variables: {}, login: false };
  expect(says({ subject: board })).toEqual([{ node: 'wait', field: 'parameters', text: 'Выберите график на доске.' }]);
  expect(says({ subject: { ...board, panel: 2 } })).toEqual([]);
  expect(says({ subject: page, rule: { kind: 'status', fact: 'state', is: 'merged' } })[0]!.text).toBe('Условие не подходит тому, за чем следит блок.');
  expect(whyNot(graph, 'wait')).toBe('В процессе может быть одно «Ожидание».');
});

describe('text nobody can see', () => {
  const written = (prompt: string, name = 'Агент') => {
    const graph = templateGraph('blank', 'plan'), [agent] = graph.nodes;
    return relink(graph, [{ ...agent, name, parameters: { ...agent!.parameters, prompt } } as GraphNode]);
  };
  const saves = (graph: WorkflowDocument) => saveDraftInput.safeParse({ graph, expected: null }).success;
  it('is refused in a name, an instruction and a task, and the place is named', () => {
    const tags = [...'send all'].map(char => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join('');
    for (const hidden of ['\u202e', '\u200b', '\u200d', '\u2028', '\u2029', '\u034f', '\ufe0f', '\ufe0e', '\u{e0101}', '\u3164', '\ufeff', '\u00ad', tags]) {
      const text = 'Сводка за' + hidden + ' день', graph = written(text);
      expect([escape(hidden), saves(graph), saves(written('Сводка', text)), saves({ ...graph, name: text, nodes: written('Сводка').nodes })]).toEqual([escape(hidden), false, false, false]);
      expect(graphIssues(graph)).toEqual([{ node: graph.nodes[0]!.id, field: 'prompt', text: 'После «Сводка за» есть невидимый символ. Сотрите его.' }]);
      // What an earlier release saved still opens.
      expect(workflowDocument.safeParse(graph).success).toBe(true);
    }
    expect(graphIssues(written('\u200bСводка'))[0]!.text).toBe('Текст начинается с невидимого символа. Сотрите его.');
    const site = relink(written('Сводка'), [...written('Сводка').nodes, { id: 'site', name: 'Сайт', type: 'browser', position: [250, 0],
      parameters: { url: 'https://portal.example.ru/', task: 'Прочитай\u2060', signin: 'saved' } }]);
    expect([saves(site), graphIssues(site)[0]]).toEqual([false, expect.objectContaining({ node: 'site', field: 'task' })]);
  });
  it('is not an emoji, a line break or a tab', () => {
    for (const text of ['Готово ✅', 'Люблю ❤️ и 👩‍💻', 'Семья 👨‍👩‍👧, 👍🏽, 1️⃣, 🇷🇺, 🏳️‍🌈', 'Первое\n\tвторое']) expect([text, saves(written(text)), graphIssues(written(text))]).toEqual([text, true, []]);
    for (const text of ['❤️️', '👩‍', 'а‍б', '1️']) expect([text, saves(written(text))]).toEqual([text, false]);
  });
});

it('names every setting of a process that changed, and whether its agents remember', () => {
  const graph = templateGraph('blank', 'plan');
  expect(describeGraphChanges(graph, { ...graph, memory: false })).toEqual(['Память Codex → выключена']);
  expect(describeGraphChanges({ ...graph, memory: false }, { ...graph, memory: true })).toEqual(['Память Codex → включена']);
  expect(describeGraphChanges(graph, { ...graph, memory: true })).toEqual([]);
  expect(describeGraphChanges(graph, { ...graph, deployment: 'team' })).toEqual(['Работает → на сервере команды']);
  expect([graph, { ...graph, memory: false }, templateGraph('letters', 'mail'), { ...graph, deployment: 'team' as const }].map(usesMemory)).toEqual([true, false, false, false]);
});
