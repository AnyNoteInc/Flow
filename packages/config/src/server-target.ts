import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { headerTemplate, inheritedVariables, peerTarget, type LocalServer, type PeerTarget, type ServerDeclaration } from '@flow/shared';

/** One argument or value with its borders visible. */
export const quote = (part: string) => /^[\w@%+=:,./~-]+$/.test(part) ? part : "'" + part.replaceAll("'", "'\\''") + "'";
/** The whole command, with the borders of its arguments visible. */
export const commandLine = (value: LocalServer) => [value.command, ...value.args ?? []].map(quote).join(' ');
/** The names of the variables a server gets from its file. */
export const serverVariables = (value: ServerDeclaration) => 'url' in value ? [] :
  [...new Set([...Object.keys(value.env ?? {}), ...(value.env_vars ?? []).map(item => typeof item === 'string' ? item : item.name)])];
export const launchFolder = (value: LocalServer, home: string) =>
  !value.cwd || value.cwd === '~' ? home : value.cwd.startsWith('~/') ? join(home, value.cwd.slice(2)) : value.cwd;

/** Where the program is: without a shell, as the person's terminal would find it. */
export function findProgram(command: string, path: string, folder: string): string | undefined {
  const candidates = isAbsolute(command) ? [command] : command.includes('/') ? [resolve(folder, command)] :
    path.split(delimiter).filter(isAbsolute).map(item => join(item, command));
  return candidates.find(item => {
    try { accessSync(item, constants.X_OK); return statSync(item).isFile(); } catch { return false; }
  });
}

const secretWord = 'ключ';
/** Everything the file itself gives the server, as the person confirms it: names with values, and «ключ» for what the keychain holds. */
export function givenValues(value: ServerDeclaration): string[] {
  const entry = (text: string) => text.includes('${secret:') ? secretWord : quote(text);
  if ('url' in value) return [
    ...Object.entries(value.http_headers ?? {}).map(([name, text]) => name + ': ' + (text.includes('${secret:') ? secretWord : text)),
    ...[...(value.bearer_token_env_var ? ['Authorization'] : []), ...Object.keys(value.env_http_headers ?? {}),
      ...(value.flow?.token ? [value.flow.header ?? 'Authorization'] : [])].map(name => name + ': ' + secretWord)];
  const set = value.env ?? {};
  return [...Object.entries(set).map(([name, text]) => name + '=' + entry(text)),
    ...(value.env_vars ?? []).map(item => typeof item === 'string' ? item : item.name)
      .filter(name => !Object.hasOwn(set, name) && !inheritedVariables.includes(name)).map(name => name + '=' + secretWord)];
}

/** What the gateway starts or connects to. `keys` holds the values of the names the file refers to. */
export function serverTarget(value: ServerDeclaration, keys: ReadonlyMap<string, string>, base: { home: string; env: Record<string, string | undefined> },
  session?: string): PeerTarget {
  const key = (name: string) => {
    const found = keys.get(name);
    if (found === undefined) throw new Error('Missing key');
    return found;
  };
  const filled = (entry: string) => {
    const match = headerTemplate.exec(entry);
    return match ? match[1]! + key(match[2]!.slice(9, -1)) : entry;
  };
  if ('url' in value) {
    const { flow } = value;
    const headers: Record<string, string> = {
      ...(value.bearer_token_env_var && { Authorization: 'Bearer ' + key(value.bearer_token_env_var) }),
      ...Object.fromEntries(Object.entries(value.http_headers ?? {}).map(([name, entry]) => [name, filled(entry)])),
      ...Object.fromEntries(Object.entries(value.env_http_headers ?? {}).map(([name, label]) => [name, key(label)])),
      ...(flow?.token && { [flow.header ?? 'Authorization']: (flow.header_scheme === 'raw' ? '' : 'Bearer ') + filled(flow.token) }),
    };
    return peerTarget.parse({ transport: 'http', url: value.url, headers, ...(session && { session }) });
  }
  const env: Record<string, string> = {};
  for (const name of inheritedVariables) if (base.env[name]) env[name] = base.env[name];
  env.HOME = base.home;
  for (const item of value.env_vars ?? []) {
    const name = typeof item === 'string' ? item : item.name;
    if (!inheritedVariables.includes(name)) env[name] = key(name);
  }
  for (const [name, entry] of Object.entries(value.env ?? {})) env[name] = entry.startsWith('${secret:') ? filled(entry) : entry;
  const cwd = launchFolder(value, base.home);
  return peerTarget.parse({ transport: 'stdio', command: value.command, args: value.args ?? [], cwd, env });
}
