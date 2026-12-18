import { desktopCapturer, type BrowserWindow } from 'electron';
import { createWindowSource } from '@flow/screen';
import { isUiDocument } from './ui-protocol';

// TODO(open-question-2): the live display handler stays unregistered until
// the company approves a perimeter. Replay uses only the offline window.
export function liveWindowSource(ui: BrowserWindow, ownedBrowser: BrowserWindow, allowed: () => boolean) {
  const source = createWindowSource(desktopCapturer, ownedBrowser,
    () => !ui.isDestroyed() && isUiDocument(ui.webContents.getURL()) ? ui.webContents.mainFrame : undefined,
    () => allowed() && ui !== ownedBrowser && !ownedBrowser.isDestroyed() &&
      ui.webContents.session !== ownedBrowser.webContents.session);
  return (request: Electron.DisplayMediaRequestHandlerHandlerRequest, reply: (stream: Electron.Streams | null) => void) => {
    void source(request).then(reply, () => reply(null));
  };
}
