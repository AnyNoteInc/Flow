import { z } from 'zod';
import { secretRef } from './files.ts';
import { credentialLiteral, sensitiveKey } from './sensitive.ts';

// What the person confirms is all there is: nothing invisible and nothing that changes the order of reading (S8-06).
const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;
export const visibleText = (value: string) => !hidden.test(value);
const noRef = (value: string) => !value.includes('${secret:');
// The reasons go to the person as they are. A value never appears in them: it may be a key.
const invisible = 'Уберите из параметров сервера невидимые символы и переносы строк.';
const inCommand = 'В команде есть ключ, его увидят другие программы. Передайте его переменной в «env»: ИМЯ = "${secret:ИМЯ}".';
const long = 'Параметры сервера слишком длинные.';
const tooMuch = (value: Record<string, string> = {}) => Object.entries(value).join('').length > 8000;
const unshown = (what: string) => what + ' слишком длинные, чтобы показать их целиком. Вынесите значения в файл.';
const text = (max: number) => z.string().trim().min(1).max(max, long).refine(visibleText, invisible);
const label = z.string().trim().min(1).max(128).refine(value => noRef(value) && visibleText(value), invisible);
const names = z.array(label).max(512);
const variable = z.string().regex(/^[A-Za-z_][\w.-]{0,127}$/, 'Проверьте имена переменных сервера.');

/** Variables and headers whose value belongs to the keychain: `DOCS_KEY` and `X-Auth` too. */
export const keyName = (name: string) => sensitiveKey.test(name) || /(?:^|[-_])(?:key|pat|auth|pass)$/i.test(name) || /[a-z]Key$/.test(name);
/** A number of tokens is not a token, and neither is the name of the file that holds one. */
const harmless = (key: string, value: string) => !value || /^(?:bearer|basic|token|true|false|on|off|yes|no)$/i.test(value) ||
  (/tokens/i.test(key) && /^\d{1,9}$/.test(value)) || /[-_](?:file|path|dir|env|var|name)$/i.test(key) || (/^-*key$/i.test(key) && /^(?:~|\.{1,2})?\//.test(value));
/** `${NAME}` in an argument is a variable the program itself puts in, not a key. */
export const withoutVariables = (value: string) => value.replace(/\$\{(?!secret:)[\w:.-]{1,80}\}/g, '');
/** `--api-key=value`, `--api-key value` and `API_KEY=value`: every program of this computer can read the command line. */
export function commandKey(args: readonly string[]) {
  const plain = args.map(withoutVariables);
  return plain.some((arg, index) => credentialLiteral(arg) ||
    [...arg.matchAll(/(?:^|\s)(-{1,2}[\w.-]+(?=\s|=|:|$)|[\w.-]+(?=\s*[=:]))/g)].some(match => {
      const key = match[1]!;
      if (!sensitiveKey.test(key) && !/^-{0,2}key$/i.test(key)) return false;
      const rest = arg.slice(match.index + match[0].length).replace(/^[\s=:]+/, '').trim();
      const next = plain[index + 1] ?? '';
      return !harmless(key, rest || (next.startsWith('-') ? '' : next));
    }));
}

const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])$/;
/** Why an address cannot be used, in words for the person. */
export function addressProblem(value: string) {
  if (value.length > 2048 || !visibleText(value) || /[\s\\]/.test(value) || !/^https?:\/\/[^/]/i.test(value) || !URL.canParse(value))
    return 'Проверьте адрес сервера: он начинается с https://.';
  const url = new URL(value);
  if (url.username || url.password || !noRef(value) || credentialLiteral(value) || [...url.searchParams.keys()]
    .some(key => sensitiveKey.test(key) || /^(key|auth|signature|access_token)$/i.test(key)))
    return 'В адресе есть ключ. Уберите его из адреса и введите отдельно.';
  if (value.includes('#')) return 'Уберите из адреса сервера часть после знака #.';
  if (url.protocol === 'http:' && !localHost.test(url.hostname))
    return 'Адрес http:// подходит только для этого компьютера. Для других серверов нужен https://.';
}
/** The address with the host as the network reads it, when it is written otherwise: letters of another alphabet look like ours. */
export function addressShown(value: string) {
  const host = URL.canParse(value) ? new URL(value).hostname : '';
  const written = /^https?:\/\/([^/?#]*?)(?::\d*)?(?:[/?#]|$)/i.exec(value)?.[1];
  return !host || written?.toLowerCase() === host ? value : value + ' (' + host + ')';
}

// Keys of Codex that tune its own client. They change neither the program nor the address, so a copied block stays valid.
const inert = z.json().refine(value => !credentialLiteral(JSON.stringify(value)), inCommand).optional();
const options = {
  enabled: z.boolean().optional(),
  startup_timeout_sec: z.number().positive().max(3600).optional(),
  startup_timeout_ms: z.number().positive().max(3_600_000).optional(),
  tool_timeout_sec: z.number().positive().max(3600).optional(),
  enabled_tools: names.optional(),
  disabled_tools: names.optional(),
  scopes: z.array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]{1,256}$/)).max(64).optional(),
  required: inert, startup_readiness: inert, supports_parallel_tool_calls: inert, tool_input_schema_max_bytes: inert,
  omit_tools_from: inert, default_tools_approval_mode: inert, oauth_resource: inert, tools: inert,
  flow: z.strictObject({
    token: secretRef.optional(),
    desktop_only: z.literal(true).optional(),
    header: z.literal('x-litellm-api-key').optional(),
    header_scheme: z.enum(['raw', 'bearer']).optional(),
    ask: names.optional(),
    agents: names.optional(),
    projects: names.optional(),
    workflows: names.optional(),
  }).optional(),
};

