import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Seals short values the core must keep across restarts but never store in clear: n8n's resume
 * address of a waiting approval is a capability to continue that execution. The key comes from
 * the secret provider (rule 8); team.db holds only AES-256-GCM ciphertext.
 */
export function sealer(secret: string) {
  if (secret.length < 32) throw new Error('The state key is too short');
  const key = createHash('sha256').update('flow-team-state\0' + secret).digest();
  const encode = (buffer: Buffer) => buffer.toString('base64url');
  return {
    /** `context` binds the value to its owner (the run id): it opens only for the same context. */
    seal(value: string, context: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(context, 'utf8'));
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return ['v1', encode(iv), encode(cipher.getAuthTag()), encode(body)].join('.');
    },
    open(sealed: string, context: string) {
      const [version, iv, tag, body] = sealed.split('.');
      if (version !== 'v1' || !iv || !tag || !body) throw new Error('Invalid sealed value');
      const nonce = Buffer.from(iv, 'base64url');
      const check = Buffer.from(tag, 'base64url');
      if (nonce.length !== 12 || check.length !== 16) throw new Error('Invalid sealed value');
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
      decipher.setAAD(Buffer.from(context, 'utf8'));
      decipher.setAuthTag(check);
      return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
    },
  };
}
export type Sealer = ReturnType<typeof sealer>;
