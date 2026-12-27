import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { serverFile, serverFileProblem, sourceKey, type RemoteServer, type ServerDeclaration } from '@flow/shared';
import { canonical, checkedText, maxServerFiles, pinnedDirectory, type ServerSource } from './server-sources.js';

const same = (text: string, name: string, value: ServerDeclaration) => {
  try { return JSON.stringify(canonical(serverFile.parse(parse(text)).mcp_servers)) === JSON.stringify(canonical({ [name]: value })); } catch { return false; }
};
function toText(name: string, value: ServerDeclaration) {
  const raw = { mcp_servers: { [name]: Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) } };
  if (serverFileProblem(raw)) throw new Error('Invalid server');
  const text = stringify(raw).trimEnd() + '\n';
  if (!same(text, name, value)) throw new Error('Lossy server file');
  return text;
}
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'server';

/** The files of `mcp/` that the application writes for the person (S8-06). Every write replaces a file as a whole and only the version it knew. */
export function serverFiles(home: string) {
  const pinned = pinnedDirectory(home);
  function folder() {
    const path = join(pinned(), 'mcp');
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error('Unsafe directory');
    return path;
  }
  const current = (relative: string) => lstatSync(join(pinned(), relative), { throwIfNoEntry: false }) ? checkedText(pinned(), relative) : undefined;
  function publish(relative: string, text: string, expected: string | undefined) {
    const directory = folder();
    const temporary = join(directory, '.' + randomUUID() + '.tmp');
    const fd = openSync(temporary, 'wx', 0o600);
    const { dev, ino } = fstatSync(fd);
    const owned = () => { const stat = lstatSync(temporary); return stat.isFile() && stat.nlink === 1 && stat.dev === dev && stat.ino === ino; };
    try {
      try { writeFileSync(fd, text, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
      // The person may have changed the file in an editor meanwhile.
      if (folder() !== directory || !owned() || current(relative)?.fingerprint !== expected) throw new Error('Changed server file');
      renameSync(temporary, join(pinned(), relative));
    } catch (error) {
      try { if (owned()) unlinkSync(temporary); } catch { /* Never follow a replaced temporary path. */ }
      throw error;
    }
  }
  /** The smallest edit that gives exactly `value`, so that comments stay; the whole file when none does. */
  function change(source: ServerSource, value: ServerDeclaration, edits: (text: string) => string[]) {
    const file = current(source.path);
    if (!file || file.fingerprint !== source.fingerprint) throw new Error('Changed server file');
    publish(source.path, edits(file.text).find(text => same(text, source.name, value)) ?? toText(source.name, value), source.fingerprint);
  }
  return {
    /** A new file of its own for the server, or the file of the server the person replaces. */
    save(name: string, value: ServerDeclaration, replaced?: ServerSource) {
      const text = toText(name, value);
      if (replaced) { publish(replaced.path, text, replaced.fingerprint); return replaced.path; }
      const names = new Set(readdirSync(folder()).map(item => item.toLowerCase()));
      if ([...names].filter(item => item.endsWith('.toml') && !item.startsWith('.')).length >= maxServerFiles) throw new Error('Too many files');
      const base = slug(name);
      let file = base + '.toml';
      for (let index = 2; names.has(file); index++) file = base + '-' + index + '.toml';
      const path = sourceKey.parse('mcp/' + file);
      publish(path, text, undefined);
      return path;
    },
    /** `enabled = false` of a copied block goes away with «Включить». */
    enable(source: ServerSource) {
      change(source, { ...source.value, enabled: true }, text => [...text.matchAll(/\benabled[ \t]*=[ \t]*false\b/g)]
        .map(match => text.slice(0, match.index) + match[0].replace('false', 'true') + text.slice(match.index + match[0].length)));
    },
    /** A key for an address that has none: `value` differs from the file in one header. */
    header(source: ServerSource, value: RemoteServer) {
      const line = 'http_headers = { ' + Object.entries(value.http_headers ?? {}).map(([key, entry]) => JSON.stringify(key) + ' = ' + JSON.stringify(entry)).join(', ') + ' }';
      change(source, value, text => [text.replace(/^([ \t]*)url[ \t]*=.*$/m, (match, indent: string) => match + '\n' + indent + line)]);
    },
    remove(source: ServerSource) {
      folder();
      if (current(source.path)?.fingerprint !== source.fingerprint) throw new Error('Changed server file');
      unlinkSync(join(pinned(), source.path));
    },
  };
}
export type ServerFiles = ReturnType<typeof serverFiles>;