const localServer = z.strictObject({
  ...options,
  command: text(1024),
  args: z.array(z.string().max(2000, long).refine(noRef, inCommand).refine(visibleText, invisible)).max(64).optional(),
  env: z.record(variable, z.string().max(2000, long)).optional(),
  env_vars: z.array(z.union([variable, z.strictObject({ name: variable, source: z.literal('local').optional() })])).max(32).optional(),
  cwd: text(1024).optional(),
}).superRefine((value, context) => {
  const issue = (message: string) => { context.addIssue({ code: 'custom', message }); };
  const line = [value.command, ...value.args ?? []];
  if (!noRef(value.command) || commandKey(line)) issue(inCommand);
  // The system window shows the whole command before it starts.
  if (line.join(' ').length > 2000) issue('Команда слишком длинная, чтобы показать её целиком. Вынесите параметры в файл.');
  if (tooMuch(value.env)) issue(unshown('Переменные'));
  for (const [key, entry] of Object.entries(value.env ?? {})) {
    if (secretRef.safeParse(entry).success) continue;
    if (!noRef(entry) || commandKey([entry]) || (keyName(key) && !(/tokens/i.test(key) && /^\d{1,9}$/.test(entry))))
      issue('В переменной «' + key + '» записан ключ. Замените его на "${secret:' + key + '}" и введите ключ в «Потоке».');
    else if (!visibleText(entry)) issue(invisible);
  }
  if (value.cwd === '.' ? !value.flow?.desktop_only : value.cwd && !/^(?:\/|~(?:\/|$)|[A-Za-z]:[\\/])/.test(value.cwd))
    issue('Укажите в «cwd» полный путь папки.');
  if (value.flow?.header || value.flow?.header_scheme || value.flow?.token)
    issue('Ключ программы передаётся переменной в «env», а не в разделе flow.');
});

const headerName = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/, 'Проверьте имена заголовков сервера.')
  .refine(value => !/^(?:host|connection|content-.*|transfer-encoding|accept|accept-encoding|te|trailer|upgrade|mcp-.*)$/i.test(value),
    'Служебные заголовки «Поток» ставит сам: уберите их из файла.');
