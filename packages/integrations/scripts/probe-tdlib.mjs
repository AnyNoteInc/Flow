import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tdlibProbe } from '../src/tdlib.ts';

const { tdlib } = JSON.parse(await readFile(new URL('../../../versions.json',import.meta.url),'utf8'));
const bytes = Buffer.from('Synthetic component metadata only');
const sha = createHash('sha256').update(bytes).digest('hex');
const sample = { bytes, version: 'fixture' };
const cases = {
  project: tdlibProbe(tdlib,null,null,false),
  missing: tdlibProbe(sample.version,sha,null,true),
  version: tdlibProbe(sample.version,sha,{ ...sample,version: 'other-fixture' },true),
  checksum: tdlibProbe(sample.version,sha,{ ...sample,bytes: new Uint8Array() },true),
  storage: tdlibProbe(sample.version,sha,sample,false),
  offline: tdlibProbe(sample.version,sha,sample,true),
};
for (const [name,status] of Object.entries(cases)) {
  assert.equal(status.reason,name === 'project' ? tdlib === 'TODO' ? 'unpinned' : 'missing' : name);
  assert.ok(!status.native && !status.login);
}
console.log(JSON.stringify(cases,null,2));
