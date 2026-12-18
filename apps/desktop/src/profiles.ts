import {
  checkedText, scriptedSkill, parseMaterial, pinnedDirectory, profileContent, profilePath, saveProfile, sourceDigest, teamFingerprint,
  teamSnapshot, type LayerItem,
} from '@flow/config';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import {
  profileCard, profileDirectory, profileRow, sourceRef, workflowKey, type ProfileAction, type ProfileCard,
  type ProfileDocument, type ProfileRead, type ProfileRow, type ProfileSave, type SourceIssue,
} from '@flow/shared';
import type { Handlers } from './gateway';
import type { TeamPackages } from './team-packages';

type Candidate = { item: LayerItem; row: ProfileRow; details?: ProfileDocument; markdown?: string; saved?: string };
const backupContents = (item: LayerItem) => item.files.map(({ path, text, directory }) => ({ path, text, directory }));
function ref(row: ProfileRow) {
  return { path: row.path, revision: row.revision, digest: row.digest };
}

export function profileService(home: string, db: Storage, owner: (generation?: number) => string | undefined,
  teams: TeamPackages, redactor: Redactor, changed: () => void) {
  const pin = pinnedDirectory(home);
  const sensitive = redactor.containsSecret;
  let damagedSlot = false;
  function user(generation?: number) {
    const value = owner(generation);
    if (!value || db.runs.mode !== 'replay') throw new Error('No training session');
    return value;
  }
  function catalog(actor: string, project?: string) {
    const sources = teams.sources(actor, project);
    const items = sources.items.filter(item => item.info.kind === 'profile' || item.info.kind === 'skill');
    const errors: SourceIssue[] = [...sources.errors];
    // Keep the invalid override visible in the editor. Never return its raw
    // bytes. A valid lower layer must not silently grant capabilities.
    for (const issue of errors) {
      const result = /^(?:repo\/([a-z0-9-]+)\/)?(?:agents\/([a-z0-9-]+)\.md|skills\/([a-z0-9-]+))$/.exec(issue.path);
      const name = workflowKey.safeParse(result?.[2] ?? result?.[3]).data;
      if (!name || sensitive(name)) continue;
      const kind = result?.[2] ? 'profile' : 'skill';
      const key = result?.[1];
      const at = items.findIndex(item => item.info.kind === kind && item.info.name === name);
      if (!key && at !== -1 && items[at]?.info.origin.kind === 'repo') continue;
      if (at !== -1) items.splice(at, 1);
      let fingerprint = sourceDigest('unreadable');
      if (!key && kind === 'profile') {
        try { fingerprint = sourceDigest(checkedText(pin(), issue.path).text); } catch { /* Refuse unsafe edits. */ }
      }
      const origin = key ? { kind: 'repo' as const, key } : { kind: 'user' as const };
      items.push({ files: [], info: { path: issue.path, origin, name, digest: fingerprint, kind } });
    }

    // A whole unreadable directory can hide overrides of any name. Do not
    // activate a broader definition until the source is safe to enumerate.
    for (const issue of errors) {
      const area = /^(?:repo\/([a-z0-9-]+)\/)?(agents|skills)$/.exec(issue.path);
      if (!area) continue;
      const blocked = area[2] === 'agents' ? 'profile' : 'skill';
      for (const item of items) if (item.info.kind === blocked && (area[1] || item.info.origin.kind !== 'repo')) {
        item.files = [];
        item.info = { ...item.info, digest: sourceDigest('blocked/' + item.info.path) };
      }
    }
    const entries: Candidate[] = [];
    for (const kind of ['profile', 'skill'] as const) {
      const store = db.confirmations(actor, kind, project);
      const selected = items.filter(item => item.info.kind === kind);
      store.observe(selected.map(item => item.info));
      for (const item of selected) {
        const { origin, name, path } = item.info;
        const binding = store.read(path)!;
        const scripted = kind === 'skill' && scriptedSkill(item.files);
        let parsed: ReturnType<typeof profileContent> | undefined;
        try { parsed = profileContent(item); } catch { /* A broken profile cannot run or be confirmed. */ }
        const status = !parsed ? 'invalid' : origin.kind === 'built-in' ? 'builtin' :
          kind === 'skill' && !scripted ? 'plain' : binding.approved ? 'approved' : binding.revoked ? 'revoked' : 'pending';
        const hash = item.files.length ? teamFingerprint(backupContents(item)) : null;
        const canRestore = !project && origin.kind === 'user' && !!binding.saved && binding.saved !== hash;
        const note = !parsed ? 'Проверьте заголовок, модель и инструкции. Допустимы default, fast и detailed.' : undefined;
        if (note && !errors.some(issue => issue.path === path)) errors.push({ path, line: 1, retained: canRestore, message: note });
        const row = profileRow.parse({ ...binding.ref, name, origin, kind, scripted, status, canRestore, note });
        entries.push({ item, row, ...parsed, saved: binding.saved });
      }
    }
    const approved = new Set(entries.filter(item => item.row.kind === 'skill' &&
      ['approved', 'plain'].includes(item.row.status)).map(item => item.row.name));
    for (const entry of entries) if (entry.details?.kind === 'profile') {
      const unavailable = entry.details.skills.filter(name => !approved.has(name));
      if (unavailable.length) entry.row.note = 'Нет подтверждённого скилла · ' + unavailable.join(', ').slice(0, 250);
    }
    if (damagedSlot) errors.unshift({ path: 'state/codex/flow-threads', line: 1, retained: false,
      message: 'Обнаружены лишние или изменённые файлы треда. Они изолированы и сохранены для проверки.' });
    return { errors: errors.slice(0, 200), entries };
  }
  function selected(input: ProfileRead) {
    const actor = user(input.generation);
    const found = catalog(actor, input.project).entries.find(({ row }) =>
      row.path === input.ref.path && row.revision === input.ref.revision && row.digest === input.ref.digest);
    if (!found) throw new Error('Changed source');
    return { ...found, actor };
  }
  function read(input: ProfileRead): ProfileCard {
    const { item, row, details, markdown } = selected(input);
    const files = details ? item.files.filter(file => file.path !== profilePath(row.kind, row.name))
      .map(({ path, text, directory }) => ({ path, text, directory, digest: sourceDigest(text) })) : [];
    return profileCard.parse({ row, details, markdown, files });
  }
  function save(input: ProfileSave) {
    if (input.project || sensitive(input.markdown) || sensitive(input.name)) throw new Error('Invalid user file');
    const { generation, name, kind, expected } = input;
    const actor = user(generation);
    const check = () => {
      if (actor !== user(generation)) throw new Error('Changed user');
      const entry = catalog(actor).entries.find(item => item.row.name === name && item.row.kind === kind);
      if (expected ? !entry || expected.path !== entry.row.path || expected.digest !== entry.row.digest ||
          expected.revision !== entry.row.revision : !!entry) throw new Error('Edit conflict');
      return entry;
    };
    const previous = check();
    const old = previous?.row.origin.kind === 'user' ? previous.item.files.find(item => item.path === profilePath(kind, name)) : undefined;
    const fingerprint = old ? sourceDigest(old.text) : previous?.row.origin.kind === 'user' && kind === 'profile' ?
      previous.item.info.digest : null;
    saveProfile(pin(), input, fingerprint, sensitive, check);
    changed();
    const row = catalog(actor).entries.find(item => item.row.name === name && item.row.kind === kind)?.row;
    if (!row || row.origin.kind !== 'user' || row.status === 'invalid') throw new Error('Profile changed during save');
    return row;
  }
  function decide(input: ProfileAction) {
    const { item, row, actor, saved } = selected(input);
    if (input.action === 'restore') {
      if (!row.canRestore || !saved || input.project) throw new Error('No checked copy');
      const files = teamSnapshot(pin(), saved);
      const prior = parseMaterial({ kind: 'user' }, files, sensitive);
      if (prior.info.path !== row.path || prior.info.kind !== 'profile') throw new Error('Wrong backup');
      return save({ generation: input.generation, kind: 'profile', name: row.name, expected: ref(row), markdown: profileContent(prior).markdown });
    }
    if (!['pending', 'approved', 'revoked'].includes(row.status) ||
        input.action === 'approve' && row.status === 'approved' || input.action === 'revoke' && row.status === 'revoked')
      throw new Error('Decision unavailable');
    let backup: string | undefined;
    if (row.kind === 'profile' && row.origin.kind === 'user' && !input.project && input.action === 'approve') {
      const files = backupContents(item);
      backup = teamFingerprint(files);
      teamSnapshot(pin(), backup, files);
    }
    selected(input);
    db.confirmations(actor, row.kind, input.project).decide(sourceRef.parse(input.ref), input.action, undefined, backup);
    changed();
    return catalog(actor, input.project).entries.find(entry => entry.row.path === row.path)!.row;
  }
  const handlers: Handlers = {
    'profiles.list': ({ generation, project }) => {
      const { entries, errors } = catalog(user(generation), project);
      return profileDirectory.parse({ errors, rows: entries.map(entry => entry.row) });
    },
    'profiles.get': read,
    'profiles.save': save,
    'profiles.review': decide,
  };
  return { handlers, catalog, read, save, decide, user, damaged: () => { damagedSlot = true; } };
}
export type ProfileService = ReturnType<typeof profileService>;
