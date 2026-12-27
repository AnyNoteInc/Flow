import type { Session, WebContents } from 'electron';
import { type ObserveTransport, ReadRefused, refusal } from '@flow/integrations';
import { loopbackHost, readingText } from '@flow/shared';
import { type PageAnswer, pageScript, pageWorld } from './browser-page';
import { apiAddress, apiAnswer, bareHost, reachable } from './watch-web';

// S8-10: Chromium reads for an observation: a page that only its scripts draw, a page or an interface behind the person's
// sign-in, and anything at all where the company's network lets only a proxy out. Only looks: no click, no form, no window,
// and nothing its page would send by itself.

const largest = 2 * 1024 * 1024, patience = 20_000;
/** A page with less text than this may still be drawing itself; it gets some more time. */
const unseen = 20, drawing = 8000;
export interface BrowserRead { /** With the sign-in saved in the built-in browser. */ login: boolean; /** The person typed the address themselves. */ own: boolean; signal: AbortSignal }
export interface SeenPage { title: string; text: string; password: boolean; url: string }
interface Options {
  isolated: boolean;
  person: () => Promise<Session>;
  emptyProfile: (name: string, permit: (url: string, profile: Session) => boolean | Promise<boolean>) => Session;
  hidden: (profile: Session, opened: Set<string>, host: string) => Promise<{ contents: WebContents; strayed: () => boolean; /** The page tried to send something. */ sends: () => boolean; close: () => void }>;
}

/** The text of a page out of what the page script sees: no marks of elements, no addresses, nothing typed in a field. */
export function seenText(lines: readonly string[]) {
  const text: string[] = [];
  let title = '', password = false;
  for (const line of lines) {
    const match = /^([a-z]+) ("(?:[^"\\]|\\.)*")(.*)$/s.exec(line);
    if (!match) continue;
    const [, kind, quoted, rest] = match as unknown as [string, string, string, string];
    if (/^ \[e\d+\] password\b/.test(rest)) password = true;
    if (['textbox', 'searchbox', 'combobox', 'frame'].includes(kind)) continue;
    let value: string;
    try { value = String(JSON.parse(quoted)); } catch { continue; }
    if (kind === 'title') title = value; else if (value) text.push(value);
  }
  return { title, text: text.join('\n').slice(0, readingText), password };
}

