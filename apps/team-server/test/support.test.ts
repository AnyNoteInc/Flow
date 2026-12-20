import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, utimesSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { fileSecrets } from '@flow/config';
import { createRedactor, createSessionLogger } from '@flow/logging';
import type { TeamServerConfig } from '@flow/shared';
import { admin, secretRefs, supportArchive } from '../src/index.js';

const migrations = join(import.meta.dirname, '../../../packages/db/migrations/team');
const canary = { 'n8n-api': 'n8n-canary-' + 'a1'.repeat(20), 'node-bridge': 'bridge-canary-' + 'b2'.repeat(20),
  'team-state-key': 'state-canary-' + 'c3'.repeat(20) };
const config: TeamServerConfig = {
  listen: { host: '127.0.0.1', port: 0 }, tls: null, n8n: { origin: 'http://n8n-main:5678', apiKey: '${secret:n8n-api}' },
  enrollmentHours: 24, stateKey: '${secret:team-state-key}',
  bridge: { host: '127.0.0.1', port: 8789, token: '${secret:node-bridge}' },
  agentHosts: [{ id: 'stand-agent', origin: 'http://127.0.0.1:8790', token: '${secret:agent-host}' }],
};
let root: string;
let home: string;
let secrets: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flow-team-support-'));
  home = join(root, 'home');
  secrets = join(root, 'secrets');
  mkdirSync(join(home, 'logs', 'sessions'), { recursive: true });
  mkdirSync(secrets, { mode: 0o700 });
  // agent-host stays missing: the archive says so without failing.
  for (const [name, value] of Object.entries(canary)) writeFileSync(join(secrets, name), value + '\n', { mode: 0o400 });
});
afterEach(() => { chmodSync(secrets, 0o700); rmSync(root, { recursive: true, force: true }); });

