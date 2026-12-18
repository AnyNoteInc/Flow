import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  builtinProfiles, layerFromFiles, listFolder, pinnedDirectory, readLayer, readServerSources, resolveLayers, teamFingerprint,
  teamSnapshot, type Layer, type LayerItem,
} from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { teamList, teamView, workflowKey, type SourceIssue, type TeamFile, type TeamView, type VersionedWorkflow,
  type WorkflowDocument } from '@flow/shared';
import { checkedRoot } from './project-workspaces';
import type { Handlers } from './gateway';

function differences(old: TeamFile[], next: TeamFile[]): TeamView['differences'] {
  const changes: TeamView['differences'] = [];
  const prior = new Map(old.map(file => [file.path, file]));
  for (const file of next) {
    const before = prior.get(file.path);
    if (!isDeepStrictEqual(file, before)) changes.push({ path: file.path, change: before ? 'changed' : 'added' });
    prior.delete(file.path);
  }
  for (const path of prior.keys()) changes.push({ path, change: 'removed' });
  return changes;
}

export function teamPackages(home: string, db: Storage, owner: (generation?: number) => string | undefined,
  redactor: Redactor, changed: () => void, save: (graph: WorkflowDocument) => VersionedWorkflow) {
  const pin = pinnedDirectory(home);
  const sensitive = redactor.containsSecret;
  function current(generation?: number) {
    const user = owner(generation);
    if (db.runs.mode !== 'replay' || !user) throw new Error('No local session');
    return user;
  }
  function projectLayer(project: string): Layer {
    const repo = db.repos.get(workflowKey.parse(project));
    const root = repo && checkedRoot(home, db, repo);
    if (!root) throw new Error('Unavailable project');
    return readLayer(join(root.root, '.flow'), { kind: 'repo', key: project }, sensitive);
  }
  function collect(actor: string) {
    if (actor !== current()) throw new Error('Changed account');
    const root = pin();
    const packages = db.packages(actor);
    const input = new Map<string, { name: string; digest: string; files: TeamFile[]; items: LayerItem[] }>();
    const errors: SourceIssue[] = [];
    const entries: LayerItem[] = [], teams: TeamView[] = [];
    const folder = join(root, 'packages');
    let names: string[] = [];
    let readable = true;
    const unavailable = new Set<string>();
    try { names = listFolder(folder, 24); }
    catch { readable = false; errors.push({ path: 'packages', line: 1, retained: false, message: 'Проверьте папку наборов. Допускается до 24 наборов.' }); }
    for (const name of names) {
      if (!workflowKey.safeParse(name).success || sensitive(name)) {
        errors.push({ path: 'packages', line: 1, retained: false, message: 'Неверное имя набора.' });
        continue;
      }
      try {
        const layer = readLayer(join(folder, name), { kind: 'team', key: name }, sensitive);
        if (layer.errors.length) { errors.push(...layer.errors); continue; }
        const files = layer.items.flatMap(item => item.files);
        input.set(name, { name, digest: teamFingerprint(files), files, items: layer.items });
      } catch {
        unavailable.add(name);
        errors.push({ path: 'packages/' + name, line: 1, retained: false, message: 'Не удалось проверить набор. Доступ закрыт.' });
      }
    }
    const states = readable ? packages.observe([...input.values()], new Set(names.filter(name => !input.has(name)))) : packages.all();
    for (const state of states) {
      const { name, selected, ...metadata } = state;
      if (sensitive(name)) continue;
      const candidate = input.get(name);
      let damaged = !candidate;
      let old: TeamFile[] = [];
      try {
        if (state.active && readable && !unavailable.has(name)) {
          const origin = { kind: 'team' as const, key: name };
          old = teamSnapshot(root, state.active);
          entries.push(...layerFromFiles(origin, old, sensitive, state.active + '/' + selected));
          if (!candidate) for (const row of errors) if (row.path.startsWith('packages/' + name + '/')) row.retained = true;
        }
      } catch {
        damaged = true;
        errors.push({ path: 'packages/' + name, line: 1, retained: false, message: 'Повреждена рабочая копия набора. Отзовите доступ и подтвердите заново.' });
      }
      if (damaged) old = [];
      teams.push(teamView.parse({ name, ...metadata, damaged, differences: candidate ? differences(old, candidate.files) : [],
        items: candidate?.items.map(item => item.info) ?? [] }));
    }
    return { teams, errors, entries, input };
  }
  function sources(actor: string, project?: string) {
    const found = collect(actor);
    const local = readLayer(pin(), { kind: 'user' }, sensitive);
    const users = readServerSources(pin(), sensitive);
    for (const entry of users.entries) {
      if (!workflowKey.safeParse(entry.name).success || sensitive(entry.name)) continue;
      local.items.push({ files: [], server: entry, info: { name: entry.name, path: entry.path, kind: 'server',
        origin: { kind: 'user' }, digest: entry.fingerprint } });
    }
    local.errors.push(...users.errors);
    const repo = project ? projectLayer(project) : { items: [], errors: [] };
    const result = resolveLayers([...builtinProfiles(), ...found.entries, ...local.items, ...repo.items], project);
    return { items: result.items, teams: found.teams,
      errors: [...found.errors, ...local.errors, ...repo.errors, ...result.errors] };
  }
  function view(actor: string, project?: string) {
    const { items, teams, errors } = sources(actor, project);
    return teamList.parse({ teams, errors: errors.slice(0, 200), selected: items.map(item => item.info) });
  }
  function servers(actor: string) {
    const { entries, errors } = collect(actor);
    const result = resolveLayers(entries.filter(row => row.server));
    const items = [...result.items];
    for (const repo of db.repos.list()) {
      if (!checkedRoot(home, db, repo)) continue;
      try {
        const layer = projectLayer(repo.id);
        items.push(...layer.items.filter(row => row.server));
        errors.push(...layer.errors);
      } catch { /* An invalid project has no tools. */ }
    }
    return { entries: items.flatMap(item => item.server ?? []), errors: [...errors, ...result.errors] };
  }
  function draft(item: LayerItem) {
    if (!item.workflow || !['team', 'repo'].includes(item.info.origin.kind) || db.graphs.applied(item.info.name) ||
        db.graphs.latest(item.info.name)) throw new Error('Existing or invalid workflow');
    return save(item.workflow);
  }
  const handlers: Handlers = {
    'packages.list': ({ generation, project }) => view(current(generation), project),
    'packages.decide': input => {
      const actor = current(input.generation);
      const found = collect(actor);
      const row = found.teams.find(team => team.name === input.name);
      if (!row || row.digest !== input.digest || row.revision !== input.revision) throw new Error('Stale package');
      if (row.damaged && !['revoke', 'rollback'].includes(input.decision)) throw new Error('Damaged package');
      if (input.decision === 'approve') teamSnapshot(pin(), row.digest, found.input.get(input.name)!.files);
      if (input.decision === 'rollback' && row.previous) {
        layerFromFiles({ kind: 'team', key: input.name }, teamSnapshot(pin(), row.previous), sensitive, row.previous);
      }
      db.packages(actor).decide(input);
      try {
        if (input.decision === 'approve' || input.decision === 'rollback') {
          const additions = sources(actor).items.filter(item => item.workflow && item.info.origin.kind === 'team' &&
            item.info.origin.key === input.name && !db.graphs.applied(item.info.name) && !db.graphs.latest(item.info.name));
          for (const item of additions) {
            try { draft(item); } catch { /* Inspect the source and retry as a draft. Never replace user files. */ }
          }
        }
        return view(actor);
      } finally { changed(); }
    },
    'packages.draft': ({ generation, project, item }) => {
      const entry = sources(current(generation), project).items.find(row => isDeepStrictEqual(row.info, item));
      if (!entry) throw new Error('Source changed');
      return draft(entry);
    },
  };
  return { handlers, sources, servers, collect, view };
}
export type TeamPackages = ReturnType<typeof teamPackages>;
