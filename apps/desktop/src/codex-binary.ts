import { join } from 'node:path';
import { app } from 'electron';

declare const QA_COMPANY: string;

/**
 * S6-17.7: the app-server script of the company rehearsal build, empty in every other build. That build
 * runs the live wiring in a consumed test profile: secrets stay in memory, the network is loopback only.
 */
export const rehearsalCodex = typeof QA_COMPANY === 'string' ? QA_COMPANY : '';

/** The pinned Codex of this application, never one from PATH. */
export function codexBinary() {
  return rehearsalCodex || join(app.isPackaged ? process.resourcesPath : join(__dirname, '..', 'vendor'),
    'codex', 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
}
