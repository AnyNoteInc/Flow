import { communicationDirectory } from '@flow/integrations';
import { isDeepStrictEqual } from 'node:util';
import { sourceDigest } from '@flow/config';
import type { Storage } from '@flow/db';
import {
  policyKey, projectFromTransfer, routeRule, sourceKind, type ImportChange,
  type ImportGroup, type InternalTool, type PortableSettings, type ToolPolicy, type ToolRole,
} from '@flow/shared';
import { firstDate } from './schedules';
import { localProject } from './access';
import { validTarget } from './repositories';
import type { ExternalTools } from './tool-access';

export interface ImportEnvironment {
  declarations: ReturnType<ExternalTools['declarations']>;
  toolChoices(role: ToolRole, name: InternalTool): ToolPolicy[];
  workflow(id: string): boolean;
}

const captions: Record<string, string> = {
  theme: 'Тема', language: 'Язык', notifications: 'Уведомления', launchAtLogin: 'Запуск при входе', tray: 'Работа в трее',
  layout: 'Панель навигации', shortcuts: 'Сочетания клавиш', jump: 'Быстрый переход', inbox: 'Входящие', slots: 'Слоты',
  presets: 'Профили', analyst: 'Аналитик', developer: 'Разработчик', reviewer: 'Ревьюер', model: 'Модель',
  effort: 'Усилие рассуждения', instruction: 'Инструкция', memoryEnabled: 'Память чатов', memoryMinRemaining: 'Запас лимита',
  automatic: 'Автопринятие', budget: 'Лимит контекста', cleanup: 'Уборка', weekday: 'День недели', hour: 'Час',
  watchLimits: 'Лимиты', days: 'Дни', minutes: 'Интервал в минутах', maximum: 'Количество', semantic: 'Проверка моделью',
  location: 'Расположение', logLevel: 'Уровень журнала', logRetentionDays: 'Хранение журналов в днях',
  runRetentionDays: 'Хранение истории в днях', updateChannel: 'Какие версии предлагать', updateCheck: 'Проверка новых версий',
  updateDownload: 'Скачивание заранее', browser: 'Работа агента в программах',
  remote: 'Адрес', default_branch: 'Ветка', source: 'Источник', enabled: 'Включено', perimeter: 'Код внутри периметра',
  setup: 'Установка', test: 'Тесты', agents: 'Агенты', workflows: 'Процессы', links: 'Связи',
  sentry_project: 'Проект Sentry', jira_project: 'Проект Jira', mattermost_channel: 'Канал Mattermost',
  permitted: 'Домен разрешён', reference: 'Ссылка на секрет', workflowId: 'Процесс', eventType: 'Событие',
  project: 'Проект', state: 'Статус', minimum: 'Минимальный уровень', priority: 'Приоритет', windowMinutes: 'Окно в минутах',
};
const values: Record<string, string> = {
  true: 'Да', false: 'Нет', allow: 'Разрешить', ask: 'Спрашивать', deny: 'Запретить', dark: 'Тёмная',
  light: 'Светлая', system: 'Системная', auto: 'Автоматически', expanded: 'Развёрнутая', compact: 'Компактная',
  pilot: 'Пробные и основные', stable: 'Только основные', clone: 'Клон', local: 'Локальная копия', direct: 'Напрямую', workflow: 'Процессы', agent: 'Роли', repo: 'Репозитории',
};
function display(value: unknown): string {
  if (value === undefined || value === '') return '—';
  if (typeof value === 'string' && value.startsWith('${secret:')) return 'Ссылка · ' + value.slice(9, -1);
  if (Array.isArray(value)) return value.length ? value.map(display).join(', ') : 'Нет';
  return Object.hasOwn(values, String(value)) ? values[String(value)]! : String(value);
}
const simple = ['general', 'codex', 'memory', 'processes', 'watches', 'data', 'updates'] as const;

