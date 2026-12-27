import { basename } from 'node:path';
import { parse } from 'smol-toml';
import {
  addressProblem, commandKey, credentialLiteral, declarationProblem, keyName, maxPastedServers, serverDeclaration, visibleText, type ServerDeclaration,
} from '@flow/shared';
import { errorLine } from './parser.js';

type Data = Record<string, unknown>;
/** `value` has a reference in place of every key; `given` holds the values the text had. They never go to the file. */
export type PastedServer = { name: string; value: ServerDeclaration; given: Map<string, string> };
export type PastedServers = { servers: (PastedServer | { name: string; problem: string })[]; message?: string };

const record = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value);
const reference = (label: string) => '${secret:' + label + '}';
const nothing = 'Это не похоже на сервер. Вставьте адрес, команду или блок настроек Codex, Claude или Cursor.';
class Problem extends Error {}

/** `<your token>`, `${GITHUB_TOKEN}`, `YOUR_API_KEY`: the place for a value, not the value. Gives the name inside, or ''. */
function placeholder(value: string, secret: boolean) {
  const text = value.trim();
  const inner = [/^\$\{(?:input:|env:)?([^{}]{1,80})\}$/, /^\$([A-Za-z_]\w{0,80})$/, /^<([^<>]{1,80})>$/, /^\{\{\s*([^{}]{1,80}?)\s*\}\}$/, /^\{([A-Za-z_][\w-]{0,79})\}$/]
    .map(form => form.exec(text)?.[1]).find(name => name !== undefined);
  if (inner !== undefined) return /^[A-Za-z_][\w-]{1,63}$/.test(inner) ? inner : '';
  // Words such as «token» are a place only where a key belongs.
  return /^YOUR[-_]/.test(text) || (secret && /^(?:your|insert|enter|paste|replace|put)[-_ ].*$|^(?:[x*.•…]{3,}|\[[^\]]*\]|changeme|token|api[-_ ]?key)$|\byour[-_ ]/i.test(text)) ?
    '' : undefined;
}

function variables(input: unknown, given: Map<string, string>) {
  if (input === undefined) return;
  if (!record(input)) throw new Problem('Проверьте переменные сервера: нужны пары «имя — значение».');
  return Object.fromEntries(Object.entries(input).map(([key, raw]) => {
    const value = typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : raw;
    if (typeof value !== 'string') throw new Problem('Проверьте переменные сервера: нужны пары «имя — значение».');
    if (value.startsWith('${secret:')) return [key, value];
    if (placeholder(value, keyName(key)) !== undefined || (!value && keyName(key))) return [key, reference(key)];
    if (declarationProblem({ command: 'x', env: { [key]: value } }) && (keyName(key) || commandKey([value]))) {
      given.set(key, value);
      return [key, reference(key)];
    }
    return [key, value];
  }));
}

function headers(input: unknown, given: Map<string, string>) {
  if (input === undefined) return;
  if (!record(input)) throw new Problem('Проверьте заголовки сервера: нужны пары «имя — значение».');
  return Object.fromEntries(Object.entries(input).map(([key, value]) => {
    if (typeof value !== 'string') throw new Problem('Проверьте заголовки сервера: нужны пары «имя — значение».');
    if (value.includes('${secret:')) return [key, value];
    const [, scheme = '', rest = ''] = /^((?:bearer|basic|token|apikey|key)[ \t]+)?([\s\S]*)$/i.exec(value.trim())!;
    const prefix = scheme.trim() && scheme.trim() + ' ';
    const inner = placeholder(rest, keyName(key));
    if (inner !== undefined || (!rest && keyName(key))) return [key, prefix + reference(inner || key)];
    if (keyName(key) || commandKey([value])) {
      given.set(key, rest);
      return [key, prefix + reference(key)];
    }
    return [key, value];
  }));
}

/** Names of places a program does not fill in by itself. */
function argument(value: unknown, home: string) {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') throw new Problem('Проверьте параметры команды: это должен быть список строк.');
  const text = value.replaceAll('${userHome}', home);
  const place = /<[^<>]{1,80}>|\$\{(?:input|env|workspaceFolder)[^{}]*\}/.exec(text)?.[0];
  if (place && !credentialLiteral(place)) throw new Problem('Замените ' + place + ' в команде на своё значение.');
  return text;
}

