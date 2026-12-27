import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { app, session, WebContentsView, type BrowserWindow, type Certificate, type Session, type WebContents } from 'electron';
import {
  browserSite, maxBrowserLogins, maxBrowserTabs, type BrowserAction, type BrowserBounds, type BrowserPlace, type BrowserLogin, type BrowserNotice,
  type BrowserRefusal, type BrowserState, type BrowserTab,
} from '@flow/shared';
import { pageScript, pageWorld } from './browser-page';
import {
  cookieSite, externalScheme, frameAllowed, localOrigin, navigationAllowed, onlyLooks, originOf, plainUserAgent, readAddress, requestAllowed, withoutSignIn, type Asker,
} from './browser-policy';
import { browserReader } from './browser-reader';

// S7-07: the browser built into the window (architecture, «Computer use и браузер»).
// Tabs live in the core and outlast the window: a process may use them while the window is closed (S7-09).
// The window shows the chosen tab where the interface asks, and nothing when it asks for nothing.

type Tab = {
  id: string; view: WebContentsView; notice?: BrowserNotice; detail?: string;
  /** Origins on this computer the person typed in this tab, or that a page of the same origin opened it at. */
  opened: Set<string>;
  /** The tab whose page opened this one. */
  opener?: string;
  /** Where the current navigation of each frame started, by frame tree node: a redirect is judged against it. */
  starts: Map<number, string>;
  /** S7-08: the agent acted here last. The page then goes only to sites the person allowed. */
  agent?: true;
  /** The agent stopped and waits for the person to sign in in this tab. */
  waiting?: 'signin';
  /** S7-09: the tab of a process run's browser step. Only that step's agent uses it. */
  run?: { id: string; name: string };
  /**
   * S7-13: the tab of a run's interface check. It has a profile of its own, in memory, and its pages reach this origin
   * only: the application on this computer the person approved starting. It opens no other tab.
   */
  check?: { origin: string; profile: Session };
  /** S8-10: a page an observation reads. Nobody sees it, it is in no list of tabs, and it stays on this host. */
  only?: string;
  /** Such a page tried to send something and was not let: what it shows may be missing. */
  sends?: true;
  /** Something was typed in the page the tab shows now; `early`: before the core's page script could watch it. */
  keyed?: true;
  early?: true;
};
/** Ways out of a page that belong to no tab, taken away before its own scripts run. */
const withoutWorkers = 'delete Navigator.prototype.serviceWorker; delete Navigator.prototype.sendBeacon; delete globalThis.SharedWorker; delete globalThis.WebTransport;';
/** A page may keep this many of the tabs it opened. */
const maxPopups = 3;
const quiet = 10_000;
export type BrowserOptions = {
  home: string;
  /** A test profile: nothing but this computer is reachable. */
  isolated: boolean;
  window: () => BrowserWindow | undefined;
  publish: (state: BrowserState) => void;
  log: (event: 'blocked' | 'external' | 'download' | 'crashed', data?: Record<string, string>) => void;
  /** Hosts the system sends the person's Kerberos ticket to without asking (Exchange with Negotiate). */
};

/** Chromium's network errors: the code only, never the address. */
const errorCode = (description: string) => /^net::(ERR_[A-Z0-9_]{1,76})$/.exec(description)?.[1] ??
  (/^ERR_[A-Z0-9_]{1,76}$/.test(description) ? description : undefined);

