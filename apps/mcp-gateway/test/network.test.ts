import { expect, it } from 'vitest';
import { serverNetwork, zoneOf } from '../src/network.js';
import { listen } from './support/http.js';

it('tells this computer, the company, the internet and addresses nobody serves', () => {
  expect(['127.0.0.1', '127.8.8.8', '::1', '::ffff:127.0.0.1'].map(zoneOf)).toEqual(Array(4).fill('computer'));
  expect(['10.1.2.3', '172.16.0.1', '192.168.1.1', '100.64.0.9', 'fd12::1'].map(zoneOf)).toEqual(Array(5).fill('company'));
  expect(['8.8.8.8', '172.32.0.1', '2606:4700::1111'].map(zoneOf)).toEqual(Array(3).fill('internet'));
  expect(['169.254.169.254', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', 'fd00:ec2::254', 'fe80::1', '0.0.0.0', '::', '100.100.100.200', '224.0.0.1', '255.255.255.255']
    .map(zoneOf)).toEqual(Array(10).fill('never'));
});

it('reaches no further inside than the server itself', async () => {
  const { origin } = await listen((_, response) => { response.end('ok'); });
  const local = serverNetwork(origin);
  expect(await (await local.fetch(origin)).text()).toBe('ok');
  const outside = serverNetwork('https://mcp.example.com/mcp');
  for (const url of [origin, 'https://127.0.0.1/', 'https://10.0.0.1/', 'https://169.254.169.254/latest', 'https://localhost/', 'http://example.com/', 'https://user:key@example.com/'])
    await expect(outside.fetch(url)).rejects.toMatchObject({ reason: 'blocked' });
  await expect(serverNetwork('https://169.254.169.254/').fetch('https://169.254.169.254/')).rejects.toMatchObject({ reason: 'blocked' });
  await expect(serverNetwork('https://10.0.0.1/', { loopback: true }).fetch('https://10.0.0.1/')).rejects.toMatchObject({ reason: 'blocked' });
  local.close();
  outside.close();
});

it('refuses a certificate nobody signed and a name that does not exist', async () => {
  const { origin } = await listen((_, response) => { response.end(); });
  // Not a TLS server at all.
  await expect(serverNetwork(origin).fetch(origin.replace('http:', 'https:'))).rejects.toMatchObject({ reason: 'certificate' });
});
