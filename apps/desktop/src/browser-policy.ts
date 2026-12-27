import { maxBrowserAddress, type BrowserRefusal } from '@flow/shared';

// S7-07: which addresses the built-in browser opens and loads.
// Sites open over https:. An address on this computer opens only in a tab where the person typed it, and only that
// origin itself reaches it: otherwise any site could reach the services listening on 127.0.0.1, Flow's own among them.

/** Is the host this computer? `hostname` as URL gives it: lower case, IPv4 in dotted form, IPv6 in brackets. */
export function loopback(hostname: string) {
  const host = hostname.replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(host) ||
    host === '0.0.0.0' || host === '[::]' || host === '[::1]' || /^\[::ffff:(?:7f[0-9a-f]{2}:|127\.|0:0\])/.test(host) ||
    host === '[::ffff:0:0]' || /^\[::7f[0-9a-f]{2}:/.test(host);
}

function parse(text: string) {
  try { return new URL(text); } catch { return undefined; }
}

/** The origin a request counts against: WebSockets share the origin of their page. */
function origin(url: URL) {
  const scheme = url.protocol === 'ws:' ? 'http:' : url.protocol === 'wss:' ? 'https:' : url.protocol;
  return scheme + '//' + url.host;
}

export type Address = { url: string; local?: string } | { refused: BrowserRefusal };

/** What the person typed in the address bar, as an address to open. */
export function readAddress(input: string): Address {
  const text = input.trim();
  if (!text || text.length > maxBrowserAddress || /\s/.test(text)) return { refused: 'address' };
  // "localhost:8080" has no scheme: a colon followed by a digit is a port.
  const scheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text);
  let url: URL | undefined;
  if (scheme) url = parse(text);
  else {
    const probe = parse('http://' + text);
    url = probe && parse((loopback(probe.hostname) ? 'http://' : 'https://') + text);
  }
  if (!url) return { refused: 'address' };
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { refused: 'scheme' };
  if (url.username || url.password) return { refused: 'credentials' };
  if (!url.hostname) return { refused: 'address' };
  if (loopback(url.hostname)) return { url: url.href, local: origin(url) };
  return url.protocol === 'https:' ? { url: url.href } : { refused: 'scheme' };
}

/**
 * Who asks for a request. Origins on this computer and hosts that get the person's Kerberos ticket are guarded:
 * only a request from the same origin, or a navigation of the person's own in a tab where they typed the address,
 * reaches them, and a redirect may not lead there from anywhere else.
 */
export type Asker = {
  /** Origins on this computer the person typed in the tab that asks. */
  opened: ReadonlySet<string>;
  /** Hosts the system sends the person's Kerberos ticket to without asking. */
  tickets: ReadonlySet<string>;
  /** The origin of the page or frame behind the request; absent for a navigation of the person's own. */
  initiator?: string;
  /** The address the request started from, when it was redirected. */
  first?: string;
};

/** Chromium matches its Kerberos allowlist by the end of the name: an entry covers every host that ends with it. */
export function ticketed(name: string, tickets: ReadonlySet<string>) {
  for (const entry of tickets) if (entry && name.endsWith(entry)) return true;
  return false;
}

function host(address: string | undefined) {
  return address === undefined ? undefined : parse(address)?.hostname;
}
function start(url: URL, asker: Asker) {
  return asker.first === undefined ? url : parse(asker.first);
}

/** May the profile load this? */
export function requestAllowed(address: string, asker: Asker) {
  if (address === 'about:blank') return true;
  const url = parse(address);
  if (!url) return false;
  const first = start(url, asker);
  switch (url.protocol) {
    case 'data:': case 'blob:': return true;
    case 'http:': case 'ws:':
      if (!loopback(url.hostname)) return false;
    // falls through
    case 'https:': case 'wss:': {
      if (loopback(url.hostname)) {
        const target = origin(url);
        return asker.opened.has(target) && !!first && origin(first) === target &&
          (asker.initiator === undefined || asker.initiator === target);
      }
      const name = url.hostname.replace(/\.$/, '');
      if (!ticketed(name, asker.tickets)) return true;
      return !!first && first.hostname.replace(/\.$/, '') === name &&
        (asker.initiator === undefined || host(asker.initiator)?.replace(/\.$/, '') === name);
    }
    default: return false;
  }
}

/** May a tab go there? A top-level data: or blob: address is a page made up by a script. */
export function navigationAllowed(address: string, asker: Asker) {
  return address === 'about:blank' || (/^https?:/i.test(address) && requestAllowed(address, asker));
}

/** May a frame inside a page go there? Frames made up by the page itself are its own business. */
export function frameAllowed(address: string, asker: Asker) {
  return address === 'about:srcdoc' || /^(?:data|blob):/i.test(address) || navigationAllowed(address, asker);
}

/**
 * S8-10: a page an observation reads may ask for things and send nothing: with the person's sign-in a request of its
 * scripts would be the person's own deed, repeated at every check.
 */
export function onlyLooks({ method, resourceType }: { method: string; resourceType: string }) {
  return ['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !['webSocket', 'ping', 'cspReport'].includes(resourceType);
}
/** The headers of a request or an answer without anybody's sign-in. */
export function withoutSignIn<T>(headers: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(?:cookie|authorization|set-cookie)$/i.test(name)));
}

/** The origin on this computer an address points to, if it does. */
export function localOrigin(address: string) {
  const url = parse(address);
  return url && ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && loopback(url.hostname) ? origin(url) : undefined;
}

/** The origin of an address, as a page that opened it would have; 'null' for anything without one. */
export function originOf(address: string | undefined) {
  const url = address ? parse(address) : undefined;
  return url && /^(?:https?|wss?):$/.test(url.protocol) ? origin(url) : 'null';
}

/** Is this a link to another program, such as mailto: or a custom scheme? */
export function externalScheme(address: string) {
  const url = parse(address);
  return !!url && !['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:', 'about:', 'file:', 'javascript:'].includes(url.protocol);
}

/** The site a cookie belongs to, as the person sees it in the list of sign-ins. */
export function cookieSite(domain: string) {
  return domain.replace(/^\./, '').replace(/\.$/, '').toLowerCase();
}

/** The Chromium user agent without the Electron and application tokens: some sites refuse anything unknown. */
export function plainUserAgent(agent: string) {
  return agent.replace(/ (?:Electron|flow|Flow|Поток|@flow\/desktop)\/\S+/g, '');
}

/**
 * The site the agent's permissions name (S7-08): the host of an https address, or the origin of an address on this
 * computer with its port, since every port there is another program. Nothing else is a site the agent may use.
 */
export function siteKey(address: string): string | undefined {
  const url = parse(address);
  if (!url || url.username || url.password) return undefined;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if ((url.protocol === 'http:' || url.protocol === 'https:') && loopback(url.hostname)) {
    const name = host === '[::1]' || host === 'localhost' || /^127\.\d+\.\d+\.\d+$/.test(host) ? host : undefined;
    return name && url.protocol + '//' + name + ':' + (url.port || (url.protocol === 'https:' ? '443' : '80'));
  }
  return url.protocol === 'https:' && /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/.test(host) ? host : undefined;
}
