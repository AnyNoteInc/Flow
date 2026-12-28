import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { fileSecrets } from '@flow/config';
import { turboCacheConfig, type TurboCacheConfig } from '@flow/shared';
import { startTurboCache, type TurboCache } from '../src/index.js';

const writer = 'w'.repeat(40);
const reader = 'r'.repeat(40);
const tag = 'A'.repeat(43) + '=';
const config: TurboCacheConfig = {
  listen: { host: '127.0.0.1', port: 0 }, tls: null, team: 'flow', maxArtifactMiB: 1, maxTotalGiB: 1, retentionDays: 7,
  tokens: [{ name: 'developers', token: '${secret:turbo-write}', write: true }, { name: 'ci', token: '${secret:turbo-read}', write: false }],
};
let root: string;
let folder: string;
let cache: TurboCache;
let logs: string[];

async function start(overrides: Partial<TurboCacheConfig> = {}, now?: () => number, discardMs?: number) {
  cache = await startTurboCache({ config: turboCacheConfig.parse({ ...config, ...overrides }), folder, secrets: fileSecrets(join(root, 'secrets')),
    logger: { log: (level, event, msg, context) => logs.push(JSON.stringify({ level, event, msg, context })) }, now, discardMs });
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'flow-turbo-cache-'));
  folder = join(root, 'cache');
  mkdirSync(join(root, 'secrets'), { mode: 0o700 });
  writeFileSync(join(root, 'secrets', 'turbo-write'), writer, { mode: 0o400 });
  writeFileSync(join(root, 'secrets', 'turbo-read'), reader, { mode: 0o400 });
  logs = [];
  await start();
});
afterEach(async () => {
  await cache?.close();
  rmSync(root, { recursive: true, force: true });
});
const url = (path: string) => 'http://127.0.0.1:' + cache.port + path;
function call(path: string, token: string | undefined, init: RequestInit = {}) {
  return fetch(url(path), { ...init, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...init.headers as Record<string, string> } });
}
const put = (hash: string, body: string | Buffer, token = writer, headers: Record<string, string> = { 'x-artifact-tag': tag, 'x-artifact-duration': '420' }) =>
  call('/v8/artifacts/' + hash + '?slug=flow', token, { method: 'PUT', body, headers: { 'content-type': 'application/octet-stream', ...headers } });

it('answers turbo: status, miss, signed upload, hit with tag and duration, events', async () => {
  expect(await (await call('/v8/artifacts/status?slug=flow', reader)).json()).toEqual({ status: 'enabled' });
  expect((await call('/v8/artifacts/0123456789abcdef?slug=flow', reader)).status).toBe(404);
  expect((await call('/v8/artifacts/0123456789abcdef?slug=flow', reader, { method: 'HEAD' })).status).toBe(404);
  const upload = await put('0123456789abcdef', Buffer.from('artifact bytes'));
  expect(upload.status).toBe(202);
  expect(await upload.json()).toEqual({ urls: [] });
  const hit = await call('/v8/artifacts/0123456789abcdef?slug=flow', reader);
  expect(hit.status).toBe(200);
  expect(hit.headers.get('x-artifact-tag')).toBe(tag);
  expect(hit.headers.get('x-artifact-duration')).toBe('420');
  expect(Buffer.from(await hit.arrayBuffer()).toString()).toBe('artifact bytes');
  const head = await call('/v8/artifacts/0123456789abcdef?slug=flow', reader, { method: 'HEAD' });
  expect([head.status, head.headers.get('content-length')]).toEqual([200, '14']);
  expect((await call('/v8/artifacts/events?slug=flow', reader, { method: 'POST', body: '[{"hash":"x"}]' })).status).toBe(200);
  expect(await (await call('/v1/stats?slug=flow', reader)).json()).toMatchObject({ hits: 2, misses: 2, stored: 1 });
  expect(JSON.stringify(logs)).not.toContain(writer);
});

