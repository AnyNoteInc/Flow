import { expect, it, vi } from 'vitest';
import { createWindowSource } from './source.js';

it('grants one read-only video source by exact owned window id without thumbnails, audio or a fallback', async () => {
  const frame = {};
  const request = { frame, securityOrigin: 'flow://ui', userGesture: true, audioRequested: false, videoRequested: true };
  const window = { isDestroyed: () => false, getMediaSourceId: () => 'window:918:0' };
  const list = vi.fn(async () => [{ id: 'screen:0:0' }, { id: 'window:918:2' }, { id: 'window:918:0' }]);
  const source = createWindowSource({ getSources: list }, window, () => frame, () => true);
  for (const patch of [
    { userGesture: false }, { audioRequested: true }, { videoRequested: false }, { frame: {} }, { securityOrigin: 'flow://staging' },
  ]) expect(await source({ ...request, ...patch })).toBeNull();
  expect(list).not.toHaveBeenCalled();
  expect(await source(request)).toEqual({ video: { id: 'window:918:0', name: 'Окно агента' } });
  expect(list).toHaveBeenCalledWith({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
  expect(await source(request)).toBeNull();
  const noWindow = createWindowSource({ getSources: async () => [{ id: 'screen:0:0' }] }, window, () => frame, () => true);
  expect(await noWindow(request)).toBeNull();
  let stillAllowed = true;
  const revoked = createWindowSource({ getSources: async () => {
    stillAllowed = false;
    return [{ id: window.getMediaSourceId() }];
  } }, window, () => frame, () => stillAllowed);
  expect(await revoked(request)).toBeNull();
});
