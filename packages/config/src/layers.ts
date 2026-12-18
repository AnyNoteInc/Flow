import { closeSync, constants, fsyncSync, lstatSync, openSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  agentHeader, agentRoles, secretRef, digest, externalServerName, material, serverFile, skillHeader, sourceKey, teamFiles, workflowDocument, workflowKey,
  type Material, type SourceIssue, type SourceOrigin, type TeamFile, type WorkflowDocument,
} from '@flow/shared';
import { activeWrites } from './profile-writes.js';
import { errorLine, parseFile } from './parser.js';
import { checkedText, sourceDigest, type ServerSource } from './server-sources.js';

export type LayerItem = {
  info: Material; files: TeamFile[]; workflow?: WorkflowDocument; server?: ServerSource;
};
export type Layer = { items: LayerItem[]; errors: SourceIssue[] };
const areas = ['agents', 'skills', 'workflows', 'mcp'];
const sort = (a: string, b: string) => a < b ? -1 : a === b ? 0 : 1;

export function checkedFolder(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error('Directory not trusted');
  return path;
}
export function listFolder(path: string, max = 128) {
  checkedFolder(path);
  const children = readdirSync(path).filter(name => name !== '.DS_Store' && !activeWrites.has(join(path, name))).sort(sort);
  if (children.length > max) throw new Error('Directory exceeds limit');
  return children;
}

export function layerPath(origin: SourceOrigin, relative: string) {
  const base = origin.kind === 'team' ? 'packages/' + origin.key + '/' : origin.kind === 'repo' ?
    'repo/' + origin.key + '/' : origin.kind === 'built-in' ? 'defaults/' : '';
  return sourceKey.parse(base + relative);
}

export function readMaterial(root: string, path: string): TeamFile[] {
  const files: TeamFile[] = [];
  let bytes = 0;
  function visit(relative: string, depth: number) {
    if (depth > 5 || files.length >= 128) throw new Error('Material exceeds limit');
    const name = join(root, sourceKey.parse(relative));
    const stat = lstatSync(name);
    const directory = stat.isDirectory();
    if (directory) {
      if (!relative.startsWith('skills/')) throw new Error('Unexpected directory');
      files.push({ path: relative, text: '', directory, fingerprint: sourceDigest(JSON.stringify([stat.dev, stat.ino, stat.birthtimeMs])) });
      for (const child of listFolder(name)) visit(relative + '/' + child, depth + 1);
    } else {
      const { text, fingerprint } = checkedText(root, relative);
      bytes += Buffer.byteLength(text);
      if (bytes > 524288) throw new Error('Material exceeds limit');
      files.push({ path: relative, text, directory, fingerprint, executable: !!(stat.mode & 0o111) });
    }
  }
  visit(path, 0);
  return teamFiles.parse(files);
}

function sensitiveFields(value: unknown, sensitive: (value: string) => boolean): boolean {
  if (typeof value === 'string') return sensitive(secretRef.safeParse(value).success ? value.slice(9, -1) : value);
  return !!value && typeof value === 'object' && Object.entries(value)
    .some(([key, field]) => sensitive(key) || sensitiveFields(field, sensitive));
}

