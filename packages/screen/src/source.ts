interface Window {
  isDestroyed(): boolean;
  getMediaSourceId(): string;
}
interface Capturer {
  getSources(options: {
    types: ['window']; thumbnailSize: { width: number; height: number }; fetchWindowIcons: false;
  }): Promise<{ id: string }[]>;
}
interface Request {
  frame: unknown;
  securityOrigin: string;
  userGesture: boolean;
  audioRequested: boolean;
  videoRequested: boolean;
}

// A one-shot source resolver for Electron's display media request handler.
// The trusted core supplies the owned window, never a renderer-provided id.
// Enumeration requests neither thumbnails nor icons from unrelated windows.
export function createWindowSource(capturer: Capturer, target: Window, trustedFrame: () => unknown,
  stillAllowed: () => boolean) {
  const id = target.getMediaSourceId();
  let used = false;
  return async (request: Request) => {
    function valid() {
      return request.frame && request.frame === trustedFrame() && request.securityOrigin === 'flow://ui' &&
        request.videoRequested && !request.audioRequested && request.userGesture && stillAllowed() &&
        !target.isDestroyed() && /^window:[1-9][0-9]*:[0-9]+$/.test(id) && target.getMediaSourceId() === id;
    }
    try {
      if (used || !valid()) return null;
      used = true;
      const sources = await capturer.getSources({
        types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false,
      });
      if (!valid() || sources.filter(item => item.id === id).length !== 1) return null;
      return { video: { id, name: 'Окно агента' } };
    } catch { return null; }
  };
}
