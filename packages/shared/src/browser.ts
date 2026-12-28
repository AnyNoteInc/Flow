import { z } from 'zod';
import { secretName } from './files.ts';
import { credentialLiteral } from './sensitive.ts';

// S7-07: the browser built into the window. Its profile is Flow's own, apart from the person's browser and from Flow's interface.
export const maxBrowserTabs = 8;
export const maxBrowserAddress = 2048;

/** Why the page shows a notice instead of what was asked. */
export const browserNotice = z.enum([
  /** The address is neither https: nor an address on this computer the person opened. */
  'blocked',
  /** A link to another program, such as mailto:. */
  'external',
  /** The site asked to save a file. */
  'download',
  /** The page did not load; `detail` says how. */
  'failed',
  /** The page stopped responding. */
  'crashed',
  /** The site opened a window while all tabs were taken. */
  'full',
  /** The page already keeps three tabs it opened. */
  'popups',
  /** While the agent drives the tab, the page went to a site the person has not allowed. */
  'site',
]);
export type BrowserNotice = z.infer<typeof browserNotice>;

export const browserTab = z.strictObject({
  id: z.uuid(),
  url: z.string().max(8192),
  title: z.string().max(300),
  loading: z.boolean(),
  back: z.boolean(),
  forward: z.boolean(),
  notice: browserNotice.optional(),
  /** A network error code, such as ERR_CONNECTION_REFUSED. */
  detail: z.string().regex(/^[A-Z0-9_]{1,80}$/).optional(),
  /** The agent acted in the tab last; the person's own address takes it back. */
  agent: z.literal(true).optional(),
  /** The agent stopped and waits for the person to sign in here. */
  waiting: z.literal('signin').optional(),
  /** S7-09: the tab of a process run's browser step, and the process's name. */
  run: z.strictObject({ id: z.uuid(), name: z.string().min(1).max(100) }).optional(),
});
export type BrowserTab = z.infer<typeof browserTab>;

export const browserState = z.strictObject({
  tabs: z.array(browserTab).max(maxBrowserTabs),
  active: z.uuid().nullable(),
});
export type BrowserState = z.infer<typeof browserState>;

/** Why an address was not opened. `local` is a link of a text to this computer: only the person's own typing leads there. */
export const browserRefusal = z.enum(['address', 'scheme', 'credentials', 'full', 'local']);
export type BrowserRefusal = z.infer<typeof browserRefusal>;
export const browserOpened = z.strictObject({ refused: browserRefusal.nullable() });

export const browserAddress = z.string().min(1).max(maxBrowserAddress);
/** Where the page sits in the window, in its CSS pixels; null hides it. */
export const browserBounds = z.strictObject({
  x: z.int().min(0).max(20_000), y: z.int().min(0).max(20_000),
  width: z.int().min(1).max(20_000), height: z.int().min(1).max(20_000),
}).nullable();
export type BrowserBounds = z.infer<typeof browserBounds>;
/** Where to draw the page, from one load of the interface: a place asked by a page that is gone does not count. */
export const browserPlace = z.strictObject({ page: z.uuid(), bounds: browserBounds });
export type BrowserPlace = z.infer<typeof browserPlace>;

export const browserAction = z.enum(['back', 'forward', 'reload', 'stop']);
export type BrowserAction = z.infer<typeof browserAction>;

/** A host name as cookies name it: letters, digits, dots, dashes, an IPv6 address in brackets. */
export const browserSite = z.string().min(1).max(253).regex(/^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$/);
/** A site that keeps cookies in the profile, which is how a sign-in survives a restart. */
export const browserLogin = z.strictObject({ site: browserSite, cookies: z.int().positive() });
export type BrowserLogin = z.infer<typeof browserLogin>;
export const maxBrowserLogins = 500;

