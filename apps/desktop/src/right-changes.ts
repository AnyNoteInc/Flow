import type { AccessSettings } from '@flow/db';

const roles: Record<string, string> = { chat: 'Чат', assistant: 'Помощник процесса', analyst: 'Аналитик', developer: 'Разработчик', reviewer: 'Ревьюер' };
const rules: Record<string, string> = { allow: 'разрешено', ask: 'спрашивать', deny: 'запрещено' };
const word = (policy?: string) => '«' + (policy ? rules[policy] ?? policy : 'по умолчанию') + '»';
function subject(scope: string, target: string) {
  const [peer, server, role] = scope.split(':');
  const who = peer !== 'peer' ? roles[scope] ?? scope : role === 'domain' ? 'Сервер ' + server : roles[role!] + ' · сервер ' + server;
  return who + ' · ' + (target === '*' ? 'все инструменты' : target);
}
/** The pairs of two lists by key: what was and what is. */
function pairs<T>(before: T[], now: T[], key: (item: T) => string): [T | undefined, T | undefined][] {
  const old = new Map(before.map(item => [key(item), item])), next = new Map(now.map(item => [key(item), item]));
  return [...new Set([...old.keys(), ...next.keys()])].sort().map(name => [old.get(name), next.get(name)]);
}

/** S8-11: which settings changed since the person approved the version, one line each, for the card that asks again. */
export function rightChanges(before: AccessSettings, now: AccessSettings): string[] {
  const lines = pairs(before.policies, now.policies, rule => rule.scope + '\n' + rule.target).flatMap(([was, is]) =>
    was?.policy === is?.policy ? [] : [subject((is ?? was)!.scope, (is ?? was)!.target) + ': было ' + word(was?.policy) + ', стало ' + word(is?.policy)]);
  if (JSON.stringify(before.schedules) !== JSON.stringify(now.schedules)) lines.push('Расписание запуска изменилось');
  for (const [was, is] of pairs(before.repos, now.repos, repo => repo.id)) {
    const name = 'Репозиторий ' + (is ?? was)!.id;
    if (!was || !is) { lines.push(name + (is ? ' подключён к процессу' : ' отключён от процесса')); continue; }
    if (was.enabled !== is.enabled) lines.push(name + (is.enabled ? ' включён' : ' выключен'));
    if (was.perimeter !== is.perimeter) lines.push(name + (is.perimeter ? ': код не покидает периметр' : ': код можно передавать в Codex'));
    if (was.remote !== is.remote) lines.push(name + ': другой адрес');
    if (was.default_branch !== is.default_branch) lines.push(name + ' · основная ветка: ' + is.default_branch);
    if (was.agents.join() !== is.agents.join()) lines.push(name + ' · агенты: ' + (is.agents.map(role => roles[role]).join(', ') || 'нет'));
  }
  const shown = lines.length > 20 ? [...lines.slice(0, 19), 'И ещё изменений — ' + (lines.length - 19)] : lines;
  return shown.map(line => line.slice(0, 240));
}