export const headerTemplate = /^((?:[A-Za-z][\w-]{0,31} )?)(\$\{secret:[^}]+\})$/;
const remoteServer = z.strictObject({
  ...options,
  url: z.string().superRefine((value, context) => {
    const message = addressProblem(value);
    if (message) context.addIssue({ code: 'custom', message });
  }),
  bearer_token_env_var: variable.optional(),
  http_headers: z.record(headerName, z.string().max(2000, long)).optional(),
  env_http_headers: z.record(headerName, variable).optional(),
}).superRefine((value, context) => {
  const issue = (message: string) => { context.addIssue({ code: 'custom', message }); };
  if (tooMuch(value.http_headers)) issue(unshown('Заголовки'));
  for (const [key, entry] of Object.entries(value.http_headers ?? {})) {
    if (secretRef.safeParse(headerTemplate.exec(entry)?.[2]).success) continue;
    if (!noRef(entry) || keyName(key) || commandKey([entry]))
      issue('В заголовке «' + key + '» записан ключ. Замените его на "${secret:' + key + '}" и введите ключ в «Потоке».');
    else if (!/^[\x20-\x7e]*$/.test(entry)) issue(invisible);
  }
  const { flow } = value;
  const sent = [value.bearer_token_env_var && 'authorization', ...Object.keys(value.http_headers ?? {}), ...Object.keys(value.env_http_headers ?? {}),
    flow?.token && (flow.header ?? 'authorization')].flatMap(name => name ? [name.toLowerCase()] : []);
  if (new Set(sent).size !== sent.length) issue('Один заголовок указан дважды.');
  if (flow?.desktop_only || (flow?.header || flow?.header_scheme ? !flow.header || !flow.header_scheme || !flow.token : false))
    issue('Проверьте раздел flow этого сервера.');
});
export const serverDeclaration = z.union([localServer, remoteServer]);
export type LocalServer = z.infer<typeof localServer>;
export type RemoteServer = z.infer<typeof remoteServer>;
export type ServerDeclaration = LocalServer | RemoteServer;

// One server per file. Actual startup is gated by trust in the main process.
export const serverFile = z.strictObject({
  mcp_servers: z.record(label, serverDeclaration).refine(servers => Object.keys(servers).length === 1),
});

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** Why one server is refused, in words for the person. */
export function declarationProblem(value: unknown): string | undefined {
  const local = record(value) && 'command' in value;
  if (!record(value) || local === 'url' in value) return 'У сервера должен быть либо адрес «url», либо команда «command».';
  const first = (local ? localServer : remoteServer).safeParse(value).error?.issues[0];
  if (!first) return;
  const issue = first.code === 'invalid_key' && first.issues[0] ? first.issues[0] : first;
  if (issue.code === 'unrecognized_keys') {
    const key = issue.keys.find(name => /^[\w-]{1,40}$/.test(name) && !credentialLiteral(name));
    return key ? 'Параметр «' + key + '» не поддерживается.' : 'В файле есть неизвестный параметр.';
  }
  // Own messages are in Russian; those of the schema library are not for a person.
  if (/\p{Script=Cyrillic}/u.test(issue.message)) return issue.message;
  const field = first.path[0];
  return typeof field === 'string' ? 'Проверьте параметр «' + field + '» этого сервера.' : 'Проверьте параметры сервера.';
}
/** The same for a whole file. */
export function serverFileProblem(raw: unknown): string | undefined {
  const servers = record(raw) ? raw.mcp_servers : undefined;
  if (!record(servers) || Object.keys(servers).length !== 1 || Object.keys(raw as object).length !== 1)
    return 'В файле должен быть один раздел [mcp_servers.имя].';
  if (!label.safeParse(Object.keys(servers)[0]).success) return 'Проверьте имя сервера в файле.';
  return declarationProblem(Object.values(servers)[0]);
}

/** Variables a program gets in any case, as in Codex. Any other name in `env_vars` stands for a key. */
export const inheritedVariables = ['HOME', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'TZ', 'USER'];
/** The names of the keys a server needs, in the order of its file. The values are only in the keychain. */
export function serverKeys(value: ServerDeclaration): string[] {
  const named = (ref: string | undefined) => /\$\{secret:([^}]+)\}$/.exec(ref ?? '')?.[1];
  const found = 'url' in value ?
    [value.bearer_token_env_var, ...Object.values(value.http_headers ?? {}).map(named), ...Object.values(value.env_http_headers ?? {}), named(value.flow?.token)] :
    [...Object.values(value.env ?? {}).map(named), ...(value.env_vars ?? []).map(item => typeof item === 'string' ? item : item.name)
      .filter(name => !inheritedVariables.includes(name))];
  return [...new Set(found.filter(name => name !== undefined))];
}
