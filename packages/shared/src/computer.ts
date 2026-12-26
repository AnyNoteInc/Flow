import { z } from 'zod';

/** The signed applications whose own Computer Use runtime Flow starts (S8-08). Nothing is copied from them. */
export const desktopBundle = z.enum(['/Applications/ChatGPT.app', '/Applications/Codex.app']);
export type DesktopBundle = z.infer<typeof desktopBundle>;
export const desktopBundles = desktopBundle.options;

// S7-13: computer use may never act on Flow itself. The core reads the bundle id of the running build from its
// Info.plist; when it cannot, both ids Flow may run under are denied, so the deny is never left out.
export const appBundleId = z.string().regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/).max(255);
export const flowBundleFallback = ['org.flow.desktop', 'com.github.Electron'] as const;
/**
 * The apps computer use is denied: the given valid ids and always both ids Flow may run under, so that a development
 * build cannot control an installed Flow, nor an installed Flow a development build.
 */
export function deniedApps(ids: readonly string[] | undefined): string[] {
  return [...new Set([...(ids ?? []).filter(id => appBundleId.safeParse(id).success), ...flowBundleFallback])];
}

/** The name Codex knows the runtime's server by. Codex sends its own Computer Use rules to the model only under this name. */
export const computerServerName = 'cua_repl';
/** Names of the computer-use servers, Flow's own and those of the bundled plugins (S6-18, S7-13). */
export function computerServer(server: { name: string; pluginId?: string | null }) {
  return server.name === 'computer-use' || server.name === computerServerName || /(?:^|-)computer-use@/.test(server.pluginId ?? '');
}

/** What the runtime asks about before it does it (S8-08). The first two only look at a window. */
export const computerCall = z.enum(['get_app_state', 'scroll', 'click', 'drag', 'paste', 'perform_secondary_action',
  'press_key', 'select_text', 'set_value', 'type_text']);
export type ComputerCall = z.infer<typeof computerCall>;
export const computerLooks = (call: ComputerCall) => call === 'get_app_state' || call === 'scroll';
export const computerAppId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/);
/** One line without control or direction characters: it comes from another program or from the agent. */
const line = (max: number) => z.string().max(4096).transform(value => value.normalize('NFKC')
  .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim().slice(0, max).trim()).pipe(z.string().min(1).max(max));
export const computerAppName = line(100);
/** `purpose` is what the agent says the step is for: its words, shown as such. */
export const computerAsk = z.strictObject({ app: computerAppId, name: computerAppName, call: computerCall, purpose: line(300).optional() });
export type ComputerAsk = z.infer<typeof computerAsk>;

/**
 * Apps the agent never works in, whatever the person answers: the ones that run commands, hold passwords or change what
 * macOS allows, and the one that runs an agent of its own. The person's other tools stay a question on a card.
 */
export const protectedKind = z.enum(['agent', 'commands', 'secrets', 'system']);
export type ProtectedKind = z.infer<typeof protectedKind>;
/** Bundle ids; one that ends with `*` stands for everything that begins so. */
const guarded: Record<ProtectedKind, readonly string[]> = {
  agent: ['com.openai.*', 'com.anthropic.claude*'],
  commands: ['com.apple.Terminal', 'com.apple.ScriptEditor2', 'com.apple.Automator', 'com.apple.shortcuts', 'com.apple.RemoteDesktop', 'com.apple.ScreenSharing',
    'com.googlecode.iterm2', 'dev.warp.*', 'com.mitchellh.ghostty', 'net.kovidgoyal.kitty', 'org.alacritty', 'io.alacritty', 'com.github.wez.wezterm',
    'co.zeit.hyper', 'org.tabby', 'com.raphaelamorim.rio', 'dev.commandline.waveterm', 'com.panic.Prompt*', 'com.termius*'],
  secrets: ['com.apple.keychainaccess', 'com.apple.Passwords*', 'com.1password.*', 'com.agilebits.*', '2BUA8C4S2C.com.agilebits.*', 'com.bitwarden.*',
    'org.keepassxc.*', 'com.hicknhacksoftware.MacPass', 'com.lastpass.*', 'com.dashlane.*', 'in.sinew.Enpass*', 'me.proton.pass*', 'com.nordpass.*',
    'com.keepersecurity.*', 'com.callpod.*', 'com.phoebecode.strongbox*', 'com.markmcguill.strongbox*', 'com.authy.*', 'com.yubico.*'],
  system: ['com.apple.systempreferences*', 'com.apple.SecurityAgent', 'com.apple.loginwindow', 'com.apple.MigrateAssistant', 'com.apple.DiskUtility',
    'com.apple.installer', 'com.apple.DirectoryUtility', 'com.apple.UserNotificationCenter', 'com.apple.controlcenter',
    'com.apple.tcc.*', 'com.apple.coreservices.uiagent', 'com.apple.LocalAuthentication*'],
};
const risky = {
  commands: ['com.microsoft.VSCode*', 'com.jetbrains.*', 'com.todesktop.*', 'com.apple.dt.Xcode', 'dev.zed.*', 'com.sublimetext.*', 'com.panic.Nova', 'com.exafunction.windsurf*',
    'com.google.antigravity*', 'com.vscodium*', 'com.raycast.*', 'com.runningwithcrayons.*'],
  accounts: ['com.apple.Safari*', 'com.google.Chrome*', 'org.mozilla.*', 'company.thebrowser.*', 'com.microsoft.edgemac*', 'com.brave.Browser*', 'com.operasoftware.*',
    'ru.yandex.desktop.yandex-browser', 'com.vivaldi.*', 'org.chromium.*'],
} as const;
function listed(id: string, list: readonly string[]) {
  const name = id.toLowerCase();
  return list.some(item => item.endsWith('*') ? name.startsWith(item.slice(0, -1).toLowerCase()) : name === item.toLowerCase());
}
export function protectedApp(id: string): ProtectedKind | undefined {
  return protectedKind.options.find(kind => listed(id, guarded[kind]));
}
/** What the card warns about: an editor with a terminal of its own, or a browser where the person is signed in to sites. */
export function computerRisk(id: string): keyof typeof risky | undefined {
  return listed(id, risky.commands) ? 'commands' : listed(id, risky.accounts) ? 'accounts' : undefined;
}

