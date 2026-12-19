import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { secretName, secretRef } from '@flow/shared';

export interface SecretProvider {
  resolve(ref: string): Promise<string>;
}

// Server-side provider for ${secret:name} (AGENTS.md, rule 8): one file per secret,
// owned by the service and readable by nobody else, e.g. Docker secrets on tmpfs.
// The checks run on the opened handle, so a swapped path cannot slip in between.
// TODO(open-question-8): the company's secret store as a second provider.
export function fileSecrets(folder: string): SecretProvider {
  return {
    async resolve(ref) {
      const name = secretName.parse(secretRef.parse(ref).slice(9, -1));
      const handle = await open(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 || info.size < 1 || info.size > 4096)
          throw new Error('Unsafe secret file');
        const value = (await handle.readFile('utf8')).replace(/\r?\n$/, '');
        if (!value || /[\r\n\0]/.test(value)) throw new Error('Invalid secret value');
        return value;
      } finally { await handle.close(); }
    },
  };
}