it('refuses missing or wrong tokens, other teams, read-only uploads and unsigned artifacts', async () => {
  expect(await (await call('/v1/health', undefined)).json()).toEqual({ ok: true });
  expect((await call('/v1/stats?slug=flow', undefined)).status).toBe(401);
  expect((await call('/v8/artifacts/status?slug=flow', undefined)).status).toBe(401);
  expect((await call('/v8/artifacts/status?slug=flow', 'x'.repeat(40))).status).toBe(401);
  expect((await call('/v8/artifacts/status?slug=other', reader)).status).toBe(403);
  expect((await call('/v8/artifacts/status', reader)).status).toBe(403);
  expect((await call('/v8/artifacts/status?teamId=team_flow', reader)).status).toBe(200);
  expect((await put('0123456789abcdef', 'bytes', reader)).status).toBe(403);
  expect((await put('0123456789abcdef', 'bytes', writer, {})).status).toBe(400);
  expect((await put('0123456789abcdef', 'bytes', writer, { 'x-artifact-tag': 'not a tag' })).status).toBe(400);
  expect((await call('/v8/artifacts/..%2Fsecrets?slug=flow', reader)).status).toBe(404);
  expect((await call('/v8/artifacts/ABCDEF0123456789?slug=flow', reader)).status).toBe(404);
  expect(readdirSync(folder)).toEqual([]);
  expect(logs.filter(line => line.includes('cache.refused')).length).toBeGreaterThanOrEqual(6);
  expect(JSON.stringify(logs)).not.toMatch(/x{40}|r{40}|w{40}/);
});

it('keeps the first artifact of a hash and refuses oversized uploads', async () => {
  expect((await put('fedcba9876543210', 'first')).status).toBe(202);
  expect((await put('fedcba9876543210', 'second', writer, { 'x-artifact-tag': 'B'.repeat(43) + '=' })).status).toBe(202);
  const hit = await call('/v8/artifacts/fedcba9876543210?slug=flow', reader);
  expect([hit.headers.get('x-artifact-tag'), await hit.text()]).toEqual([tag, 'first']);
  expect(logs.some(line => line.includes('cache.kept'))).toBe(true);
  expect((await put('1111111111111111', Buffer.alloc(1024 * 1024 + 1))).status).toBe(413);
  expect(readdirSync(folder)).toEqual(['fedcba9876543210']);
});

const mib = 1024 * 1024;
/** Sends the whole body before reading a byte of the answer, unlike fetch; stops when the server closes. */
function sendThenRead(path: string, method: string, declared: number, sent = declared) {
  return new Promise<{ answer: string; error: string; written: number }>(resolve => {
    const socket = connect({ port: cache.port, host: '127.0.0.1', allowHalfOpen: true });
    let answer = '';
    let error = '';
    let written = 0;
    socket.pause();
    socket.on('error', (failure: NodeJS.ErrnoException) => { error = failure.code ?? 'error'; });
    socket.on('data', chunk => { answer += chunk.toString(); });
    socket.on('end', () => socket.end());
    socket.on('close', () => resolve({ answer, error, written }));
    socket.write([method + ' ' + path + '?slug=flow HTTP/1.1', 'host: cache', 'authorization: Bearer ' + writer, 'x-artifact-tag: ' + tag,
      'content-length: ' + declared, '', ''].join('\r\n'));
    const next = () => {
      if (written >= sent) { socket.resume(); return; }
      const part = Buffer.alloc(Math.min(mib, sent - written));
      socket.write(part, failure => { if (!failure) { written += part.length; next(); } });
    };
    next();
  });
}

it('delivers the refusal to a client that is still sending the body', async () => {
  for (const [path, size] of [['/v8/artifacts/1111111111111111', mib + 1], ['/v8/artifacts/1111111111111111', 20 * mib], ['/v8/artifacts/events', mib]] as const) {
    const { answer, error } = await sendThenRead(path, path.endsWith('events') ? 'POST' : 'PUT', size);
    expect([answer.split('\r\n')[0], error]).toEqual(['HTTP/1.1 413 Payload Too Large', '']);
    expect(answer).toMatch(/connection: close/i);
    expect(answer).toContain('{"error":{"code":"size","message":"size"}}');
  }
  expect(readdirSync(folder)).toEqual([]);
});

