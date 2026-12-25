import { z } from 'zod';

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
});
export type BrowserTab = z.infer<typeof browserTab>;

export const browserState = z.strictObject({
  tabs: z.array(browserTab).max(maxBrowserTabs),
  active: z.uuid().nullable(),
});
export type BrowserState = z.infer<typeof browserState>;

/** Why an address the person typed was not opened. */
export const browserRefusal = z.enum(['address', 'scheme', 'credentials', 'full']);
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