/** One server of a block. Claude, Cursor, VS Code, Windsurf, Gemini and opencode name the same things differently. */
function fromBlock(raw: Data, home: string): Pick<PastedServer, 'value' | 'given'> {
  const given = new Map<string, string>();
  const list = Array.isArray(raw.command) ? raw.command as unknown[] : undefined;
  const command = list ? list[0] : raw.command;
  const url = raw.url ?? raw.serverUrl ?? raw.httpUrl;
  // Codex's own keys stay as they are. Other clients' extras, such as `alwaysAllow`, mean nothing here.
  const codex = Object.fromEntries(['startup_timeout_sec', 'startup_timeout_ms', 'tool_timeout_sec', 'enabled_tools', 'disabled_tools', 'scopes', 'flow',
    'env_vars', 'cwd', 'bearer_token_env_var', 'env_http_headers', 'http_headers_helper', 'environment_id', 'auth', 'oauth'].flatMap(key => raw[key] === undefined ? [] : [[key, raw[key]]]));
  const value = command === undefined ? { ...codex, url, http_headers: headers(raw.http_headers ?? raw.headers, given) } : {
    ...codex, command, args: list ? [...list.slice(1), ...Array.isArray(raw.args) ? raw.args as unknown[] : []] : raw.args,
    env: variables(raw.env ?? raw.environment, given),
  };
  if ('args' in value && Array.isArray(value.args)) value.args = value.args.map(item => argument(item, home));
  // A key in the address is a problem with words of its own.
  const problem = declarationProblem(Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)));
  if (problem) throw new Problem(problem);
  return { value: serverDeclaration.parse(value), given };
}

const isServer = (value: unknown): value is Data => record(value) &&
  ['command', 'url', 'serverUrl', 'httpUrl'].some(key => typeof value[key] === 'string' || (key === 'command' && Array.isArray(value[key])));
/** The table of servers inside the settings file of any client, or one server without a name. */
function table(raw: unknown): [string | undefined, unknown][] {
  if (!record(raw)) return [];
  if (isServer(raw)) return [[typeof raw.name === 'string' ? raw.name : undefined, raw]];
  for (const key of ['mcpServers', 'mcp_servers', 'servers', 'context_servers', 'mcp']) {
    const found = raw[key];
    if (record(found)) return isServer(found) || !Object.values(found).some(isServer) ? table(found) : Object.entries(found);
  }
  return Object.values(raw).some(isServer) ? Object.entries(raw) : [];
}

/** JSON with the comments and the last commas that settings files of editors have. */
function readJson(text: string): unknown {
  for (const candidate of text.startsWith('"') ? ['{' + text.replace(/,\s*$/, '') + '}', '{' + text] : [text]) {
    try { return JSON.parse(candidate); } catch { /* The relaxed form is next. */ }
    const plain = candidate.replace(/("(?:[^"\\\n]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string: string | undefined) => string ?? '')
      .replace(/("(?:[^"\\\n]|\\.)*")|,(?=\s*[}\]])/g, (_, string: string | undefined) => string ?? '');
    try { return JSON.parse(plain); } catch { /* Not JSON. */ }
  }
  throw new Problem('Не удалось прочитать JSON. Скопируйте блок целиком, вместе со скобками.');
}

