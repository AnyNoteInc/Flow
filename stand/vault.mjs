// Runs inside the stand's vault container as root, on a tmpfs volume.
// Reads {"service": {"uid": n, "files": {"name": "value"}}} from stdin and writes one
// directory per service: owned by its user, 0500, files 0400. Values never touch a disk.
// Only the listed services are replaced, so a later call can add the team core's n8n key.
import { chmodSync, chownSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = '/run/flow-secrets';
const name = /^[a-z][a-z0-9.-]{0,63}$/;
const input = JSON.parse(readFileSync(0, 'utf8'));
for (const [service, { uid, files }] of Object.entries(input)) {
  if (!name.test(service) || !Number.isInteger(uid) || uid < 1) throw new Error('Invalid service ' + service);
  const folder = join(root, service);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { mode: 0o700 });
  for (const [file, value] of Object.entries(files)) {
    if (!name.test(file) || typeof value !== 'string' || !value) throw new Error('Invalid secret ' + file);
    const path = join(folder, file);
    writeFileSync(path, value, { mode: 0o400, flag: 'wx' });
    chownSync(path, uid, uid);
  }
  chownSync(folder, uid, uid);
  chmodSync(folder, 0o500);
}
writeFileSync(join(root, '.ready'), '');
