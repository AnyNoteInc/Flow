import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function checkStorage(root) {
  let databases = 0;
  for (const name of await readdir(root, { recursive: true })) {
    if (!/\.(db|sqlite)(-wal)?$|\.(log|jsonl)$/.test(name)) continue;
    const data = await readFile(join(root, name));
    if (name.endsWith('.db') || name.endsWith('.sqlite')) databases++;
    for (const marker of ['?signature=', 'webhook-waiting/', 'http%3A%2F%2F127.0.0.1%3A', '%3Fsignature%3D']) {
      assert.equal(data.includes(marker), false, 'Resume endpoint leaked into local storage');
    }
  }
  assert.ok(databases >= 3);
}