/** Words of one command, as a shell would split it. Anything only a shell can do is refused: there is no shell (S8-06). */
export function splitCommand(input: string, home: string): string[] {
  const text = input.replace(/\\\r?\n[ \t]*/g, ' ').trim().replace(/^\$[ \t]+/, '');
  if (/[\r\n]/.test(text)) throw new Problem('Вставьте одну команду: в тексте несколько строк.');
  const words: string[] = [];
  let word: string | undefined;
  for (let at = 0; at < text.length; at++) {
    const mark = text[at]!;
    if (mark === "'" || mark === '"') {
      const end = mark === "'" ? text.indexOf("'", at + 1) : /^(?:[^"\\]|\\.)*/.exec(text.slice(at + 1))![0].length + at + 1;
      if (end < 0 || text[end] !== mark) throw new Problem('В команде не закрыта кавычка.');
      const part = text.slice(at + 1, end);
      word = (word ?? '') + (mark === "'" ? part : part.replace(/\\(["\\$`])/g, '$1'));
      if (mark === '"' && /`|\$\(/.test(part)) throw new Problem(shell);
      at = end;
    } else if (/\s/.test(mark)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if ('|&;<>()`'.includes(mark)) {
      // `<token>` is a place for a value and not a redirect.
      const place = mark === '<' ? /^<[A-Za-z][\w -]{0,79}>/.exec(text.slice(at))?.[0] : undefined;
      if (!place) throw new Problem(shell);
      word = (word ?? '') + place;
      at += place.length - 1;
    } else if (mark === '\\' && at + 1 < text.length) word = (word ?? '') + text[++at]!;
    else word = word === undefined && mark === '~' && /^~(?:\/|\s|$)/.test(text.slice(at)) ? home : (word ?? '') + mark;
  }
  if (word !== undefined) words.push(word);
  return words.map(item => item.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, home));
}
const shell = 'Здесь можно указать только одну программу и её параметры, без |, &&, ; и перенаправлений.';

const assignment = /^([A-Za-z_]\w*)=([\s\S]*)$/;
/** `claude mcp add` and `codex mcp add` from the pages of a server: the server is in their arguments. */
function addCommand(words: string[], home: string): [string | undefined, Data] | undefined {
  if (!['claude', 'codex', 'gemini'].includes(basename(words[0]!)) || words[1] !== 'mcp' || !words[2]?.startsWith('add')) return;
  if (words[2] === 'add-json') return [words[3], table(readJson(words.at(-1)!))[0]?.[1] as Data];
  const env: Data = {}, http: Data = {}, rest: string[] = [];
  let url: string | undefined, bearer: string | undefined;
  for (let at = 3; at < words.length; at++) {
    const word = words[at]!;
    if (word === '--') { rest.push(...words.slice(at + 1)); break; }
    const [, flag, inline] = /^(--?[\w-]+)(?:=([\s\S]*))?$/.exec(word) ?? [];
    const next = () => inline ?? words[++at] ?? '';
    const set = (text: string) => { const [, key, value] = assignment.exec(text) ?? []; if (key) env[key] = value; };
    if (flag === undefined) rest.push(word);
    else if (flag === '-e' || flag === '--env') { set(next()); while (assignment.test(words[at + 1] ?? '')) set(words[++at]!); }
    else if (flag === '-H' || flag === '--header') { const [, key, value] = /^([^:]+):\s*([\s\S]*)$/.exec(next()) ?? []; if (key) http[key.trim()] = value; }
    else if (flag === '--url') url = next();
    else if (flag === '--bearer-token-env-var') bearer = next();
    else if (['-t', '--transport', '-s', '--scope', '--callback-port', '--client-id'].includes(flag)) next();
    if (rest.length > 1) { rest.push(...words.slice(at + 1).filter((item, index) => index || item !== '--')); break; }
  }
  const [name, target, ...args] = rest;
  url ??= /^https?:\/\//i.test(target ?? '') ? target : undefined;
  if (url) return [name, { url, ...(Object.keys(http).length && { headers: http }), ...(bearer && { bearer_token_env_var: bearer }) }];
  if (!target) throw new Problem(nothing);
  return [name, { command: target, args: args.map(item => item.replace(/^~(?=\/|$)/, home)), ...(Object.keys(env).length && { env }) }];
}

function fromCommand(text: string, home: string): [string | undefined, Data] {
  const words = splitCommand(text, home);
  const env: Data = {};
  while (words.length > 1 && assignment.test(words[0]!)) { const [, key, value] = assignment.exec(words.shift()!)!; env[key!] = value; }
  if (words[0] === 'env' && assignment.test(words[1] ?? '')) return fromCommand(text.replace(/^\s*(?:\$\s+)?env\s+/, ''), home);
  if (!words[0]) throw new Problem(nothing);
  const added = addCommand(words, home);
  if (added) return added;
  const [command, ...args] = words;
  const variable = args.map(item => /\$\{?([A-Za-z_]\w*)\}?/.exec(item)?.[1]).find(Boolean);
  if (variable) throw new Problem('Замените $' + variable + ' в команде на значение или передайте его переменной перед командой: ' + variable + '=значение.');
  return [undefined, { command, args, ...(Object.keys(env).length && { env }) }];
}

const generic = /^(?:mcp|api|www|app|server|servers|remote|sse|http|https|stdio|v\d+|latest|main|index|dist|build|src|bin|run|serve|start|cli)$/i;
const words = (text: string) => text.split(/[^\p{L}\p{N}]+/u).filter(part => part && !generic.test(part));
/** A short name from the address or the command, which the person may change. */
export function proposedName(value: ServerDeclaration): string {
  let found: string[];
  if ('url' in value) {
    const { hostname, pathname, port } = new URL(value.url);
    const host = /^(?:localhost|[\d.]+|\[.*\])$/.test(hostname) ? [] : hostname.split('.').slice(0, -1).filter(part => words(part).length);
    found = host.length ? words(host[0]!) : words(pathname);
    if (!found.length) found = ['local', port].filter(Boolean);
  } else {
    const runner = /^(?:npx|bunx|uvx|pnpx|npm|pnpm|yarn|bun|uv|pipx|docker|podman|node|python3?|deno|env|sh|bash|zsh)$/.test(basename(value.command));
    const target = runner ? value.args?.findLast(arg => /^@?[\w.-]+(?:\/[\w.@:-]+)*$/.test(arg) && words(arg).length > 0 && /mcp|server|\//i.test(arg)) ??
      value.args?.find(arg => !arg.startsWith('-') && !/^(?:exec|dlx|x|run|tool)$/.test(arg)) : value.command;
    const address = value.args?.find(arg => /^https?:\/\//.test(arg) && !addressProblem(arg));
    // `npx mcp-remote https://…` is about the address.
    if (runner && address && !words(target ?? '').length) return proposedName({ url: address });
    const parts = (target ?? value.command).replace(/(?<=.)@[\w.-]+$|:[\w.-]+$/, '').replace(/\.(?:[cm]?js|ts|py)$/, '').split('/').filter(part => words(part).length);
    found = words(parts.at(-1) ?? '');
  }
  const name = found.join('-').slice(0, 40).replace(/-+$/, '');
  return name && !credentialLiteral(name) ? name : 'server';
}

const cleanName = (name: string | undefined) => {
  const text = name?.trim();
  return text && text.length <= 64 && visibleText(text) && !text.includes('${secret:') && !credentialLiteral(text) ? text : undefined;
};

/** What the person pasted, as servers of Flow. It starts nothing, connects to nothing and saves nothing. */
export function parseServers(input: string, home: string): PastedServers {
  const text = input.replace(/^\uFEFF/, '').trim().replace(/^```[\w-]*\s*\n([\s\S]*?)\n?```$/, '$1').trim();
  let found: [string | undefined, unknown][];
  try {
    if (!text) throw new Problem(nothing);
    if (/^https?:\/\/\S+$/i.test(text)) {
      const problem = addressProblem(text);
      if (problem) throw new Problem(problem);
      found = [[undefined, { url: text }]];
    } else if (/^\{/.test(text) || /^"(?:[^"\\\n]|\\.)+"\s*:/.test(text)) found = table(readJson(text));
    else if (/^\s*\[[\w."' -]+\]\s*(?:#.*)?$/m.test(text) || /^\s*(?:command|url)\s*=/m.test(text)) {
      let raw: unknown;
      try { raw = parse(text); } catch (error) {
        const line = errorLine(error);
        throw new Problem('Не удалось прочитать TOML' + (line ? ', строка ' + line : '') + '. Скопируйте блок целиком.');
      }
      found = table(raw);
    } else found = [fromCommand(text, home)];
    if (!found.length) throw new Problem(nothing);
    if (found.length > maxPastedServers) throw new Problem('За один раз можно добавить до ' + maxPastedServers + ' серверов.');
  } catch (error) {
    return { servers: [], message: error instanceof Problem ? error.message : nothing };
  }
  const used = new Set<string>();
  return { servers: found.map(([title, raw], index) => {
    const label = cleanName(title);
    try {
      if (!isServer(raw)) throw new Problem('У сервера нет ни адреса, ни команды.');
      const server = fromBlock(raw, home);
      const base = label ?? proposedName(server.value);
      let name = base;
      for (let next = 2; used.has(name.toLowerCase()); next++) name = base + '-' + next;
      used.add(name.toLowerCase());
      return { name, ...server };
    } catch (error) {
      return { name: label ?? 'Сервер ' + (index + 1), problem: error instanceof Problem ? error.message : 'Проверьте параметры сервера.' };
    }
  }) };
}