export function browserReader({ isolated, person, emptyProfile, hidden }: Options) {
  const local = new Map<string, number>();
  let blank: Session | undefined, closed = false;
  const work = new Set<Promise<unknown>>();
  const originOf = (url: string) => { const { origin, hostname } = new URL(url); return loopbackHost(hostname) ? origin : undefined; };
  /** The addresses a name leads to, as Chromium resolves them. A company's proxy resolves names itself. */
  async function inside(profile: Session, url: string, own: boolean) {
    const { hostname, protocol } = new URL(url), host = bareHost(hostname);
    if (loopbackHost(hostname)) return own;
    if (protocol !== 'https:' && protocol !== 'wss:') return false;
    const found = await profile.resolveHost(host).catch(() => undefined);
    if (found) return found.endpoints.length > 0 && found.endpoints.every(item => reachable(item.address, host, own));
    return !isolated && await proxied(url);
  }
  async function profileFor(url: string, { login, own }: BrowserRead) {
    if (login) {
      const profile = await person();
      if (!await inside(profile, url, own)) throw new ReadRefused(await unknown(profile, url) ? 'offline' : 'access');
      return { profile, done: () => {} };
    }
    // A page may ask for anything of the open web, but of this computer and the network only what the person typed.
    const named = new URL(url).host;
    const profile = emptyProfile('flow-reading-', (address, current) => /^(?:data|blob):/.test(address) || (URL.canParse(address) && inside(current, address, own && new URL(address).host === named)));
    if (isolated) await profile.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1' });
    if (!await inside(profile, url, own)) throw new ReadRefused(await unknown(profile, url) ? 'offline' : 'access');
    return { profile, done: () => { void profile.clearStorageData().catch(() => undefined); } };
  }
  const unknown = async (profile: Session, url: string) => !loopbackHost(new URL(url).hostname) && !await profile.resolveHost(bareHost(new URL(url).hostname)).catch(() => undefined);

  async function page(url: string, options: BrowserRead): Promise<SeenPage> {
    const { profile, done } = await profileFor(url, options);
    const origin = originOf(url), stop = AbortSignal.any([options.signal, AbortSignal.timeout(patience * 2)]);
    const over = new Promise<never>((_, reject) => stop.addEventListener('abort', () => reject(new ReadRefused('offline')), { once: true }));
    over.catch(() => undefined);
    const opening = hidden(profile, new Set(origin ? [origin] : []), new URL(url).host);
    let view: Awaited<typeof opening>;
    try { view = await Promise.race([opening, over]); }
    catch {
      void opening.then(late => { late.close(); }, () => undefined);
      done();
      throw new ReadRefused('offline');
    }
    const { contents } = view;
    let status = 0;
    contents.on('did-navigate', (_event, _url, code) => { status = code; });
    try {
      await Promise.race([contents.loadURL(url).catch((error: { code?: string }) => {
        // The page went on to another host by itself: the sign-in of the site is over, or it never was.
        if (view.strayed()) throw new ReadRefused(view.sends() ? 'sends' : 'signin');
        // A script may replace the page while it loads; what counts is what it shows in the end.
        if (error.code !== 'ERR_ABORTED') throw new ReadRefused('offline');
      }), over]);
      if (status >= 400) throw refusal({ status, headers: {} });
      let last: ReturnType<typeof seenText> | undefined;
      const from = Date.now(), until = from + patience;
      while (Date.now() < until) {
        await Promise.race([new Promise(resolve => setTimeout(resolve, 700)), over]);
        if (contents.isDestroyed() || contents.isCrashed()) throw new ReadRefused('offline');
        if (view.strayed()) throw new ReadRefused(view.sends() ? 'sends' : 'signin');
        const answer = await Promise.race([contents.executeJavaScriptInIsolatedWorld(pageWorld, [{ code: pageScript({ op: 'read', limit: 4000 }) }]) as Promise<PageAnswer>, over]);
        if (!answer?.ok || !answer.lines) continue;
        const seen = seenText(answer.lines);
        if (last && last.text === seen.text && last.title === seen.title && !contents.isLoadingMainFrame() &&
            (seen.text.length >= unseen || seen.password || Date.now() - from > drawing)) { last = seen; break; }
        last = seen;
      }
      if (view.sends() && (last?.text.length ?? 0) < unseen) throw new ReadRefused('sends');
      if (!last?.text) throw new ReadRefused('unsupported');
      return { ...last, title: last.title || new URL(url).hostname, url: contents.getURL() };
    } finally { view.close(); done(); }
  }

  function api(origin: string, options: BrowserRead): ObserveTransport {
    return async ({ path, query, body }) => {
      const url = apiAddress(origin, path, query), here = originOf(url);
      const { profile, done } = await profileFor(url, options);
      if (here) local.set(here, (local.get(here) ?? 0) + 1);
      try {
        const response = await profile.fetch(url, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', credentials: options.login ? 'include' : 'omit',
          signal: AbortSignal.any([options.signal, AbortSignal.timeout(patience)]),
          headers: { accept: 'application/json', ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
        return apiAnswer({ status: response.status, headers: Object.fromEntries(response.headers), body: await limited(response) });
      } catch (error) {
        if (options.signal.aborted || error instanceof ReadRefused) throw error;
        throw new ReadRefused(/redirect/i.test(String((error as Error).message)) ? 'signin' : 'offline');
      } finally {
        if (here) { const left = (local.get(here) ?? 1) - 1; if (left) local.set(here, left); else local.delete(here); }
        done();
      }
    };
  }
  async function limited(response: Response) {
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of response.body ?? []) {
      size += part.length;
      if (size > largest) throw new ReadRefused('unsupported');
      parts.push(part);
    }
    return Buffer.concat(parts);
  }
  /** Whether this address is reached only through the proxy of the system, which Node does not know. */
  async function proxied(url: string) {
    if (isolated || loopbackHost(new URL(url).hostname)) return false;
    blank ??= emptyProfile('flow-proxy-', () => false);
    return (await blank.resolveProxy(url).catch(() => 'DIRECT')).split(';')[0]!.trim() !== 'DIRECT';
  }
  function tracked<T>(task: Promise<T>) {
    if (closed) throw new ReadRefused('offline');
    work.add(task);
    void task.catch(() => undefined).finally(() => work.delete(task));
    return task;
  }
  return {
    /** Origins of this computer that are read right now: their requests come from no tab. */
    origins: () => local.keys(),
    read: { page: (url: string, options: BrowserRead) => tracked(page(url, options)), api, proxied },
    async close() { closed = true; await Promise.allSettled(work); },
  };
}
export type BrowserReading = ReturnType<typeof browserReader>['read'];
