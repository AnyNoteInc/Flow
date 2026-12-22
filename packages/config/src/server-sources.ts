import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';
import { serverFile, sourceKey, type SourceIssue, type SourceOrigin } from '@flow/shared';
import { errorLine, parseFile } from './parser.js';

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

export function readServerSources(home: string, sensitive: (value: string) => boolean, origin: SourceOrigin = { kind: 'user' }, verify?: () => string) {
  const entries: { path: string; name: string; origin: SourceOrigin; fingerprint: string;
    value: ReturnType<typeof serverFile.parse>['mcp_servers'][string] }[] = [];
  const errors: SourceIssue[] = [];
  try {
    const root = (verify ?? pinnedDirectory(home))();
    const folder = join(root, 'mcp');
    if (!lstatSync(folder).isDirectory() || realpathSync(folder) !== folder) throw new Error('Unsafe directory');
    const names = readdirSync(folder).filter(name => !name.startsWith('.') && /\.toml$/i.test(name)).sort();
    if (names.length > 64) throw new Error('Too many files');
    for (const name of names) {
      const path = 'mcp/' + name;
      if (!sourceKey.safeParse(path).success || sensitive(name)) {
        errors.push({ path: 'mcp', line: 1, retained: false, message: 'Проверьте имя файла TOML.' });
        continue;
      }
      try {
        const { text, fingerprint } = checkedText(root, path);
        const file = serverFile.parse(parseFile(path, text));
        const [key, value] = Object.entries(file.mcp_servers)[0]!;
        entries.push({ path, name: key, origin, fingerprint, value });
      } catch (error) {
        errors.push({ path, retained: false, line: errorLine(error) ?? 1, message: 'Проверьте формат TOML, ссылки на секреты и тип файла.' });
      }
    }
  } catch {
    errors.push({ path: 'mcp', line: 1, retained: false, message: 'Папка недоступна или содержит больше 64 файлов.' });
  }
  return { entries, errors };
}
export type ServerSource = ReturnType<typeof readServerSources>['entries'][number];

// A credential migrated from a header helper belongs to this exact endpoint and
// scheme. Changing a declaration cannot silently redirect its existing key.
export function headerSecret(name: string, url: string, scheme: 'raw' | 'bearer') {
  const digest = sourceDigest(JSON.stringify([name, url, 'x-litellm-api-key', scheme]));
  return '${secret:mcp.' + name + '.' + digest.slice(0, 24) + '}';
}