function entries(archive: Buffer) {
  const plain = gunzipSync(archive);
  const found = new Map<string, string>();
  for (let offset = 0; offset + 512 <= plain.length;) {
    const name = plain.subarray(offset, offset + 100).toString('ascii').replace(/\0.*$/s, '');
    if (!name) break;
    const size = parseInt(plain.subarray(offset + 124, offset + 136).toString('ascii'), 8);
    found.set(name, plain.subarray(offset + 512, offset + 512 + size).toString('utf8'));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return { plain, found };
}
/** A session written before the server knew its secrets: the values sit in ordinary text. */
async function leakyLogs() {
  const logger = createSessionLogger(home);
  logger.log('info', 'team.ready', 'Сервер команды принимает запросы', { source: 'team-server', data: { port: 8788 } });
  logger.log('warn', 'team.debug', 'n8n ответил ' + canary['n8n-api'], { source: 'team-server', data: { note: canary['node-bridge'] } });
  await logger.close();
}

it('names every secret reference of the config', () => {
  expect(secretRefs(config)).toEqual(['${secret:n8n-api}', '${secret:team-state-key}', '${secret:node-bridge}', '${secret:agent-host}']);
});

it('masks the config secrets in the logs, keeps references and fails closed', async () => {
  await leakyLogs();
  const redactor = createRedactor();
  const archive = await supportArchive({ home, config, secrets: fileSecrets(secrets), redactor, version: '0.1.0',
    devices: () => [{ revoked: false }, { revoked: true }] });
  expect(archive.path).toMatch(/^logs\/support\/[0-9a-f-]{36}\.tar\.gz$/);
  expect(statSync(join(home, archive.path)).mode & 0o777).toBe(0o600);
  const { plain, found } = entries(readFileSync(join(home, archive.path)));
  expect([...found.keys()]).toEqual(['summary.json', 'config.json', 'sessions.jsonl']);
  for (const value of Object.values(canary)) expect(plain.includes(value)).toBe(false);
  expect(found.get('sessions.jsonl')).toContain('team.debug');
  expect(found.get('sessions.jsonl')).toContain('[скрыто]');
  expect(JSON.parse(found.get('config.json')!).n8n.apiKey).toBe('${secret:n8n-api}');
  const summary = JSON.parse(found.get('summary.json')!);
  expect(summary).toMatchObject({ server: '0.1.0', sessions: 1, lines: 2, devices: { active: 1, revoked: 1 } });
  expect(summary.secrets).toEqual([
    { ref: '${secret:n8n-api}', available: true }, { ref: '${secret:team-state-key}', available: true },
    { ref: '${secret:node-bridge}', available: true }, { ref: '${secret:agent-host}', available: false }]);
  // The system tar reads the same archive.
  expect(execFileSync('tar', ['-tzf', join(home, archive.path)], { encoding: 'utf8' }).trim().split('\n'))
    .toEqual(['summary.json', 'config.json', 'sessions.jsonl']);

  // A redactor that forgets a value must not produce an archive at all.
  const blind = { protect() {}, clean: (value: unknown) => value };
  await expect(supportArchive({ home, config, secrets: fileSecrets(secrets), redactor: blind, version: '0.1.0', devices: () => [] }))
    .rejects.toThrow('A secret value reached the support archive');
  expect(readdirSync(join(home, 'logs', 'support'))).toHaveLength(1);
});

it('builds the archive through the administrator command', async () => {
  await leakyLogs();
  const file = join(root, 'team.json');
  writeFileSync(file, JSON.stringify(config));
  const env = { FLOW_HOME: home, FLOW_TEAM_CONFIG: file, FLOW_SECRETS: secrets, FLOW_MIGRATIONS: migrations };
  const path = await admin(env, 'support', '');
  const { plain, found } = entries(readFileSync(join(home, path)));
  for (const value of Object.values(canary)) expect(plain.includes(value)).toBe(false);
  expect(JSON.parse(found.get('summary.json')!).devices).toEqual({ active: 0, revoked: 0 });
  // The command is audited in a session of its own, again without values.
  const sessions = readdirSync(join(home, 'logs', 'sessions'));
  const audit = sessions.map(name => readFileSync(join(home, 'logs', 'sessions', name), 'utf8')).join('');
  expect(audit).toContain('team.support.created');
  // Retention lists every log folder; the server creates them all.
  for (const name of ['sessions', 'runs', 'codex', 'processes', 'archive']) expect(existsSync(join(home, 'logs', name))).toBe(true);
});

it('masks escaped and URL-encoded forms and the TLS key, and removes old archives', async () => {
  const special = 'p"a/s+s w\\o=rd-' + 'd4'.repeat(12);
  rmSync(join(secrets, 'team-state-key'));
  writeFileSync(join(secrets, 'team-state-key'), special, { mode: 0o400 });
  const pem = '-----BEGIN PRIVATE KEY-----\n' + 'Q'.repeat(64) + '\n' + 'R'.repeat(40) + '==\n-----END PRIVATE KEY-----\n';
  writeFileSync(join(root, 'team.key'), pem, { mode: 0o600 });
  const logger = createSessionLogger(home);
  logger.log('info', 'team.debug', 'вложенный ' + JSON.stringify({ key: special }), { source: 'team-server',
    data: { url: 'https://example.invalid/?k=' + encodeURIComponent(special), line: 'Q'.repeat(64) } });
  await logger.close();
  mkdirSync(join(home, 'logs', 'support'));
  const old = join(home, 'logs', 'support', '00000000-0000-4000-8000-000000000000.tar.gz');
  writeFileSync(old, 'old', { mode: 0o600 });
  utimesSync(old, new Date(Date.now() - 8 * 24 * 3600_000), new Date(Date.now() - 8 * 24 * 3600_000));
  const archive = await supportArchive({ home, config: { ...config, tls: { cert: join(root, 'team.crt'), key: join(root, 'team.key') } },
    secrets: fileSecrets(secrets), redactor: createRedactor(), version: '0.1.0', devices: () => [] });
  const { plain, found } = entries(readFileSync(join(home, archive.path)));
  for (const form of [special, JSON.stringify(special).slice(1, -1), encodeURIComponent(special), 'Q'.repeat(64)])
    expect(plain.includes(form)).toBe(false);
  expect(found.get('sessions.jsonl')).toContain('team.debug');
  expect(existsSync(old)).toBe(false);
});