export function createBrowser(options: BrowserOptions) {
  const tabs: Tab[] = [];
  const byContents = new Map<number, Tab>();
  /** Every origin on this computer the person typed in this run: their sign-in is forgotten with the site. */
  const typed = new Set<string>();
  /** Where a redirected request started. Request ids only grow: an id at or below `evicted` lost its start. */
  const starts = new Map<number, string>();
  let evicted = 0;
  /** Hosts the system sends the person's Kerberos ticket to without asking (Exchange with Negotiate). */
  let tickets = new Set<string>();
  const logged = new Map<string, number>();
  let active: string | null = null;
  let bounds: BrowserBounds = null;
  /** The load of the interface that placed the page last, and loads that are gone: their late requests are ignored. */
  let placer: string | undefined;
  const retired = new Set<string>();
  let shown: { view: WebContentsView; window: BrowserWindow } | undefined;
  let profile: Promise<Session> | undefined;
  let closed = false;
  let pending: NodeJS.Timeout | undefined;
  /** Whether the agent may take a page to this address; the browser tools set it (S7-08). */
  let siteGuard: (url: string) => boolean = () => false;
  let resumed: ((tab: string, run: string) => void) | undefined;
  const foreign = (tab: Tab | undefined, url: string) => tab?.only !== undefined && URL.parse(url)?.host !== tab.only;
  const strayed = (tab: Tab, url: string) => tab.only !== undefined ? foreign(tab, url) : tab.check ? originOf(url) !== tab.check.origin : !!tab.agent && !siteGuard(url);

  // A persistent partition: Electron 45 keeps the cookies of a session from `session.fromPath` in memory only.
  // It lives in the folder Electron keeps its sessions in, `state/electron` of the Flow folder.
  const partition = 'persist:browser';
  const folder = () => join(app.getPath('sessionData'), 'Partitions', 'browser');

  async function prepare() {
    const profile = session.fromPartition(partition);
    profile.setPermissionCheckHandler(() => false);
    profile.setPermissionRequestHandler((contents, permission, reply, details) => {
      reply(false);
      if (permission === 'openExternal') notice(contents, 'external', ('externalURL' in details && details.externalURL) || '');
    });
    profile.setDevicePermissionHandler(() => false);
    profile.setDisplayMediaRequestHandler((_request, reply) => reply({}));
    profile.setSpellCheckerEnabled(false);
    profile.setUserAgent(plainUserAgent(profile.getUserAgent()));
    profile.on('will-download', (event, _item, contents) => {
      event.preventDefault();
      notice(contents, 'download');
    });
    profile.webRequest.onBeforeRequest(({ id, url, method, resourceType, webContents, initiatorOrigin }, reply) => {
      // A start that was forgotten counts as nowhere: a redirect may not pretend to begin at a guarded address.
      let first = starts.get(id);
      if (first === undefined && id <= evicted) first = 'null:';
      if (first === undefined) {
        starts.set(id, url);
        for (const [key] of starts) {
          if (starts.size <= 4096) break;
          starts.delete(key);
          evicted = Math.max(evicted, key);
        }
      }
      const tab = webContents && byContents.get(webContents.id);
      // A service worker has no tab: it reaches only its own origin, if the person typed it somewhere.
      const opened = tab ? tab.opened : new Set([...tabs.flatMap(item => [...item.opened]), ...reader.origins()]);
      const allowed = looks(tab, { url, method, resourceType }) && requestAllowed(url, asker(opened, initiatorOrigin, first));
      reply({ cancel: !allowed });
      if (!allowed && resourceType === 'mainFrame' && webContents) notice(webContents, 'blocked');
    });
    // The sign-in an observation may use is the one of the site it names, not of whatever its page shows from elsewhere.
    profile.webRequest.onBeforeSendHeaders(({ url, webContents, requestHeaders }, reply) => {
      reply(webContents && foreign(byContents.get(webContents.id), url) ? { requestHeaders: withoutSignIn(requestHeaders) } : {});
    });
    profile.webRequest.onHeadersReceived(({ url, webContents, responseHeaders }, reply) => {
      reply(webContents && responseHeaders && foreign(byContents.get(webContents.id), url) ? { responseHeaders: withoutSignIn(responseHeaders) } : {});
    });
    const finished = ({ id }: { id: number }) => { starts.delete(id); };
    profile.webRequest.onCompleted(finished);
    profile.webRequest.onErrorOccurred(finished);
    // A test profile reaches only this computer: every other address goes to a port where nothing listens.
    if (options.isolated) await profile.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1' });
    return profile;
  }
  /** S8-10: whether the hidden page of an observation may make this request; every other tab may. */
  function looks(tab: Tab | undefined, request: { url: string; method: string; resourceType: string }) {
    if (tab?.only === undefined) return true;
    if (!onlyLooks(request)) { tab.sends = true; return false; }
    // A frame of another site has a sign-in and workers of its own, and its text is not read.
    return request.resourceType !== 'subFrame' || !foreign(tab, request.url);
  }
  function asker(opened: ReadonlySet<string>, initiator?: string, first?: string): Asker {
    return { opened, tickets, initiator, first };
  }

  const ready = () => profile ??= prepare().catch(error => { profile = undefined; throw error; });

  function find(id: string) {
    const tab = tabs.find(item => item.id === id);
    if (!tab || tab.view.webContents.isDestroyed()) throw new Error('Unknown tab');
    return tab;
  }

  function describe(tab: Tab): BrowserTab {
    const contents = tab.view.webContents;
    return {
      id: tab.id, url: contents.getURL().slice(0, 8192), title: contents.getTitle().slice(0, 300), loading: contents.isLoading(),
      back: contents.navigationHistory.canGoBack(), forward: contents.navigationHistory.canGoForward(),
      ...(tab.notice && { notice: tab.notice }), ...(tab.detail && { detail: tab.detail }),
      ...(tab.agent && { agent: true as const }), ...(tab.waiting && { waiting: tab.waiting }), ...(tab.run && { run: { ...tab.run } }),
    };
  }
  function state(): BrowserState {
    return { tabs: tabs.filter(tab => !tab.view.webContents.isDestroyed()).map(describe), active };
  }
  function changed() {
    if (closed) return;
    pending ??= setTimeout(() => {
      pending = undefined;
      if (!closed) options.publish(state());
    }, 30);
  }

  function notice(contents: WebContents | null | undefined, kind: BrowserNotice, address = '') {
    const tab = contents && byContents.get(contents.id);
    // A page that keeps trying writes one line in ten seconds, not one a try.
    const event = kind === 'full' || kind === 'popups' || kind === 'site' ? 'blocked' : kind;
    const now = Date.now();
    if (event !== 'failed' && now - (logged.get(event) ?? -quiet) >= quiet) {
      logged.set(event, now);
      options.log(event, kind === 'external' ? { scheme: /^[a-z][a-z0-9+.-]{0,30}(?=:)/i.exec(address)?.[0] ?? '' } : undefined);
    }
    if (!tab) return;
    tab.notice = kind;
    tab.detail = undefined;
    changed();
  }

  /** Take the page off the window; the keys go back to Flow if the page had them. */
  function hide() {
    if (!shown) return;
    const { view, window } = shown;
    shown = undefined;
    if (window.isDestroyed()) return;
    const focused = !view.webContents.isDestroyed() && view.webContents.isFocused();
    window.contentView.removeChildView(view);
    if (focused && !window.webContents.isDestroyed()) window.webContents.focus();
  }

  /** Show the chosen tab where the interface placed it; hide every other one. */
  function arrange() {
    const window = options.window();
    if (shown && (shown.window.isDestroyed() || shown.window !== window || shown.view.webContents.isDestroyed() ||
        !bounds || tabs.find(tab => tab.id === active)?.view !== shown.view)) hide();
    const tab = tabs.find(item => item.id === active);
    if (!window || window.isDestroyed() || !bounds || !tab || tab.view.webContents.isDestroyed()) return;
    // The interface measures in its CSS pixels; the window places views in its own, which differ when it is zoomed.
    const zoom = window.webContents.getZoomFactor();
    const place = { x: Math.round(bounds.x * zoom), y: Math.round(bounds.y * zoom), width: Math.round(bounds.width * zoom), height: Math.round(bounds.height * zoom) };
    const { width, height } = window.getContentBounds();
    const x = Math.min(place.x, Math.max(0, width - 1));
    const y = Math.min(place.y, Math.max(0, height - 1));
    tab.view.setBounds({ x, y, width: Math.max(1, Math.min(place.width, width - x)), height: Math.max(1, Math.min(place.height, height - y)) });
    for (const item of tabs) if (!item.view.webContents.isDestroyed() && item.view.webContents.isAudioMuted()) item.view.webContents.setAudioMuted(false);
    if (!shown) {
      window.contentView.addChildView(tab.view);
      shown = { view: tab.view, window };
    }
  }

  function forget(tab: Tab) {
    const index = tabs.indexOf(tab);
    if (index < 0) return;
    tabs.splice(index, 1);
    for (const [key, value] of byContents) if (value === tab) byContents.delete(key);
    if (active === tab.id) active = (tabs[index] ?? tabs[index - 1])?.id ?? null;
    if (shown?.view === tab.view) hide();
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false });
    if (tab.check) void tab.check.profile.clearStorageData().catch(() => undefined);
    arrange();
    changed();
  }

  function watch(tab: Tab) {
    const contents = tab.view.webContents;
    byContents.set(contents.id, tab);
    // A window a page opens becomes a tab of its own, without a handle on the page that opened it.
    // A guarded address opens only from a page of its own origin, and only when the frame that asks is that page too.
    contents.setWindowOpenHandler(({ url, referrer }) => {
      // A check's tab keeps to its own profile: a window of its page would open in the person's.
      if (tab.check || tab.only !== undefined) {
        notice(contents, 'popups');
        return { action: 'deny' };
      }
      const from = originOf(referrer.url);
      const initiator = from === originOf(contents.getURL()) ? from : 'null';
      const target = localOrigin(url);
      const opened = target && tab.opened.has(target) && initiator === target ? new Set([target]) : new Set<string>();
      if (url === 'about:blank' || !navigationAllowed(url, asker(opened, initiator))) notice(contents, externalScheme(url) ? 'external' : 'blocked', url);
      else if (strayed(tab, url)) notice(contents, 'site');
      else if (tabs.length >= maxBrowserTabs) notice(contents, 'full');
      else if (tabs.filter(item => item.opener === tab.id).length >= maxPopups) notice(contents, 'popups');
      else void open(url, opened, tab.id);
      return { action: 'deny' };
    });
    contents.on('will-frame-navigate', event => {
      const allowed = (event.isMainFrame ? navigationAllowed : frameAllowed)(event.url, asker(tab.opened, event.initiator?.origin ?? 'null'));
      if (allowed && !(event.isMainFrame ? strayed(tab, event.url) : foreign(tab, event.url) && /^https?:/i.test(event.url))) return;
      event.preventDefault();
      if (event.isMainFrame) notice(contents, !allowed && externalScheme(event.url) ? 'external' : allowed ? 'site' : 'blocked', event.url);
    });
    // A redirect is judged against where the frame's navigation started. The request filter judges it too, but a
    // service worker of the target could answer the redirected step without a request the filter sees.
    contents.on('will-redirect', event => {
      const node = event.frame?.frameTreeNodeId;
      const first = (node !== undefined && tab.starts.get(node)) || 'null:';
      const allowed = (event.isMainFrame ? navigationAllowed : frameAllowed)(event.url, asker(tab.opened, event.initiator === null ? 'null' : event.initiator?.origin, first));
      if (allowed && !(event.isMainFrame && strayed(tab, event.url))) return;
      event.preventDefault();
      if (event.isMainFrame) notice(contents, allowed ? 'site' : 'blocked');
    });
    // S7-08: the core's page script watches the fields from the start, so a password turned into text before the agent
    // first looks is still known as one.
    contents.on('dom-ready', () => {
      contents.executeJavaScriptInIsolatedWorld(pageWorld, [{ code: pageScript({ op: 'watch' }) }]).catch(() => undefined);
    });
    // Electron holds that script until the page and its pictures have loaded. If the person typed before, what they
    // changed counts as a password, since a field may have been turned into text by then.
    contents.on('did-stop-loading', () => {
      if (!tab.early || contents.isDestroyed()) return;
      tab.early = undefined;
      contents.executeJavaScriptInIsolatedWorld(pageWorld, [{ code: pageScript({ op: 'watch', early: true }) }]).catch(() => undefined);
    });
    contents.on('before-input-event', (_event, key) => {
      if (key.type !== 'keyDown') return;
      tab.keyed = true;
      if (contents.isLoadingMainFrame()) tab.early = true;
    });
    contents.on('did-navigate', () => { tab.keyed = undefined; tab.early = undefined; });
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.on('will-prevent-unload', event => event.preventDefault());
    // Electron would hand the site the first client certificate in the store.
    contents.on('select-client-certificate', (event, _url, _list, callback) => {
      event.preventDefault();
      (callback as (certificate?: Certificate) => void)();
    });
    contents.on('did-start-navigation', details => {
      if (details.isSameDocument) return;
      const node = details.frame?.frameTreeNodeId;
      if (node !== undefined) {
        if (tab.starts.size > 256) tab.starts.clear();
        tab.starts.set(node, details.url);
      }
      if (!details.isMainFrame) return;
      // Going back or forward in history passes no will-frame-navigate: the agent's tab is stopped here instead.
      // Stopping inside the start of a navigation brings Electron down: it is stopped right after.
      if (strayed(tab, details.url)) {
        setImmediate(() => { if (!contents.isDestroyed() && contents.isLoading()) contents.stop(); });
        notice(contents, 'site');
        return;
      }
      tab.notice = undefined;
      tab.detail = undefined;
      changed();
    });
    // A page from the back-forward cache can arrive without a start the guard saw: the agent then loses the tab.
    contents.on('did-navigate', (_event, url) => {
      if (!strayed(tab, url)) return;
      tab.agent = undefined;
      notice(contents, 'site');
    });
    contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      if (code === -20) { if (tab.notice !== 'blocked') notice(contents, 'blocked'); return; }
      tab.notice = 'failed';
      tab.detail = errorCode(description);
      changed();
    });
    contents.on('render-process-gone', () => notice(contents, 'crashed'));
    for (const event of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated'] as const)
      contents.on(event as 'did-start-loading', changed);
    contents.once('destroyed', () => forget(tab));
  }

  /** S7-13: a profile for one interface check, in memory: no cookies of the person, no permissions, only `origin`. */
  const checkProfile = (origin: string) => emptyProfile('flow-check-', url => originOf(url) === origin || url.startsWith('data:') || url.startsWith('blob:' + origin + '/'));
  /** A profile in memory without anybody's sign-in, for an interface check (S7-13) or a reading (S8-10). */
  function emptyProfile(name: string, permit: (url: string, profile: Session) => boolean | Promise<boolean>) {
    const profile = session.fromPartition(name + randomUUID(), { cache: false });
    profile.setPermissionCheckHandler(() => false);
    profile.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    profile.setDevicePermissionHandler(() => false);
    profile.setDisplayMediaRequestHandler((_request, reply) => reply({}));
    profile.setSpellCheckerEnabled(false);
    profile.setUserAgent(plainUserAgent(profile.getUserAgent()));
    profile.on('will-download', (event, _item, contents) => {
      event.preventDefault();
      notice(contents, 'download');
    });
    profile.webRequest.onBeforeRequest(({ url, method, resourceType, webContents }, reply) => {
      const answer = (allowed: boolean) => {
        reply({ cancel: !allowed });
        if (!allowed && resourceType === 'mainFrame' && webContents) notice(webContents, 'blocked');
      };
      const allowed = looks(webContents && byContents.get(webContents.id), { url, method, resourceType }) && permit(url, profile);
      if (typeof allowed === 'boolean') answer(allowed);
      else void allowed.then(answer, () => answer(false));
    });
    return profile;
  }
  /** A page of the outside world: no Node, no bridge, no plugins. */
  function guest(profile: Session, extra: Electron.WebPreferences = {}) {
    const view = new WebContentsView({
      webPreferences: {
        session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false, webviewTag: false, devTools: false, webSecurity: true, allowRunningInsecureContent: false,
        experimentalFeatures: false, plugins: false, spellcheck: false, disableDialogs: true, navigateOnDragDrop: false,
        safeDialogs: true, autoplayPolicy: 'document-user-activation-required', ...extra,
      },
    });
    view.setBackgroundColor('#FFFFFF');
    view.webContents.setWebRTCIPHandlingPolicy('default_public_interface_only');
    return view;
  }

  /** S8-10: pages and interfaces an observation reads, with the person's sign-in only where they allowed it. */
  const reader = browserReader({
    isolated: options.isolated, person: ready, emptyProfile,
    async hidden(profile, opened, host) {
      // A page nobody looks at must still draw itself, or half of today's sites stay empty.
      const view = guest(profile, { backgroundThrottling: false });
      const tab: Tab = { id: randomUUID(), view, opened, starts: new Map(), only: host };
      view.webContents.setAudioMuted(true);
      view.setBounds({ x: 0, y: 0, width: 1280, height: 1600 });
      // A service worker the site left in the person's browser would send in place of the page, past the rules for this
      // tab: the page is loaded around it and gets no way to call one.
      const { debugger: protocol } = view.webContents;
      try {
        await view.webContents.loadURL('about:blank');
        protocol.attach('1.3');
        await protocol.sendCommand('Network.enable', { maxTotalBufferSize: 0 });
        await protocol.sendCommand('Network.setBypassServiceWorker', { bypass: true });
        await protocol.sendCommand('Page.enable');
        await protocol.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: withoutWorkers });
      } catch (error) {
        if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
        throw error;
      }
      watch(tab);
      return { contents: view.webContents, strayed: () => tab.notice === 'site' || tab.notice === 'blocked', sends: () => !!tab.sends, close() {
        for (const [key, value] of byContents) if (value === tab) byContents.delete(key);
        if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
      } };
    },
  });

  async function open(url?: string, opened: Set<string> = new Set(), opener?: string, agent = false,
    run?: Tab['run'], check?: string): Promise<{ refused: BrowserRefusal } | { id: string }> {
    if (closed) throw new Error('Closed');
    if (check && tabs.length >= maxBrowserTabs) return { refused: 'full' };
    const own = check ? checkProfile(check) : undefined;
    const profile = own ?? await ready();
    if (tabs.length >= maxBrowserTabs) return { refused: 'full' };
    const view = guest(profile);
    // A window the page of an agent's tab opens is the agent's too: its sites stay as limited.
    const parent = tabs.find(item => item.id === opener);
    const driven = agent || !!parent?.agent;
    // A page of a run's tab opens windows of that run.
    const owner = run ?? parent?.run;
    const tab: Tab = { id: randomUUID(), view, opened, starts: new Map(), ...(opener && { opener }), ...(driven && { agent: true as const }),
      ...(owner && { run: { ...owner } }), ...(check && own && { check: { origin: check, profile: own } }) };
    tabs.push(tab);
    // A tab opened while the window is closed is as silent as the others.
    if (!options.window()) view.webContents.setAudioMuted(true);
    watch(tab);
    active = tab.id;
    arrange();
    changed();
    if (url) view.webContents.loadURL(url).catch(() => { /* did-fail-load tells the tab why. */ });
    return { id: tab.id };
  }

  /** What the person typed. Only this, never a page or an agent, lets a tab reach an origin on this computer. */
  function address(input: string) {
    const read = readAddress(input);
    if (!('refused' in read) && read.local) typed.add(read.local);
    return read;
  }

  async function logins(): Promise<BrowserLogin[]> {
    if (!profile && !(await lstat(folder()).then(stat => stat.isDirectory(), () => false))) return [];
    const cookies = await (await ready()).cookies.get({});
    const sites = new Map<string, number>();
    for (const cookie of cookies) {
      const site = cookie.domain && cookieSite(cookie.domain);
      if (site && browserSite.safeParse(site).success) sites.set(site, (sites.get(site) ?? 0) + 1);
    }
    return [...sites].sort(([a], [b]) => a.localeCompare(b)).slice(0, maxBrowserLogins).map(([site, cookies]) => ({ site, cookies }));
  }

  async function forgetSite(site: string | null) {
    if (!profile && !(await lstat(folder()).then(stat => stat.isDirectory(), () => false))) return;
    const current = await ready();
    const within = (name: string) => name === site || name.endsWith('.' + site);
    if (site === null) {
      await current.clearData();
      await current.clearAuthCache();
    } else {
      // The site and its subdomains: cookies, then what pages of theirs keep, then the cache.
      const hosts = new Set([site]);
      for (const cookie of await current.cookies.get({})) {
        const domain = cookie.domain && cookieSite(cookie.domain);
        if (!domain || !within(domain)) continue;
        hosts.add(domain);
        await current.cookies.remove((cookie.secure ? 'https://' : 'http://') + domain + (cookie.path || '/'), cookie.name);
      }
      const origins = new Set([...hosts].flatMap(name => ['https://' + name, 'http://' + name]));
      for (const origin of typed) if (within(new URL(origin).hostname)) origins.add(origin);
      for (const tab of tabs) {
        const origin = originOf(tab.view.webContents.getURL());
        if (origin !== 'null' && within(new URL(origin).hostname)) origins.add(origin);
      }
      await current.clearData({ dataTypes: ['backgroundFetch', 'cache', 'cookies', 'downloads', 'fileSystems', 'indexedDB', 'localStorage', 'serviceWorkers', 'webSQL'], origins: [...origins] });
      await current.clearAuthCache();
    }
    await current.cookies.flushStore();
    // An open page of the site would keep it signed in from memory until it is loaded again.
    for (const tab of tabs) {
      const contents = tab.view.webContents;
      if (contents.isDestroyed()) continue;
      const origin = originOf(contents.getURL());
      if (site === null || (origin !== 'null' && within(new URL(origin).hostname))) contents.reload();
    }
  }

  /** S7-08: the agent's way into the tabs. It never goes through what the person typed (`address`). */
  const agent = {
    tabs: () => state(),
    setGuard(guard: (url: string) => boolean) { siteGuard = guard; },
    /** A new tab of the agent. `local` is an origin on this computer the person allowed the agent. `run` makes it a run's tab. */
    async open(url: string, local?: string, run?: { id: string; name: string }) {
      return open(url, new Set(local ? [local] : []), undefined, true, run);
    },
    /**
     * S7-13: the tab of a run's interface check, on the address of the application the person approved starting.
     * Its profile is its own and lives in memory; its pages reach that application only.
     */
    async openCheck(url: string, run: { id: string; name: string }) {
      const origin = localOrigin(url);
      if (!origin || originOf(url) !== origin) return { refused: 'address' as const };
      return open(url, new Set([origin]), undefined, true, run, origin);
    },
    /** A tab the core opened for a run, once its work is done. */
    close(id: string) {
      const tab = tabs.find(item => item.id === id);
      if (tab) forget(tab);
    },
    /** The origin a check's tab keeps to; undefined for every other tab. */
    checkOrigin: (id: string) => tabs.find(item => item.id === id)?.check?.origin,
    /** The person signed in: the tab no longer waits (S7-09). */
    release(id: string) {
      const tab = tabs.find(item => item.id === id);
      if (!tab?.waiting) return;
      tab.waiting = undefined;
      changed();
    },
    /** The tabs of a run that ended (S7-09). */
    closeRun(id: string) {
      for (const tab of [...tabs]) if (tab.run?.id === id) forget(tab);
    },
    /** S7-09: the person said they signed in, in the tab of a run: its step goes on, not a chat. */
    onResume(listener: (tab: string, run: string) => void) { resumed = listener; },
    navigate(id: string, url: string, local?: string) {
      const tab = find(id);
      tab.agent = true;
      tab.waiting = undefined;
      tab.opened = new Set(local ? [local] : []);
      tab.notice = undefined;
      tab.detail = undefined;
      tab.view.webContents.loadURL(url).catch(() => { /* did-fail-load tells the tab why. */ });
      changed();
    },
    contents: (id: string) => find(id).view.webContents,
    /** Whether the person or the core's sign-in typed anything in the page the tab shows now. */
    typedIn: (contents: WebContents) => !!byContents.get(contents.id)?.keyed,
    typed(contents: WebContents) { const tab = byContents.get(contents.id); if (tab) tab.keyed = true; },
    drive(id: string) {
      const tab = find(id);
      if (tab.agent) return;
      tab.agent = true;
      changed();
    },
    /** The agent waits for the person to sign in: the person drives the tab until they say they are done. */
    signin(id: string) {
      const tab = find(id);
      tab.waiting = 'signin';
      tab.agent = undefined;
      active = tab.id;
      arrange();
      changed();
    },
    /** What the person sees of the tab; nothing when the window does not show it. */
    async capture(id: string) {
      const tab = find(id);
      if (shown?.view !== tab.view || shown.window.isDestroyed()) return undefined;
      const image = await tab.view.webContents.capturePage();
      return image.isEmpty() ? undefined : image;
    },
  };

  return {
    state,
    agent,
    read: reader.read,
    /** The hosts the system gives the Kerberos ticket to, as the core configured them. */
    setTickets(hosts: readonly string[]) {
      tickets = new Set(hosts.map(name => name.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean));
    },
    /** The window closed, or its page went away and the window stays: no tab is shown until the interface places one again. */
    detach(window?: BrowserWindow) {
      bounds = null;
      // With the window closed nobody hears or sees the pages: they keep working for processes, silently.
      if (!window) for (const tab of tabs) if (!tab.view.webContents.isDestroyed()) tab.view.webContents.setAudioMuted(true);
      if (placer) {
        if (retired.size > 256) retired.clear();
        retired.add(placer);
        placer = undefined;
      }
      if (window && shown?.window === window) hide();
      shown = undefined;
    },
    handlers: {
      'browser.state': () => state(),
      'browser.open': async ({ address: input, link }: { address: string; link?: true }) => {
        // S8-02: a link of an agent's answer is not the person's typing, so it opens nothing on this computer.
        const read = link ? readAddress(input) : address(input);
        if ('refused' in read) return { refused: read.refused };
        if (link && read.local) return { refused: 'local' as const };
        const result = await open(read.url, new Set(read.local ? [read.local] : []));
        return { refused: 'refused' in result ? result.refused : null };
      },
      'browser.navigate': async ({ id, address: input }: { id: string; address: string }) => {
        const tab = find(id);
        const read = address(input);
        if ('refused' in read) return { refused: read.refused };
        // The tab keeps only what the person typed last: a site they open next cannot walk the history back to the old one.
        tab.opened = new Set(read.local ? [read.local] : []);
        // The person's own address takes the tab back from the agent.
        tab.agent = undefined;
        tab.waiting = undefined;
        tab.notice = undefined;
        tab.detail = undefined;
        tab.view.webContents.loadURL(read.url).catch(() => { /* did-fail-load tells the tab why. */ });
        changed();
        return { refused: null };
      },
      'browser.go': ({ id, action }: { id: string; action: BrowserAction }) => {
        const contents = find(id).view.webContents;
        if (action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        else if (action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
        else if (action === 'reload') contents.reload();
        else if (action === 'stop') contents.stop();
        return null;
      },
      'browser.select': ({ id }: { id: string }) => {
        active = find(id).id;
        arrange();
        changed();
        return null;
      },
      'browser.close': ({ id }: { id: string }) => {
        forget(find(id));
        return null;
      },
      'browser.place': ({ page, bounds: next }: BrowserPlace) => {
        if (retired.has(page)) return null;
        placer = page;
        bounds = next;
        arrange();
        return null;
      },
      'browser.resume': ({ id }: { id: string }) => {
        const tab = find(id);
        const waited = tab.waiting;
        tab.waiting = undefined;
        changed();
        if (waited && tab.run) resumed?.(tab.id, tab.run.id);
        return null;
      },
      'browser.logins': logins,
      'browser.forget': async ({ site }: { site: string | null }) => {
        await forgetSite(site);
        return null;
      },
    },
    async close() {
      closed = true;
      if (pending) clearTimeout(pending);
      await reader.close();
      for (const tab of [...tabs]) forget(tab);
      const current = await profile?.catch(() => undefined);
      if (!current) return;
      await current.cookies.flushStore();
      current.flushStorageData();
    },
  };
}
export type Browser = ReturnType<typeof createBrowser>;
