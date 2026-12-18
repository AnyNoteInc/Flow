import { serveUi, uiResource } from './ui-protocol';

export function isolateSession(renderer: Electron.Session) {
  renderer.protocol.handle('flow', serveUi);
  renderer.setPermissionCheckHandler(() => false);
  renderer.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  renderer.setDevicePermissionHandler(() => false);
  renderer.on('will-download', event => event.preventDefault());
  renderer.webRequest.onBeforeRequest(({ url }, reply) => reply({ cancel: !uiResource(url) }));
}

export function isolateWindow(contents: Electron.WebContents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
}
