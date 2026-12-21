import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { isAbsolute } from 'node:path';

const mark = '__flow_path__';
/** What launchd gives an application opened from Finder or at login: no Homebrew, no nvm, no Volta. */
const bare = new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin']);

/**
 * S6-17.7: where the person's terminal finds pnpm, node or go. A repository's commands and the live
 * developer need the same folders. The login shell runs once; only its PATH is taken, nothing else
 * of the environment. Undefined when PATH already comes from a terminal or the shell gives no answer.
 */
export async function loginPath({ path = process.env.PATH ?? '', shell = userInfo().shell, timeoutMs = 3000 }:
  { path?: string; shell?: string | null; timeoutMs?: number } = {}): Promise<string | undefined> {
  if (!shell || !isAbsolute(shell) || path.split(':').some(folder => folder && !bare.has(folder))) return undefined;
  const { username, homedir } = userInfo();
  const output = await new Promise<string>(resolve => {
    const child = execFile(shell, ['-ilc', 'printf %s "' + mark + '" "$PATH" "' + mark + '"'], {
      timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8',
      env: { HOME: homedir, USER: username, LOGNAME: username, SHELL: shell, PATH: path, TERM: 'dumb', LANG: 'en_US.UTF-8' },
    }, (_error, stdout) => resolve(stdout));
    child.stdin?.end();
  });
  // A profile may print anything around the answer.
  const found = output.split(mark)[1];
  if (!found || found.length > 16_384 || /\p{Cc}/u.test(found)) return undefined;
  const folders = found.split(':').filter(isAbsolute);
  return folders.length ? [...new Set(folders)].join(':') : undefined;
}