/**
 * What the person decided about an app for good: ask, let the agent look without a question, or never. There is no rule for
 * acting: that is asked in every answer.
 */
export const computerPolicy = z.enum(['ask', 'look', 'deny']);
export type ComputerPolicy = z.infer<typeof computerPolicy>;
export const computerRule = z.strictObject({ app: computerAppId, name: computerAppName, policy: computerPolicy });
export type ComputerRule = z.infer<typeof computerRule>;
export const maxComputerRules = 200;

/** Why the agent can or cannot work in the programs of this Mac now. `app`, `runtime` and `signature` are about ChatGPT, which brings Computer Use. */
export const computerReason = z.enum(['offline', 'signedOut', 'apiKey', 'unsupported', 'app', 'runtime', 'signature', 'failed', 'off', 'ready']);
export type ComputerReason = z.infer<typeof computerReason>;
export const computerUseStatus = z.strictObject({
  reason: computerReason,
  /** The version of the ChatGPT app the runtime comes with. */
  version: z.string().min(1).max(40).optional(),
  simulated: z.boolean(),
});
export type ComputerUseStatus = z.infer<typeof computerUseStatus>;

/** The tool the agent asks with before something it cannot undo in a program. */
export const confirmTool = z.enum(['confirm_action']);
export const confirmToolInputs = {
  confirm_action: z.strictObject({ title: line(200), items: z.array(line(300)).min(1).max(100), app: computerAppId.optional() }),
} satisfies Record<z.infer<typeof confirmTool>, z.ZodType>;

/** What the agent waits for the person with (S8-08): entering a program, or an exact list of what it is about to do. */
export const computerReview = z.strictObject({
  id: z.uuid(), version: z.literal(1), createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  /** The saved session of the chat, which the card leads back to. */
  conversation: z.uuid(),
  request: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('app'), app: computerAppId, name: computerAppName,
      /** `act` is asked when the person has already let the agent look. */
      wants: z.enum(['look', 'act']), risk: z.enum(['commands', 'accounts']).optional(), purpose: line(300).optional() }),
    /** The name is the one the program gave itself, never the agent's words. */
    z.strictObject({ kind: z.literal('action'), title: line(200), items: z.array(line(300)).min(1).max(100),
      app: computerAppId.optional(), name: computerAppName.optional(), risk: z.enum(['commands', 'accounts']).optional() }),
  ]),
});
export type ComputerReview = z.infer<typeof computerReview>;
const cardDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const computerCard = z.strictObject({
  id: z.uuid(), version: z.literal(1), digest: cardDigest, createdAt: z.iso.datetime(), status: z.literal('pending'), computerRequest: computerReview,
});
export type ComputerCard = z.infer<typeof computerCard>;
export const maxComputerCards = 40;
/** Lists one conversation may wait with, so that it cannot take every place. */
export const maxActionCards = 5;
/** `look` answers only an `app` card: the agent reads the program's window and touches nothing. */
export const computerChoice = z.strictObject({
  generation: z.int().nonnegative(), id: z.uuid(), version: z.literal(1), digest: cardDigest, decision: z.enum(['approve', 'look', 'reject']),
});
export type ComputerChoice = z.infer<typeof computerChoice>;
/** `gone`: the answer that asked has ended, or the card was decided elsewhere. `later`: the agent goes on when its session is opened. */
export const computerOutcome = z.strictObject({ result: z.enum(['applied', 'gone']), later: z.literal(true).optional() });
export type ComputerOutcome = z.infer<typeof computerOutcome>;