// S7-08: tools of the built-in browser for Codex, through the MCP gateway.
export const browserTool = z.enum([
  'browser_tabs', 'browser_open', 'browser_read', 'browser_click', 'browser_type', 'browser_select', 'browser_submit',
  'browser_wait', 'browser_screenshot', 'browser_signin', 'browser_login',
]);
export type BrowserTool = z.infer<typeof browserTool>;
/** An element of the last read of a page; a new page forgets every ref. */
export const browserRef = z.string().regex(/^e[0-9]{1,5}$/);
const tab = { tabId: z.uuid() };
const element = { ...tab, ref: browserRef };
export const browserToolInputs = {
  browser_tabs: z.strictObject({}),
  browser_open: z.strictObject({ url: browserAddress, tabId: z.uuid().optional() }),
  browser_read: z.strictObject(tab),
  browser_click: z.strictObject(element),
  browser_type: z.strictObject({ ...element, text: z.string().max(4000) }),
  browser_select: z.strictObject({ ...element, value: z.string().min(1).max(500) }),
  browser_submit: z.strictObject(element),
  browser_wait: z.strictObject({ ...tab, text: z.string().min(1).max(200).optional(), seconds: z.int().min(1).max(20) }),
  browser_screenshot: z.strictObject(tab),
  browser_signin: z.strictObject(tab),
  browser_login: z.strictObject(tab),
} satisfies Record<BrowserTool, z.ZodType>;

/**
 * A site as permissions name it: the host of an https address, or the origin of an address on this computer,
 * since there every port is a different program.
 */
export const browserSiteKey = z.string().min(1).max(253).regex(
  /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)+|https?:\/\/(?:localhost|127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|\[::1\]):[0-9]{1,5})$/);
export type BrowserSiteKey = z.infer<typeof browserSiteKey>;
export const browserSitePolicy = z.enum(['allow', 'deny']);
export const browserSiteRule = z.strictObject({ site: browserSiteKey, policy: browserSitePolicy });
export type BrowserSiteRule = z.infer<typeof browserSiteRule>;
export const maxBrowserSites = 500;
/** A service account the core signs in with on one site; the password stays in the keychain. */
export const browserAccount = z.strictObject({
  site: browserSiteKey, username: z.string().min(1).max(200).refine(value => !credentialLiteral(value)), secret: secretName,
});
export type BrowserAccount = z.infer<typeof browserAccount>;
export const maxBrowserAccounts = 100;

const plainUrl = browserAddress.refine(value => !credentialLiteral(value));
export const browserField = z.strictObject({
  name: z.string().max(200), label: z.string().max(200),
  /** Empty for a password: the card says it is hidden. */
  value: z.string().max(2000), secret: z.boolean(),
});
export type BrowserField = z.infer<typeof browserField>;
export const browserForm = z.strictObject({
  action: plainUrl, method: z.enum(['get', 'post', 'dialog']), control: z.string().max(200),
  fields: z.array(browserField).max(60),
});
export type BrowserForm = z.infer<typeof browserForm>;
/** What the agent asks the person, in a card of the Inbox. */
export const browserReview = z.strictObject({
  id: z.uuid(), version: z.literal(1), createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  /** The saved session of the chat, which the card leads back to; a run's card has its run instead. */
  session: z.uuid().optional(), threadId: z.uuid(), tabId: z.uuid(), site: browserSiteKey, url: plainUrl,
  /** S7-09: the card of a process run's browser step. Rejecting it cancels the run. */
  run: z.strictObject({ id: z.uuid(), name: z.string().min(1).max(100) }).optional(),
  request: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('site') }),
    /** A run waits for the person to sign in in its tab (S7-09). */
    z.strictObject({ kind: z.literal('signin') }),
    z.strictObject({ kind: z.literal('submit'), form: browserForm, screenshot: z.string().regex(/^[0-9a-f]{64}$/).optional() }),
  ]),
}).refine(review => !!review.session !== !!review.run && (review.request.kind !== 'signin' || !!review.run));
export type BrowserReview = z.infer<typeof browserReview>;
export const browserCard = z.strictObject({
  id: z.uuid(), version: z.literal(1), digest: z.string().regex(/^[0-9a-f]{64}$/), createdAt: z.iso.datetime(),
  status: z.literal('pending'), browserRequest: browserReview,
});
export type BrowserCard = z.infer<typeof browserCard>;
export const browserChoice = z.strictObject({
  generation: z.int().nonnegative(), id: z.uuid(), version: z.literal(1), digest: z.string().regex(/^[0-9a-f]{64}$/),
  decision: z.enum(['approve', 'reject']),
});
export type BrowserChoice = z.infer<typeof browserChoice>;
export const maxBrowserCards = 40;
