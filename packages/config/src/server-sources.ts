import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';
import { parse } from 'smol-toml';
import { serverFile, serverFileProblem, sourceKey, type ServerDeclaration, type SourceIssue, type SourceOrigin } from '@flow/shared';
import { errorLine } from './parser.js';

export const maxServerFiles = 64;

export function sourceDigest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

export function pinnedDirectory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) throw new Error('Invalid root');
  const root = realpathSync(path);
  return () => {
    const current = lstatSync(path);
    if (!current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino ||
        current.birthtimeMs !== stat.birthtimeMs || realpathSync(path) !== root) throw new Error('Changed root');
    return root;
  };
}

export function checkedText(root: string, relative: string, limit = 65536) {
  const path = join(root, ...sourceKey.parse(relative).split('/'));
  if (!lstatSync(root).isDirectory() || realpathSync(path) !== path) throw new Error('Unexpected path');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('Unsupported source');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size)
      throw new Error('File replaced');
    const raw = readFileSync(fd);
    const after = lstatSync(path);
    if (raw.length !== info.size || after.mtimeMs !== info.mtimeMs || after.ino !== info.ino || after.dev !== info.dev ||
        after.nlink !== 1 || realpathSync(path) !== path) throw new Error('File changed');
    return { text: new TextDecoder('utf8', { fatal: true }).decode(raw),
      fingerprint: sourceDigest(JSON.stringify([relative, info.dev, info.ino, info.birthtimeMs, sourceDigest(raw)])) };
  } finally { closeSync(fd); }
}

const unreadable = 'Проверьте запись TOML: файл не читается.';
export function readServerSources(home: string, sensitive: (value: string) => boolean, origin: SourceOrigin = { kind: 'user' }, verify?: () => string) {
  const entries: { path: string; name: string; origin: SourceOrigin; fingerprint: string; value: ServerDeclaration }[] = [];
  const errors: SourceIssue[] = [];
  try {
    const root = (verify ?? pinnedDirectory(home))();
    const folder = join(root, 'mcp');
    if (!lstatSync(folder).isDirectory() || realpathSync(folder) !== folder) throw new Error('Unsafe directory');
    const names = readdirSync(folder).filter(name => !name.startsWith('.') && /\.toml$/i.test(name)).sort();
    if (names.length > maxServerFiles) throw new Error('Too many files');
    for (const name of names) {
      const path = 'mcp/' + name;
      if (!sourceKey.safeParse(path).success || sensitive(name)) {
        errors.push({ path: 'mcp', line: 1, retained: false, message: 'Проверьте имя файла TOML.' });
        continue;
      }
      try {
        const { text, fingerprint } = checkedText(root, path);
        const raw = parse(text);
        const problem = serverFileProblem(raw);
        if (problem) {
          errors.push({ path, retained: false, line: 1, message: sensitive(problem) ? unreadable : problem });
          continue;
        }
        const [key, value] = Object.entries(serverFile.parse(raw).mcp_servers)[0]!;
        entries.push({ path, name: key, origin, fingerprint, value });
      } catch (error) {
        errors.push({ path, retained: false, line: errorLine(error) ?? 1, message: unreadable });
      }
    }
  } catch {
    errors.push({ path: 'mcp', line: 1, retained: false, message: 'Папка недоступна или содержит больше ' + maxServerFiles + ' файлов.' });
  }
  return { entries, errors };
}
export type ServerSource = ReturnType<typeof readServerSources>['entries'][number];

/** The same value whatever the order of its keys. */
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map(([key, field]) => [key, canonical(field)]));
}
/** Keys that change neither what is started nor where a key goes. */
const tuning = new Set(['enabled', 'startup_timeout_sec', 'startup_timeout_ms', 'tool_timeout_sec', 'required', 'startup_readiness',
  'supports_parallel_tool_calls', 'tool_input_schema_max_bytes', 'omit_tools_from', 'default_tools_approval_mode', 'oauth_resource', 'tools']);
/**
 * S8-06: what a confirmation is bound to. For the person's own files it is the meaning of the declaration, so that a save
 * by an editor or a copy of the folder does not ask again; `fingerprint` above stays with the published mail process.
 */
export function serverDigest({ path, name, origin, fingerprint, value }: ServerSource) {
  return sourceDigest(JSON.stringify(['server-1', origin, path, name, origin.kind === 'user' ?
    canonical(Object.fromEntries(Object.entries(value).filter(([key]) => !tuning.has(key)))) : fingerprint]));
}

// A credential migrated from a header helper belongs to this exact endpoint and
// scheme. Changing a declaration cannot silently redirect its existing key.
export function headerSecret(name: string, url: string, scheme: 'raw' | 'bearer') {
  const digest = sourceDigest(JSON.stringify([name, url, 'x-litellm-api-key', scheme]));
  return '${secret:mcp.' + name + '.' + digest.slice(0, 24) + '}';
}