// A plan is calculated twice in the main process. None of these closures
// or the settings they hold are reconstructed from renderer-supplied data.
export function planImport(db: Storage, owner: string, before: PortableSettings, value: PortableSettings, env: ImportEnvironment) {
  const changes: ImportChange[] = [];
  const ruleIds: string[] = [];
  const warnings = new Set<string>();
  const steps: (() => void)[] = [];
  function add(group: ImportGroup, label: string, from: unknown, to: unknown, attention: ImportChange['attention'] = 'normal') {
    if (!isDeepStrictEqual(from, to)) changes.push({ group, label, before: display(from), after: display(to), attention });
  }
  function compare(group: ImportGroup, prefix: string, left: object, right: object) {
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const a = (left as Record<string, unknown>)[key];
      const b = (right as Record<string, unknown>)[key];
      if (isDeepStrictEqual(a, b)) continue;
      const label = [prefix, captions[key] ?? key].filter(Boolean).join(' · ');
      if (b && typeof b === 'object' && !Array.isArray(b)) compare(group, label, (a ?? {}) as object, b);
      else if (a && typeof a === 'object' && !Array.isArray(a)) compare(group, label, a, {});
      else add(group, label, a, b, key === 'perimeter' ? 'perimeter' :
        ['automatic', 'memoryEnabled', 'enabled', 'agents', 'workflows', 'permitted', 'reference', 'inbox'].includes(key) ? 'access' : 'normal');
    }
  }
  for (const group of simple) {
    // What the file does not name stays as it is.
    const next = { ...before[group], ...value[group] };
    if (isDeepStrictEqual(before[group], next)) continue;
    compare(group, '', before[group], next);
    if (group === 'processes') {
      const index = db.memory(owner);
      const { revision } = index.preferences();
      steps.push(() => index.configure(value.processes, revision));
    } else {
      // Validate against the same patch contract as settings.set in the DB.
      switch (group) {
        case 'general': steps.push(() => db.setSettings(group, value.general)); break;
        case 'codex': steps.push(() => db.setSettings(group, value.codex)); break;
        case 'memory': steps.push(() => db.setSettings(group, value.memory)); break;
        case 'data': steps.push(() => db.setSettings(group, value.data)); break;
        case 'watches': steps.push(() => db.setSettings(group, value.watches)); break;
        case 'updates': steps.push(() => db.setSettings(group, value.updates)); break;
      }
    }
  }
  for (const requested of value.communications ?? []) {
    const profile = communicationDirectory.find(p => p.channel === requested.channel && p.purpose === requested.purpose);
    if (!profile) throw new Error('Unknown profile');
    const { channel,connection } = profile;
    if (db.comms(owner).registered(profile)) continue;
    const label = profile.purpose === 'notices' ? 'Бот Mattermost' :
      { mail:'Почта',mattermost:'Mattermost',telegram:'Telegram' }[channel];
    warnings.add('Для подключения канала «' + label + '» потребуется отдельное разрешение.');
    add('connections',label,'Не настроено','Шаблон без доступа','access');
    steps.push(() => db.comms(owner).suggest({ channel,connection }));
  }
  for (const source of sourceKind.options) {
    const old = before.connections[source], requested = value.connections[source];
    const needsCredential = !!requested.reference && requested.reference !== old.reference;
    const enabling = requested.enabled && (!old.enabled || (requested.permitted && !old.permitted));
    const item = needsCredential || enabling ? { ...requested, enabled: false } : requested;
    if (requested.reference) warnings.add('Для ' + source + ' потребуется заново указать секрет на другом устройстве.');
    if (requested.enabled && !item.enabled) warnings.add(source + ' останется выключенным до проверки подключения.');
    if (isDeepStrictEqual(old, item)) continue;
    compare('connections', source, old, item);
    if (old.permitted !== item.permitted)
      steps.push(() => db.access.change({ kind: 'domain', epoch: db.access.epoch(), source, enabled: item.permitted }, localProject));
    if (old.minutes !== item.minutes || old.enabled !== item.enabled || old.reference !== item.reference)
      steps.push(() => db.access.change({ kind: 'source', epoch: db.access.epoch(),
        connection: { source, minutes: item.minutes, enabled: item.enabled, useReference: !!item.reference } }, localProject));
  }
  if (value.permissions.browser !== before.permissions.browser) {
    add('permissions', captions.browser!, before.permissions.browser, value.permissions.browser, 'access');
    steps.push(() => db.access.change({ kind: 'application', epoch: db.access.epoch(), enabled: value.permissions.browser === 'ask' }, localProject));
  }
  for (const { role, name, policy } of value.permissions.tools) {
    const old = db.permissions.policy(role, name);
    if (old === policy) continue;
    if (!env.toolChoices(role, name).includes(policy)) {
      warnings.add('Пропущено недоступное право · ' + role + ' · ' + name);
      continue;
    }
    add('permissions', role + ' · ' + name, old ?? 'По умолчанию', policy, 'access');
    steps.push(() => db.permissions.set(role, name, policy));
  }
  const domains = new Map<string, 'ask' | 'deny'>();
  for (const row of value.permissions.external) {
    const key = policyKey(row);
    const peer = env.declarations.find(item => policyKey(item) === key);
    if (!peer) {
      warnings.add('Нет соответствующего источника MCP · ' + row.endpoint + ' · ' + row.name + '. После добавления повторите импорт.');
      continue;
    }
    if (row.domain) {
      const domain = domains.get(row.endpoint);
      if (domain && domain !== row.domain) throw new Error('Inconsistent domain policies');
      domains.set(row.endpoint, row.domain);
    }
    const { role, name, path } = peer;
    const old = db.toolActions.policy(owner, name, role, path);
    const policy = row.policy;
    if (!policy || old === policy || old === 'deny') continue;
    const origin = 'key' in peer.origin ? peer.origin.key : 'Профиль';
    add('permissions', [origin, role, name].join(' · '), old ?? 'По умолчанию', policy, 'access');
    steps.push(() => db.toolActions.set(owner, db.access.epoch(), name, policy, role, path));
  }
  for (const [endpoint, policy] of domains) {
    const old = db.toolActions.policy(owner, endpoint);
    if (old === 'deny' || old === policy) continue;
    add('permissions', endpoint, old ?? 'По умолчанию', policy, 'access');
    steps.push(() => db.toolActions.set(owner, db.access.epoch(), endpoint, policy));
  }
  const training = db.runs.mode === 'replay';
  if (!training && Object.keys(value.repos).length) warnings.add('Репозитории в файле пропущены. Добавьте их папки на этом компьютере в разделе «Репозитории».');
  for (const [id, project] of training ? Object.entries(value.repos) : []) {
    const previous = before.repos[id];
    if (id === localProject.id) {
      if (!previous || !isDeepStrictEqual({ ...previous, enabled: project.enabled }, project)) throw new Error('Unexpected built-in project');
      if (project.enabled !== previous.enabled) {
        add('repos', id + ' · Доступ', previous.enabled, project.enabled, 'access');
        steps.push(() => db.access.change({ kind: 'repo', epoch: db.access.epoch(), enabled: project.enabled }, localProject));
      }
      continue;
    }
    const item = projectFromTransfer(id, project);
    if (!validTarget(item)) throw new Error('Unknown project or command');
    const missing = project.workflows.filter(name => name !== 'sentry-fix' && !env.workflow(name));
    if (missing.length) {
      warnings.add('Проект ' + id + ' пропущен. Сначала проверьте и опубликуйте процессы ' + missing.join(', ') + '.');
      continue;
    }
    if (isDeepStrictEqual(previous, project)) continue;
    const expected = db.repos.get(id)?.revision ?? null;
    compare('repos', id, previous ?? {}, project);
    steps.push(() => db.repos.save(item, expected, db.access.epoch()));
  }
  for (const { requires_filter, ...item } of value.rules) {
    const old = db.routing.get(item.id);
    if (requires_filter || old?.contains) {
      warnings.add('Правило ' + item.id + ' пропущено. Текстовый фильтр задаётся на каждом устройстве.');
      continue;
    }
    if (training && item.workflowId === 'sentry-fix' ? item.project !== 'billing' : !env.workflow(item.workflowId)) {
      warnings.add('Правилу ' + item.id + ' нужен доступный процесс ' + item.workflowId + '. Правило пропущено.');
      continue;
    }
    const original = before.rules.find(row => row.id === item.id);
    if (original && isDeepStrictEqual(original, { ...item, requires_filter })) continue;
    // A changed trigger is never armed by importing settings.
    if (item.enabled) warnings.add('Изменённое правило ' + item.id + ' будет выключено до проверки.');
    const updated = routeRule.parse({ ...item, enabled: false, revision: old?.revision ?? 0 });
    const fields = { ...item, enabled: false };
    compare('rules', item.id, original ? { ...original, requires_filter: undefined } : {}, fields);
    if (!original || !isDeepStrictEqual(original, { ...fields, requires_filter: false })) {
      ruleIds.push(updated.id);
      steps.push(() => db.routing.save(updated));
    }
  }
  for (const item of value.schedules) {
    firstDate(item.trigger);
    const plan = db.schedules.get(item.workflowId);
    if (!plan || !isDeepStrictEqual(item.trigger, plan.trigger) || (item.enabled && !plan.enabled)) {
      warnings.add('Расписание ' + item.workflowId + ' · ' + item.trigger.cron + ' · ' + item.trigger.timeZone +
        ' требует локального одобрения версии или включения. Запуск не назначен.');
      continue;
    }
    if (!item.enabled && plan.enabled) {
      add('schedules', item.workflowId, 'Включено', 'Приостановлено', 'access');
      steps.push(() => db.schedules.control({ workflowId: plan.workflowId, activation: plan.activation, control: plan.control, enabled: false }, null));
    }
  }
  const groups = [...new Set(changes.map(row => row.group))];
  const identity = sourceDigest(JSON.stringify([before, changes, [...warnings], env.declarations, db.settingsRevision(), db.access.epoch(),
    db.memory(owner).preferences().revision, db.routing.list().map(row => [row.id, row.revision]),
    db.repos.list().map(row => [row.id, row.revision]), db.schedules.list().map(row => [row.workflowId, row.activation, row.control])]));
  return { changes, warnings: [...warnings], groups, ruleIds, identity, commit(digest: string) {
    if (!groups.length || !steps.length) throw new Error('Nothing to import');
    db.applyImport(digest, () => { for (const step of steps) step(); });
  } };
}
