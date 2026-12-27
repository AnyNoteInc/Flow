import { describe, expect, it } from 'vitest';
import { cookieSite, externalScheme, frameAllowed, localOrigin, loopback, navigationAllowed, originOf, plainUserAgent, readAddress, requestAllowed, siteKey, onlyLooks, withoutSignIn } from './browser-policy';

const host = (url: string) => new URL(url).hostname;

describe('browser policy', () => {
  it('recognises every spelling of this computer', () => {
    for (const url of ['http://localhost/', 'http://LOCALHOST./', 'http://app.localhost/', 'http://127.0.0.1/', 'http://127.1/',
      'http://2130706433/', 'http://0x7f000001/', 'http://0/', 'http://[::1]/', 'http://[0:0:0:0:0:0:0:1]/',
      'http://[::ffff:127.0.0.1]/', 'http://[::]/', 'http://[::127.0.0.1]/'])
      expect(loopback(host(url)), url).toBe(true);
    for (const url of ['https://example.com/', 'https://localhost.example.com/', 'https://10.0.0.1/', 'https://[2001:db8::1]/'])
      expect(loopback(host(url)), url).toBe(false);
  });

  it('reads what the person typed', () => {
    expect(readAddress('example.com/path?q=1')).toEqual({ url: 'https://example.com/path?q=1' });
    expect(readAddress('  https://example.com  ')).toEqual({ url: 'https://example.com/' });
    expect(readAddress('localhost:8080/login')).toEqual({ url: 'http://localhost:8080/login', local: 'http://localhost:8080' });
    expect(readAddress('127.0.0.1:5173')).toEqual({ url: 'http://127.0.0.1:5173/', local: 'http://127.0.0.1:5173' });
    expect(readAddress('https://127.0.0.1:8443/')).toEqual({ url: 'https://127.0.0.1:8443/', local: 'https://127.0.0.1:8443' });
    expect(readAddress('http://example.com/')).toEqual({ refused: 'scheme' });
    for (const text of ['javascript:alert(1)', 'file:///etc/hosts', 'mailto:a@example.com', 'data:text/html,hi', 'flow://ui/',
      'chrome://settings', 'about:blank', 'ftp://example.com/'])
      expect(readAddress(text), text).toEqual({ refused: 'scheme' });
    expect(readAddress('https://user:secret@example.com/')).toEqual({ refused: 'credentials' });
    expect(readAddress('user@example.com')).toEqual({ refused: 'credentials' });
    for (const text of ['', '   ', 'two words', 'https://', 'x'.repeat(2049)]) expect(readAddress(text), text).toEqual({ refused: 'address' });
  });

  it('lets only the same origin, or the person in the tab where they typed it, reach this computer', () => {
    const none = { opened: new Set<string>(), tickets: new Set<string>() };
    const tab = { opened: new Set(['http://127.0.0.1:5173', 'https://localhost:8443']), tickets: new Set<string>() };
    const page = (initiator?: string, first?: string) => ({ ...tab, initiator, first });
    expect(requestAllowed('https://example.com/a.js', none)).toBe(true);
    expect(requestAllowed('wss://example.com/socket', page('https://example.com'))).toBe(true);
    expect(requestAllowed('http://example.com/a.js', tab)).toBe(false);
    // The person's own navigation in the tab where they typed it, and the page itself.
    expect(requestAllowed('http://127.0.0.1:5173/', tab)).toBe(true);
    expect(requestAllowed('http://127.0.0.1:5173/api', page('http://127.0.0.1:5173'))).toBe(true);
    expect(requestAllowed('ws://127.0.0.1:5173/hmr', page('http://127.0.0.1:5173'))).toBe(true);
    expect(requestAllowed('https://localhost:8443/', page('https://localhost:8443'))).toBe(true);
    expect(requestAllowed('wss://localhost:8443/', page('https://localhost:8443'))).toBe(true);
    // Not typed in this tab, another port, another spelling of the host.
    expect(requestAllowed('http://127.0.0.1:5173/', none)).toBe(false);
    expect(requestAllowed('http://127.0.0.1:5174/api', page('http://127.0.0.1:5174'))).toBe(false);
    expect(requestAllowed('http://localhost:5173/api', page('http://localhost:5173'))).toBe(false);
    expect(requestAllowed('https://127.0.0.1:8443/', tab)).toBe(false);
    expect(requestAllowed('https://2130706433:8443/', tab)).toBe(false);
    // Another site, another local origin, an opaque origin: even an address the person typed is out of their reach.
    for (const initiator of ['https://evil.example', 'http://127.0.0.1:5174', 'https://localhost:8443', 'null'])
      expect(requestAllowed('http://127.0.0.1:5173/csrf', page(initiator)), initiator).toBe(false);
    // A redirect may not lead there from elsewhere, even in the person's own navigation.
    expect(requestAllowed('http://127.0.0.1:5173/csrf', page(undefined, 'https://evil.example/go'))).toBe(false);
    expect(requestAllowed('http://127.0.0.1:5173/b', page(undefined, 'http://127.0.0.1:5173/a'))).toBe(true);
    expect(requestAllowed('http://127.0.0.1:5173/b', page('http://127.0.0.1:5173', 'http://127.0.0.1:5173/a'))).toBe(true);
    for (const url of ['file:///etc/hosts', 'flow://ui/index.html', 'chrome://gpu', 'devtools://devtools/', 'ftp://example.com/', 'not a url'])
      expect(requestAllowed(url, tab), url).toBe(false);
    expect(requestAllowed('data:image/png;base64,AAAA', none)).toBe(true);
    expect(navigationAllowed('data:text/html,hi', tab)).toBe(false);
    expect(navigationAllowed('blob:https://example.com/1', tab)).toBe(false);
    expect(navigationAllowed('about:blank', none)).toBe(true);
    expect(navigationAllowed('https://example.com/', none)).toBe(true);
    expect(navigationAllowed('http://127.0.0.1:5173/', page('http://127.0.0.1:5173'))).toBe(true);
    expect(navigationAllowed('http://127.0.0.1:5173/', page('https://example.com'))).toBe(false);
    expect(frameAllowed('about:srcdoc', none)).toBe(true);
    expect(frameAllowed('data:text/html,hi', none)).toBe(true);
    expect(frameAllowed('https://example.com/embed', none)).toBe(true);
    expect(frameAllowed('http://127.0.0.1:5173/', page('https://example.com'))).toBe(false);
    for (const url of ['file:///etc/hosts', 'http://127.0.0.1:9/', 'mailto:a@example.com', 'chrome://gpu'])
      expect(frameAllowed(url, page('http://127.0.0.1:5173')), url).toBe(false);
  });

  it('keeps hosts with the Kerberos ticket to the person and to their own pages', () => {
    const asker = (initiator?: string, first?: string) => ({ opened: new Set<string>(), tickets: new Set(['mail.corp.example']), initiator, first });
    expect(requestAllowed('https://mail.corp.example/owa/', asker())).toBe(true);
    expect(requestAllowed('https://mail.corp.example/EWS/Exchange.asmx', asker('https://mail.corp.example'))).toBe(true);
    expect(requestAllowed('https://mail.corp.example/EWS/Exchange.asmx', asker('https://evil.example'))).toBe(false);
    expect(requestAllowed('https://MAIL.corp.example./EWS/', asker('https://evil.example'))).toBe(false);
    expect(requestAllowed('https://mail.corp.example/owa/', asker(undefined, 'https://evil.example/go'))).toBe(false);
    expect(requestAllowed('https://other.corp.example/', asker('https://evil.example'))).toBe(true);
  });

  it('names origins of this computer and of pages', () => {
    expect(localOrigin('ws://127.0.0.1:5173/hmr')).toBe('http://127.0.0.1:5173');
    expect(localOrigin('https://localhost/')).toBe('https://localhost');
    expect(localOrigin('https://example.com/')).toBeUndefined();
    expect(localOrigin('file:///etc/hosts')).toBeUndefined();
    expect(originOf('http://127.0.0.1:5173/a?b')).toBe('http://127.0.0.1:5173');
    expect(originOf('')).toBe('null');
    expect(originOf(undefined)).toBe('null');
    expect(originOf('about:blank')).toBe('null');
    expect(originOf('data:text/html,hi')).toBe('null');
  });

  it('tells links to other programs apart', () => {
    for (const url of ['mailto:a@example.com', 'tel:+100', 'zoommtg://join', 'slack://open', 'vscode://file/etc'])
      expect(externalScheme(url), url).toBe(true);
    for (const url of ['https://example.com/', 'file:///etc', 'javascript:void(0)', 'about:blank', 'nonsense'])
      expect(externalScheme(url), url).toBe(false);
  });

  it('names sites and hides the application in the user agent', () => {
    expect(cookieSite('.Example.com')).toBe('example.com');
    expect(cookieSite('127.0.0.1')).toBe('127.0.0.1');
    expect(plainUserAgent('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) flow/0.7.0 Chrome/142.0.0.0 Electron/45.8.2 Safari/537.36'))
      .toBe('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36');
  });
});