// Only strip complete assignments to syntactically valid references. The
// parsed values, including decoded escapes, receive a second check below.
function scrubReferences(value: string) {
  return value.replace(/[\w.-]+[ \t]*=[ \t]*(["'])\$\{secret:[\p{L}\p{N}_.-]+\}\1/gu, 'reference');
}

export function scriptedSkill(files: TeamFile[]) {
  return files.some(file => file.path.split('/').slice(2).some(name => name.toLowerCase() === 'scripts') ||
    !file.directory && (!!file.executable || file.text.trimStart().startsWith('#!') || !/\.(md|txt|csv|json|ya?ml)$/i.test(file.path)));
}

export function parseMaterial(origin: SourceOrigin, files: TeamFile[], sensitive: (value: string) => boolean, version = ''): LayerItem {
  const first = files[0]!;
  const [area, file] = first.path.split('/');
  if (!file || files.some(entry => sensitive(entry.path) || /[\0\u202a-\u202e\u2066-\u2069]/u.test(entry.text) ||
    sensitive(area === 'mcp' ? scrubReferences(entry.text) : entry.text)))
    throw new Error('Invalid material');
  const path = layerPath(origin, first.path);
  const hash = sourceDigest(JSON.stringify([origin, version, files]));
  const info = (kind: Material['kind'], name: string) => material.parse({ kind, name, path, digest: hash, origin });
  if (area === 'skills') {
    const name = workflowKey.parse(file);
    const root = 'skills/' + name;
    if (!first.directory || first.path !== root || files.slice(1).some(entry => !entry.path.startsWith(root + '/') ||
        !/^(?:SKILL\.md|(?:scripts|references|assets)(?:\/.*)?)$/i.test(entry.path.slice(root.length + 1))))
      throw new Error('Invalid skill structure');
    const source = files.find(entry => entry.path === root + '/SKILL.md' && !entry.directory);
    if (!source) throw new Error('No instructions');
    const data = parseFile(source.path, source.text);
    if (sensitiveFields(data, sensitive) || typeof data !== 'object' || !('header' in data) || skillHeader.parse(data.header).name !== name)
      throw new Error('Wrong skill name');
    return { info: info('skill', name), files };
  }
  if (files.length !== 1 || first.directory || first.path !== area + '/' + file) throw new Error('Expected one file');
  const raw = parseFile(first.path, first.text);
  if (sensitiveFields(raw, sensitive)) throw new Error('Sensitive declaration');
  if (area === 'agents' && typeof raw === 'object' && 'header' in raw) {
    const { name } = agentHeader.parse(raw.header);
    if (file !== name + '.md') throw new Error('Wrong profile name');
    return { info: info('profile', name), files };
  }
  if (area === 'mcp' && file.endsWith('.toml')) {
    const [key, value] = Object.entries(serverFile.parse(raw).mcp_servers)[0]!;
    const name = externalServerName.parse(key);
    if (origin.kind === 'repo' && value.flow?.projects?.some(project => project !== origin.key))
      throw new Error('Unrelated repository');
    return { info: info('server', name), files, server: { value, origin, name, path, fingerprint: hash } };
  }
  if (area === 'workflows' && file.endsWith('.json')) {
    const workflow = workflowDocument.parse(raw);
    if (workflow.id === 'mail-digest' || (origin.kind === 'repo' && workflow.project !== origin.key) ||
        file !== workflow.id + '.json' && (origin.kind !== 'user' || file !== workflow.id + '.draft.json'))
      throw new Error('Invalid workflow scope');
    return { info: info('workflow', workflow.id), workflow, files };
  }
  throw new Error('Unknown material');
}

export function layerFromFiles(origin: SourceOrigin, files: TeamFile[], sensitive: (value: string) => boolean, version: string) {
  const groups = new Map<string, TeamFile[]>();
  for (const file of teamFiles.parse(files)) {
    const key = file.path.split('/').slice(0, 2).join('/');
    const values = groups.get(key) ?? [];
    values.push(file);
    groups.set(key, values);
  }
  return [...groups.values()].map(group => parseMaterial(origin, group, sensitive, version));
}

export function readLayer(root: string, origin: SourceOrigin, sensitive: (text: string) => boolean): Layer {
  const items: LayerItem[] = [];
  const errors: SourceIssue[] = [];
  const issue = (relative: string, error?: unknown) => {
    const parsed = sourceKey.safeParse(relative);
    const path = layerPath(origin, parsed.success && !sensitive(relative) && relative.length <= 128 ? relative : 'files');
    errors.push({ path, retained: false, line: errorLine(error) ?? 1, message: 'Проверьте имя, содержимое и тип файла.' });
  };
  const user = origin.kind === 'user';
  if (!user) for (const name of listFolder(root)) {
    if (areas.includes(name) || name === '.git' || name === 'README.md' || origin.kind === 'repo' && name === 'memory.md') continue;
    issue(name);
  }
  const names = new Set<string>();
  for (const area of areas) {
    if (user && area === 'mcp') continue; // Dedicated parser retains individual TOML diagnostics.
    let children: string[];
    try { children = listFolder(join(root, area)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') issue(area);
      continue;
    }
    for (const name of children) {
      const path = area + '/' + name;
      if (user && (name.startsWith('.') || path === 'workflows/sentry-fix.json' ||
        (area === 'workflows' && children.includes(name.replace(/(?<!\.draft)\.json$/, '.draft.json')) && !name.endsWith('.draft.json')))) continue;
      try {
        const item = parseMaterial(origin, readMaterial(root, path), sensitive);
        const key = item.info.kind + '/' + item.info.name;
        if (names.has(key)) throw new Error('Duplicate declaration');
        names.add(key);
        items.push(item);
      } catch (error) { issue(path, error); }
    }
  }
  return { items, errors };
}

export function builtinProfiles() {
  const titles = { analyst: 'Аналитик', developer: 'Разработчик', reviewer: 'Ревьюер' };
  const body = { analyst: 'Выдели факты и причины. Укажи, что ещё нужно проверить.',
    developer: 'Подготовь минимальную правку и проверь её тестами.', reviewer: 'Проверь безопасность, логику и тесты предложенной правки.' };
  return agentRoles.map(name => parseMaterial({ kind: 'built-in' }, [{
    path: 'agents/' + name + '.md', directory: false, text: '---\nname: ' + name + '\ntitle: ' + titles[name] +
      '\nsandbox: ' + (name === 'developer' ? 'workspace-write' : 'read-only') + '\ncomputer_use: false\n---\n' + body[name] + '\n',
  }], () => false));
}

// A same-level collision has no arbitrary winner. A more specific definition
// can still resolve it. Nothing at this layer can change settings or accounts.
export function resolveLayers(input: LayerItem[], project?: string): Layer {
  const orders = { 'built-in': 0, team: 1, user: 2, repo: 3 };
  const groups = new Map<string, LayerItem[]>();
  for (const item of input) {
    const { origin, kind, name } = item.info;
    if (origin.kind === 'repo' && origin.key !== project) continue;
    const key = kind + '/' + name;
    const prior = groups.get(key) ?? [];
    const rank = orders[origin.kind], current = prior[0] ? orders[prior[0].info.origin.kind] : -1;
    if (rank >= current) groups.set(key, rank === current ? [...prior, item] : [item]);
  }
  const items: LayerItem[] = [], errors: SourceIssue[] = [];
  for (const values of groups.values()) {
    if (values.length === 1) items.push(values[0]!);
    else for (const item of values) errors.push({ path: item.info.path, line: 1, retained: false,
      message: 'Одинаковые имена на одном уровне. Уберите конфликт или переопределите файл.' });
  }
  return { items, errors };
}

export const teamFingerprint = (files: TeamFile[]) => sourceDigest(JSON.stringify(teamFiles.parse(files)));

export function teamSnapshot(root: string, hash: string, input?: TeamFile[]): TeamFile[] {
  const path = join(checkedFolder(join(root, 'backups')), 'package-' + digest.parse(hash) + '.json');
  if (input) {
    const text = JSON.stringify(teamFiles.parse(input));
    if (sourceDigest(text) !== hash || Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('Invalid version');
    try {
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const { text } = checkedText(root, 'backups/package-' + hash + '.json', 2 * 1024 * 1024);
  if (sourceDigest(text) !== hash) throw new Error('Invalid package copy');
  return teamFiles.parse(JSON.parse(text));
}
