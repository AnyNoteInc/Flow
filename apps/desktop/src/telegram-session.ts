import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { stateRecord } from '@flow/integrations';
import type { Redactor } from '@flow/logging';
import { digest } from '@flow/shared';

type Boundary = Pick<Electron.SafeStorage,'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'>;

// Public deterministic fixture material allows the same disposable home to
// reopen offline. This test double must never wrap a real TDLib account.
export function trainingStorage(home: string): Boundary {
  const derive = () => createHash('sha256').update('Flow disposable recording v1\n' + home).digest();
  return {
    async isAsyncEncryptionAvailable() { return true; },
    async encryptStringAsync(plaintext) {
      const key = derive(), nonce = randomBytes(12);
      try {
        const cipher = createCipheriv('aes-256-gcm',key,nonce);
        const body = Buffer.concat([cipher.update(plaintext,'utf8'),cipher.final()]);
        return Buffer.concat([nonce,cipher.getAuthTag(),body]);
      } finally { key.fill(0); }
    },
    async decryptStringAsync(blob) {
      const key = derive();
      try {
        const decipher = createDecipheriv('aes-256-gcm',key,blob.subarray(0,12));
        decipher.setAuthTag(blob.subarray(12,28));
        const value = Buffer.concat([decipher.update(blob.subarray(28)),decipher.final()]);
        try { return { result: value.toString('utf8'), shouldReEncrypt: false }; }
        finally { value.fill(0); }
      } finally { key.fill(0); }
    },
  };
}

export function telegramRecording(home: string, redactor: Redactor, storage: Boundary = trainingStorage(home),
  generate = () => randomBytes(32).toString('hex')) {
  let serial = 0;
  let notify: (() => void) | undefined;
  function lost() {
    const active = !!live;
    close();
    if (active) notify?.();
  }
  let live: { owner: string; session: string; blob: string } | undefined;
  let pending: { owner: string; session: string; ready: Promise<void> } | undefined;
  const record = (owner: string) => stateRecord(home,'telegram',
    createHash('sha256').update('training:' + digest.parse(owner)).digest('hex') + '.bin');
  function close() { serial++; live = pending = undefined; }
  function active(owner?: string, session?: string) {
    if (!live || !owner || !session || live.owner !== owner || live.session !== session) return false;
    try { if (record(owner).read(4096) === live.blob) return true; } catch { /* Closed below. */ }
    lost();
    return false;
  }
  async function unlock(owner: string, session: string, current: () => boolean, ticket: number, create: boolean) {
    const check = () => { if (!current() || ticket !== serial) throw new Error('Inactive profile'); };
    if (!await storage.isAsyncEncryptionAvailable()) throw new Error('Unavailable storage');
    check();
    const file = record(owner);
    let blob = file.read(4096);
    if (!blob && create) {
      const synthetic = digest.parse(generate());
      redactor.protect(synthetic);
      const cipher = await storage.encryptStringAsync(JSON.stringify([owner,synthetic]));
      try {
        check();
        if (!cipher.length || cipher.includes(synthetic)) throw new Error('Unsafe storage');
        blob = cipher.toString('base64');
        if (file.create(blob) !== 'stored') throw new Error('Session exists');
      } finally { cipher.fill(0); }
    }
    if (!blob) throw new Error('Unavailable session');
    const cipher = Buffer.from(blob,'base64');
    try {
      if (blob !== cipher.toString('base64')) throw new Error('Bad recording');
      const { result, shouldReEncrypt } = await storage.decryptStringAsync(cipher);
      check();
      if (shouldReEncrypt || file.read(4096) !== blob) throw new Error('Changed recording');
      const data = JSON.parse(result);
      if (!Array.isArray(data) || data.length !== 2 || data[0] !== owner) throw new Error('Mismatched profile');
      redactor.protect(digest.parse(data[1]));
      live = { owner, session, blob };
    } finally { cipher.fill(0); }
  }
  function open(owner: string, session: string, current: () => boolean, create = false) {
    if (active(owner,session)) {
      const ticket = serial;
      return storage.isAsyncEncryptionAvailable().then(available => {
        if (!available || !current() || ticket !== serial || !active(owner,session)) throw new Error('Storage closed');
      }).catch(() => {
        if (ticket === serial) lost();
        throw new Error('Telegram unavailable');
      });
    }
    if (pending?.owner === owner && pending.session === session) return pending.ready;
    close();
    const ticket = serial;
    const ready = unlock(owner,session,current,ticket,create)
      .catch(() => { throw new Error('Telegram unavailable'); })
      .finally(() => { if (serial === ticket) pending = undefined; });
    pending = { owner, session, ready };
    return ready;
  }
  return { active, open, close, onFailure(fn?: () => void) { notify = fn; } };
}
export type TelegramRecording = ReturnType<typeof telegramRecording>;
