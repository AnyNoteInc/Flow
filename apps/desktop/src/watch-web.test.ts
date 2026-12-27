import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReadRefused } from '@flow/integrations';
import { decodeBody, htmlText } from './html-text';
import { innerHost, reachable, webApi, webPage, type WebRequest } from './watch-web';

let server: Server, origin = '';
let answer: (request: IncomingMessage, response: ServerResponse) => void;
const seen: IncomingMessage[] = [];
beforeAll(async () => {
  server = createServer((request, response) => { seen.push(request); answer(request, response); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterAll(() => { server.close(); });
beforeEach(() => { seen.length = 0; });
const signal = new AbortController().signal;
const reason = (work: Promise<unknown>) => work.then(() => 'read', error => error instanceof ReadRefused ? error.reason : error);
const html = (text: string, headers: Record<string, string> = {}) => (_: unknown, response: ServerResponse) => { response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(text); };

describe('the addresses', () => {
  it.each([
    // [address, host, may be reached by anybody, may be reached when the person typed it]
    ['93.184.216.34', 'example.com', true, true], ['10.1.2.3', 'wiki.corp.example', false, true], ['192.168.0.1', 'router.example', false, true],
    ['172.16.5.5', 'a.example', false, true], ['100.64.0.1', 'a.example', false, true], ['fd00::1', 'a.example', false, true], ['::ffff:10.0.0.1', 'a.example', false, true],
    ['64:ff9b::a00:1', 'a.example', false, true], ['2002:a00:1::', 'a.example', false, true],
    // The address of cloud machines' keys, and what is no host at all: nobody's.
    ['169.254.169.254', 'a.example', false, false], ['fe80::1', 'a.example', false, false], ['0.0.0.0', 'a.example', false, false], ['224.0.0.1', 'a.example', false, false],
    // This computer answers to its own name only, so that no name on the web leads there.
    ['127.0.0.1', 'rebind.example', false, false], ['::1', 'rebind.example', false, false], ['127.0.0.1', '127.0.0.1', false, true], ['127.0.0.1', 'localhost', false, true], ['::1', '::1', false, true],
  ])('%s of %s', (address, host, anybody, person) => {
    expect([reachable(address, host, false), reachable(address, host, true)]).toEqual([anybody, person]);
  });
  it.each([['https://example.com/', false], ['https://10.0.0.1/', true], ['http://localhost:3000/', true], ['http://127.0.0.1:3000/', true], ['http://[::1]:3000/', true],
    ['https://wiki/', true], ['https://git.corp/', true], ['https://jira.local/', true], ['https://2130706433/', true], ['https://0x7f.1/', true], ['https://127.1/', true],
    ['https://127.0.0.1./', true]])('%s says itself that it is inside: %s', (address, inside) => { expect(innerHost(address)).toBe(inside); });
  it('never opens this computer for an agent, whatever leads there', async () => {
    answer = html('<p>secret</p>');
    expect(await reason(webPage(origin + '/', false, signal))).toBe('access');
    expect(await reason(webPage(origin.replace('127.0.0.1', 'localhost') + '/', false, signal))).toBe('access');
    expect(await reason(webApi(origin, false, signal)({ path: 'api' }))).toBe('access');
    expect(seen).toEqual([]);
  });
});

describe('a page', () => {
  it('is read without a cookie, a referrer or a sign-in, and is asked for by its version', async () => {
    answer = (request, response) => request.headers['if-none-match'] === '"1"' ? response.writeHead(304).end() :
      html('<title>Сборка</title><p>Готово: 3 &lt; 5</p>', { etag: '"1"', 'set-cookie': 'a=b' })(request, response);
    const first = await webPage(origin + '/x', true, signal);
    expect(first).toEqual({ url: origin + '/x', page: { title: 'Сборка', text: 'Готово: 3 < 5', facts: {}, tag: '"1"', password: false, empty: false } });
    expect(await webPage(origin + '/x', true, signal, '"1"')).toBe('same');
    for (const { headers } of seen) for (const name of ['cookie', 'authorization', 'referer', 'origin']) expect(headers[name]).toBeUndefined();
  });
  it('is read at the other address of this computer when the person typed it', async () => {
    const six = createServer((request, response) => { html('<p>Шесть</p>')(request, response); });
    await new Promise<void>(done => six.listen(0, '::1', done));
    try {
      const address = 'http://[::1]:' + (six.address() as AddressInfo).port + '/';
      expect(await webPage(address, true, signal)).toMatchObject({ page: { text: 'Шесть' } });
      expect(await reason(webPage(address, false, signal))).toBe('access');
    } finally { six.close(); }
  });
  it('is followed to another place of the same site', async () => {
    answer = (request, response) => request.url === '/a' ? response.writeHead(302, { location: '/b' }).end() : html('<p>Там</p>', { etag: '"2"' })(request, response);
    // The version belongs to the page behind the redirect, so the next reading asks for it whole.
    expect(await webPage(origin + '/a', true, signal)).toMatchObject({ url: origin + '/b', page: { text: 'Там' } });
    expect(((await webPage(origin + '/a', true, signal)) as { page: object }).page).not.toHaveProperty('tag');
  });
  it('takes the word of the person only to the address they typed', async () => {
    const asked: Pick<WebRequest, 'url' | 'own'>[] = [];
    const send = async ({ url, own }: WebRequest) => {
      asked.push({ url, own });
      return url.endsWith('/start') ? { status: 302, headers: { location: 'https://10.0.0.5/admin' }, body: Buffer.alloc(0) } : { status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from('ok') };
    };
    await webPage('https://site.example/start', true, signal, undefined, send);
    expect(asked).toEqual([{ url: 'https://site.example/start', own: true }, { url: 'https://10.0.0.5/admin', own: false }]);
  });
  it.each(['http://127.0.0.1:1/', 'http://example.com/', 'file:///etc/passwd', 'ftp://example.com/', 'javascript:1', ''])('is not followed to «%s»', async location => {
    const send = vi.fn(async () => ({ status: 301, headers: { location }, body: Buffer.alloc(0) }));
    expect(await reason(webPage('https://site.example/', true, signal, undefined, send))).toBe('unsupported');
    expect(send).toHaveBeenCalledOnce();
  });
  it('ends a circle of redirects', async () => {
    answer = (_, response) => { response.writeHead(302, { location: '/again' }).end(); };
    expect(await reason(webPage(origin + '/again', true, signal))).toBe('unsupported');
    expect(seen).toHaveLength(6);
  });
  it.each([[401, 'signin'], [403, 'access'], [404, 'gone'], [410, 'gone'], [429, 'quota'], [500, 'offline'], [503, 'offline'], [418, 'unsupported']])('answers %i as «%s»', async (status, expected) => {
    answer = (_, response) => { response.writeHead(status).end(); };
    expect(await reason(webPage(origin + '/', true, signal))).toBe(expected);
  });
  it('is not taken when it is too large, packed or not, a picture, or cut off', async () => {
    const large = Buffer.alloc(3 * 1024 * 1024, 'a');
    answer = (_, response) => { response.writeHead(200, { 'content-type': 'text/html' }).end(large); };
    expect(await reason(webPage(origin + '/', true, signal))).toBe('unsupported');
    answer = (_, response) => { response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end(gzipSync(large)); };
    expect(await reason(webPage(origin + '/', true, signal))).toBe('unsupported');
    answer = (_, response) => { response.writeHead(200, { 'content-type': 'image/png' }).end('x'); };
    expect(await reason(webPage(origin + '/', true, signal))).toBe('unsupported');
    answer = (_, response) => { response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end('not packed'); };
    expect(await reason(webPage(origin + '/', true, signal))).toBe('unsupported');
    answer = (_, response) => { response.writeHead(200, { 'content-type': 'text/html', 'content-length': '100' }).write('half'); response.destroy(); };
    expect(await reason(webPage(origin + '/', true, signal))).toBe('offline');
  });
  it('says when it asks for a password or is drawn by its scripts only', async () => {
    answer = html('<form><input name=u><input type="password"></form><p>' + 'Войдите в систему. '.repeat(20));
    expect(await webPage(origin + '/', true, signal)).toMatchObject({ page: { password: true, empty: false } });
    answer = html('<div id=root></div><script src=/app.js></script>', { etag: '"shell"' });
    const shell = await webPage(origin + '/', true, signal) as { page: object };
    expect(shell.page).toMatchObject({ empty: true });
    // The version of the shell says nothing about what the scripts draw in it.
    expect(shell.page).not.toHaveProperty('tag');
  });
  it('reads a plain text and JSON as they are', async () => {
    answer = (_, response) => { response.writeHead(200, { 'content-type': 'application/json' }).end('{"state":\r\n"ok"}'); };
    expect(await webPage(origin + '/status.json', true, signal)).toMatchObject({ page: { title: 'status.json', text: '{"state":\n"ok"}' } });
  });
});

describe('the interface of a system', () => {
  it('stays inside its address and takes a redirect or a page for a sign-in', async () => {
    const api = webApi(origin + '/jira', true, signal);
    answer = (_, response) => { response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'); };
    expect(await api({ path: 'rest/api/2/issue/A-1', query: [['fields', 'status,summary']] })).toMatchObject({ status: 200, body: { ok: true } });
    expect(seen[0]!.url).toBe('/jira/rest/api/2/issue/A-1?fields=status%2Csummary');
    expect(await reason(api({ path: '../admin' }))).toBe('unsupported');
    answer = (_, response) => { response.writeHead(302, { location: 'https://sso.example/' }).end(); };
    expect(await reason(api({ path: 'x' }))).toBe('signin');
    answer = html('<title>Sign in</title>');
    expect(await reason(api({ path: 'x' }))).toBe('signin');
    expect(seen).toHaveLength(3);
  });
});

describe('the text of a page', () => {
  it('keeps what a person reads and drops the rest', () => {
    expect(htmlText(`<!doctype html><html><head><title>Релиз &amp; план</title><style>p{color:red}</style></head><body><!-- <p>note</p> --><h1>Статус</h1>
      <p hidden>скрыто</p><p class="hidden sm:block">видно</p><script>var a = "<p>нет</p>"</script><table><tr><td>Ошибок</td><td>12</td></tr></table>
      <ul><li>Раз<li>Два</ul><textarea>черновик</textarea><p>1&nbsp;000&#160;₽ &unknown;</p></body></html>`))
      .toEqual({ title: 'Релиз & план', text: 'Статус\nвидно\nОшибок | 12\nРаз\nДва\n1 000 ₽ &unknown;', password: false, scripts: true });
  });
  it.each([['<', '<'], ['a < b', 'a < b'], ['<p title="a>b">x', 'x'], ['<title>t', ''], ['<script>x', ''], ['<!-- x', ''], ['</p>x</p>', 'x'], ['<head><p>x<body>y', 'y'], ['<b>x</b', 'x']])(
    'reads broken markup «%s»', (text, expected) => { expect(htmlText(text).text).toBe(expected); });
  it('takes no longer on a page made to be slow', () => {
    const started = Date.now();
    for (const part of ['<', '<!--', '<p hidden=', '<div ', '&#', '"', "<a href='", '<script>', '<p hidden>', ' | ']) htmlText(part.repeat(200_000));
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it('trims a row of empty cells at once, wherever they stand', () => {
    const started = Date.now(), empty = '<td></td>'.repeat(24);
    expect(htmlText('<table><tr>' + empty + '<td>Mon</td>' + empty + '<td>8h</td>' + empty + '</tr></table>').text).toMatch(/^Mon [ |]+ 8h$/);
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('reads a row of a thousand empty cells in no time', () => {
    const started = Date.now();
    expect(htmlText('<table><tr><td>Mon</td>' + '<td></td>'.repeat(1000) + '<td>8h</td></tr></table>').text).toMatch(/^Mon .*8h$/);
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('is decoded as the server or the page says', () => {
    const cp1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
    expect(decodeBody(cp1251, 'text/html; charset=windows-1251')).toBe('Привет');
    expect(decodeBody(Buffer.concat([Buffer.from('<meta charset="windows-1251">'), cp1251]), 'text/html')).toContain('Привет');
    expect(decodeBody(Buffer.from('Привет'), 'text/html; charset=none-such')).toBe('Привет');
  });
});