it('names the site of an address for the agent', () => {
  expect(siteKey('https://Mail.Example.com./inbox?x=1')).toBe('mail.example.com');
  expect(siteKey('http://127.0.0.1:4100/form')).toBe('http://127.0.0.1:4100');
  expect(siteKey('http://localhost/')).toBe('http://localhost:80');
  expect(siteKey('https://[::1]:8443/')).toBe('https://[::1]:8443');
  for (const address of ['http://example.com/', 'https://localhost.example/', 'https://anna:x@example.com/', 'file:///etc/hosts',
    'about:blank', 'https://intranet/', 'http://0.0.0.0:80/', 'http://[::ffff:7f00:1]/'])
    expect(siteKey(address), address).toBe(address === 'https://localhost.example/' ? 'localhost.example' : undefined);
});

it('lets the page of an observation ask, and send nothing (S8-10)', () => {
  for (const [method, resourceType, allowed] of [['GET', 'mainFrame', true], ['HEAD', 'xhr', true], ['OPTIONS', 'xhr', true], ['POST', 'xhr', false], ['POST', 'mainFrame', false], ['PUT', 'xhr', false],
    ['DELETE', 'xhr', false], ['GET', 'webSocket', false], ['POST', 'ping', false], ['GET', 'ping', false]] as const) expect(onlyLooks({ method, resourceType }), method + ' ' + resourceType).toBe(allowed);
  expect(withoutSignIn({ Cookie: 'a=b', authorization: 'Basic x', Accept: '*/*' })).toEqual({ Accept: '*/*' });
  expect(withoutSignIn({ 'Set-Cookie': ['a=b'], 'content-type': ['text/html'] })).toEqual({ 'content-type': ['text/html'] });
});