it('stops reading a refused body at the size and time limits', async () => {
  const huge = await sendThenRead('/v8/artifacts/1111111111111111', 'PUT', 1024 * mib);
  expect(huge.written).toBeGreaterThan(32 * mib);
  expect(huge.written).toBeLessThan(128 * mib);
  await cache.close();
  await start({}, undefined, 200);
  // The rest of the declared body never comes: the server closes on its own.
  const stalled = await sendThenRead('/v8/artifacts/1111111111111111', 'PUT', 2 * mib, 1000);
  expect([stalled.answer.split('\r\n')[0], stalled.error]).toEqual(['HTTP/1.1 413 Payload Too Large', '']);
  expect(readdirSync(folder)).toEqual([]);
});

it('does not follow a planted link and prunes old artifacts and stale uploads', async () => {
  writeFileSync(join(root, 'outside'), '{"tag":"' + tag + '"}\nsecret');
  symlinkSync(join(root, 'outside'), join(folder, 'aaaaaaaaaaaaaaaa'));
  expect((await call('/v8/artifacts/aaaaaaaaaaaaaaaa?slug=flow', reader)).status).toBe(404);
  expect((await put('2222222222222222', 'old')).status).toBe(202);
  expect((await put('3333333333333333', 'fresh')).status).toBe(202);
  writeFileSync(join(folder, '.upload-left'), 'partial');
  const past = new Date(Date.now() - 8 * 86_400_000);
  for (const name of ['2222222222222222', '.upload-left']) utimesSync(join(folder, name), past, past);
  expect(await cache.prune()).toBe(1);
  expect(readdirSync(folder).sort()).toEqual(['3333333333333333', 'aaaaaaaaaaaaaaaa']);
  expect(readFileSync(join(folder, '3333333333333333'), 'utf8')).toContain('fresh');
  // The period counts from the upload: an artifact turbo keeps asking for but cannot verify still goes.
  utimesSync(join(folder, '3333333333333333'), past, past);
  expect((await call('/v8/artifacts/3333333333333333?slug=flow', reader)).status).toBe(200);
  expect(await cache.prune()).toBe(1);
});

it('removes the oldest artifacts over the total limit', async () => {
  await cache.close();
  await start({ maxTotalGiB: 0.001 });
  const part = Buffer.alloc(400 * 1024, 1);
  expect((await put('4444444444444444', part)).status).toBe(202);
  const past = new Date(Date.now() - 3_600_000);
  utimesSync(join(folder, '4444444444444444'), past, past);
  expect((await put('5555555555555555', part)).status).toBe(202);
  expect((await put('6666666666666666', part)).status).toBe(202);
  expect(readdirSync(folder).sort()).toEqual(['5555555555555555', '6666666666666666']);
  expect(logs.some(line => line.includes('cache.evicted'))).toBe(true);
  expect(turboCacheConfig.safeParse({ ...config, maxArtifactMiB: 2048, maxTotalGiB: 1 }).success).toBe(false);
});

it('closes the file when a client hangs up during a download, and a second link is a miss', async () => {
  expect((await put('7777777777777777', Buffer.alloc(900 * 1024, 2))).status).toBe(202);
  const open = () => readdirSync('/dev/fd').length;
  const before = open();
  for (let n = 0; n < 20; n++) {
    await new Promise<void>(resolve => {
      const req = request({ host: '127.0.0.1', port: cache.port, path: '/v8/artifacts/7777777777777777?slug=flow',
        headers: { authorization: 'Bearer ' + reader } }, res => { res.once('data', () => { req.destroy(); resolve(); }); });
      req.on('error', () => resolve()).end();
    });
  }
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(open() - before).toBeLessThan(5);
  linkSync(join(folder, '7777777777777777'), join(root, 'second'));
  expect((await call('/v8/artifacts/7777777777777777?slug=flow', reader)).status).toBe(404);
});

it('refuses short tokens and a cache without TLS beyond loopback', async () => {
  await cache.close();
  writeFileSync(join(root, 'secrets', 'short'), 'short', { mode: 0o400 });
  await expect(start({ tokens: [{ name: 'short', token: '${secret:short}', write: true }] })).rejects.toThrow('too short');
  expect(turboCacheConfig.safeParse({ ...config, listen: { host: '0.0.0.0', port: 8786 } }).success).toBe(false);
  expect(turboCacheConfig.safeParse({ ...config, tokens: [config.tokens[0], { ...config.tokens[0], name: 'other' }] }).success).toBe(false);
  cache = undefined as unknown as TurboCache;
});
