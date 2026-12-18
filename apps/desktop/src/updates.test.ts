import { expect, it, vi } from 'vitest';
import { allowedUpdateRequest, updateFeed, updates } from './updates';

it('uses only the configured HTTPS origin and the selected channel', () => {
  expect(updateFeed('https://updates.example.org/flow/', 'pilot')).toBe('https://updates.example.org/flow/pilot/');
  expect(updateFeed('https://updates.example.org/flow', 'stable')).toBe('https://updates.example.org/flow/stable/');
  for (const url of ['file:///tmp', 'http://example.org', 'https://user@host', 'https://host/?key=x', 'https://host/#file']) {
    expect(() => updateFeed(url, 'pilot')).toThrow();
  }
});

it('does not contact an unconfigured endpoint or accept an old response after a channel change', async () => {
  const call = vi.fn(async () => '1.0.1');
  const local = updates('1.0.0', '', () => 'pilot', call);
  expect(local['updates.status']?.()).toMatchObject({ configured: false });
  await expect(local['updates.check']?.()).rejects.toThrow();
  expect(call).not.toHaveBeenCalled();
  let channel: 'pilot' | 'stable' = 'pilot';
  const configured = updates('1.0.0', 'https://updates.example.org/flow/', () => channel, call);
  const pending = configured['updates.check']?.();
  channel = 'stable';
  await expect(pending).rejects.toThrow();
  expect(await configured['updates.check']?.()).toMatchObject({ availableVersion: '1.0.1', channel: 'stable' });
  expect(call).toHaveBeenLastCalledWith('https://updates.example.org/flow/stable/');
});

it('keeps every feed request and redirect on the configured HTTPS channel', () => {
  const feed = 'https://updates.example.org/flow/pilot/';
  expect(allowedUpdateRequest(feed, feed + 'latest-mac.yml?noCache=1')).toBe(true);
  for (const url of ['http://updates.example.org/flow/pilot/a', 'https://outside.example.org/flow/pilot/a',
    'https://updates.example.org:8443/flow/pilot/a', feed + '../stable/latest.yml',
    'https://user@updates.example.org/flow/pilot/a', 'file:///tmp/update.yml']) {
    expect(allowedUpdateRequest(feed, url)).toBe(false);
  }
});
