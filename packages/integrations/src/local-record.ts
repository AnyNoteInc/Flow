import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Only dedicated subdirectories and core-generated names. Never follow a
// replacement in the simulator's state folders. All writes are create-only.
export function stateRecord(home: string, folder: string, name: string) {
  if (!/^[a-z0-9-]{1,64}$/.test(folder) || !/^[\w-]{1,96}\.(eml|json|bin)$/.test(name)) throw new Error('Bad record name');
  function path() {
    const state = join(home,'state');
    const root = join(state,folder);
    if (!lstatSync(home).isDirectory() || !lstatSync(state).isDirectory()) throw new Error('Unexpected state path');
    try { mkdirSync(root,{ mode: 0o700 }); }
    catch { if (!lstatSync(root).isDirectory()) throw new Error('Unexpected state folder'); }
    return join(root,name);
  }
  function create(body: string) {
    const filename = path();
    let fd: number;
    try { fd = openSync(filename,'wx',0o600); }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'exists' : 'unknown'; }
    try {
      try { writeFileSync(fd,body); fsyncSync(fd); }
      finally { closeSync(fd); }
      return 'stored';
    } catch { return 'unknown'; }
  }
  function read(max = 65536) {
    const filename = path();
    if (!lstatSync(filename,{ throwIfNoEntry: false })?.isFile()) return;
    const fd = openSync(filename,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile() || stats.nlink !== 1 || stats.size > max) return;
      return readFileSync(fd,'utf8');
    } finally { closeSync(fd); }
  }
  return { create, read };
}
