import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { eventChannels, requestChannels } from '../../../apps/desktop/src/channels.ts';
import { ipcReplySchema } from '../src/errors.ts';
import { events, requests } from '../src/ipc.ts';

// Read sources directly so a fresh checkout and an unbuilt change are checked identically.
assert.deepEqual([...requestChannels].sort(), Object.keys(requests).sort());
assert.deepEqual([...eventChannels].sort(), Object.keys(events).sort());

const requestShapes = Object.entries(requests).map(([channel, { args, result }]) => [
  channel, z.strictObject({ args, result }),
]);
const contract = z.strictObject({
  requests: z.strictObject(Object.fromEntries(requestShapes)),
  events: z.strictObject(events),
  reply: ipcReplySchema(z.unknown()),
});
const schema = z.toJSONSchema(contract, {
  reused: 'ref',
  override({ jsonSchema }) {
    // Draft 2020-12 forbids empty prefixItems. A zero-argument tuple already has maxItems: 0.
    if (jsonSchema.prefixItems?.length === 0) delete jsonSchema.prefixItems;
  },
});
const snapshot = new URL('../ipc.schema.json', import.meta.url);
const content = JSON.stringify(schema, null, 2) + '\n';
if (process.argv[2] === '--update') {
  await writeFile(snapshot, content);
} else if ((await readFile(snapshot, 'utf8')).replaceAll('\r\n', '\n') !== content) {
  throw new Error('IPC contract changed. Review the changes and run pnpm --filter @flow/shared contract:update.');
}
