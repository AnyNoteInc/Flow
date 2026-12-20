// The launchd agents of the local server (S6-01). A signed build registers them through
// SMAppService from plists inside the bundle; unsigned builds load the same plist from
// ~/.flow/state/local/ with `launchctl bootstrap gui/<uid>` and lose it at the next login.

export const serviceLabel = 'app.flow.local';
export const agentLabel = 'app.flow.agent';

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const string = (value: string) => '<string>' + escape(value) + '</string>';

export interface AgentPlist {
  label: string;
  program: string;
  args: string[];
  /** Only paths and versions: secrets never go into a plist. */
  env: Record<string, string>;
  /** stdout and stderr of the process; the service also writes its own session log. */
  log: string;
}

/** A user agent that runs while the user is logged in and is restarted if it exits. */
export function launchAgentPlist(agent: AgentPlist) {
  for (const [key, value] of Object.entries(agent.env)) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || /SECRET|TOKEN|PASSWORD|KEY$/.test(key) || value.includes('\0')) throw new Error('Unexpected environment entry');
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">', '<dict>',
    '<key>Label</key>', string(agent.label),
    '<key>ProgramArguments</key>', '<array>', ...[agent.program, ...agent.args].map(string), '</array>',
    '<key>EnvironmentVariables</key>', '<dict>', ...Object.entries(agent.env).flatMap(([key, value]) => ['<key>' + escape(key) + '</key>', string(value)]), '</dict>',
    '<key>RunAtLoad</key>', '<true/>',
    // Restart after a crash, but not in a tight loop.
    '<key>KeepAlive</key>', '<dict>', '<key>SuccessfulExit</key>', '<false/>', '</dict>',
    '<key>ThrottleInterval</key>', '<integer>30</integer>',
    '<key>ProcessType</key>', '<string>Background</string>',
    '<key>LimitLoadToSessionType</key>', '<string>Aqua</string>',
    '<key>StandardOutPath</key>', string(agent.log),
    '<key>StandardErrorPath</key>', string(agent.log),
    '<key>Umask</key>', '<integer>63</integer>',
    '</dict>', '</plist>', '',
  ].join('\n');
}

export type Exec = (command: string, args: string[]) => Promise<{ code: number; stdout: string }>;

/**
 * Loads and unloads an agent for builds without a signature. A signed build calls
 * app.setLoginItemSettings({ type: 'agentService', serviceName }) instead (SMAppService).
 */
export function launchctl(exec: Exec, uid = process.getuid?.() ?? 0) {
  const domain = 'gui/' + uid;
  return {
    async loaded(label: string) {
      return (await exec('/bin/launchctl', ['print', domain + '/' + label])).code === 0;
    },
    async bootstrap(label: string, plist: string) {
      // A previous copy is unloaded first: bootstrap refuses a label that is already loaded.
      await exec('/bin/launchctl', ['bootout', domain + '/' + label]);
      const result = await exec('/bin/launchctl', ['bootstrap', domain, plist]);
      if (result.code !== 0) throw new Error('launchctl bootstrap failed');
    },
    async bootout(label: string) {
      const result = await exec('/bin/launchctl', ['bootout', domain + '/' + label]);
      // 3 (no such process) and 113 (not loaded) mean there was nothing to unload.
      if (result.code !== 0 && result.code !== 3 && result.code !== 113) throw new Error('launchctl bootout failed');
    },
  };
}
