import { z } from 'zod';
import { secretRef } from './files.ts';

// The shared Turborepo cache inside the perimeter (S5-12): turbo's remote cache API (v8)
// served by apps/turbo-cache. Artifacts are signed by the developers' turbo with a key the
// server never sees; the server keeps one artifact per hash and refuses unsigned uploads.
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/);
export const turboCacheTeam = name;
/** A task hash as turbo sends it in the path. */
export const turboArtifactHash = z.string().regex(/^[0-9a-f]{16,64}$/);
/** turbo's x-artifact-tag: a base64 HMAC-SHA256 of the artifact. */
export const turboArtifactTag = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);

export const turboCacheConfig = z.strictObject({
  // TODO(open-question-8): the address and certificate on the real server.
  listen: z.strictObject({ host: z.union([z.literal('127.0.0.1'), z.literal('0.0.0.0'), z.literal('::')]), port: z.int().min(0).max(65535) }),
  tls: z.strictObject({ cert: z.string().min(1).max(4096), key: z.string().min(1).max(4096) }).nullable(),
  /** The only team slug the server answers; turbo sends it as ?slug= (TURBO_TEAM). */
  team: turboCacheTeam,
  /** Each token is a secret reference; write tokens may upload, the others only read. */
  tokens: z.array(z.strictObject({ name, token: secretRef, write: z.boolean() })).min(1).max(32)
    .refine(tokens => new Set(tokens.map(item => item.name)).size === tokens.length, 'Duplicate token name')
    .refine(tokens => new Set(tokens.map(item => item.token)).size === tokens.length, 'Duplicate token reference'),
  maxArtifactMiB: z.int().min(1).max(2048),
  /** Over this total the oldest artifacts are removed after each upload. */
  maxTotalGiB: z.number().positive().max(4096),
  /** Artifacts are removed this long after their upload, read or not. */
  retentionDays: z.int().min(1).max(90),
}).refine(config => config.tls !== null || config.listen.host === '127.0.0.1', 'Without TLS the cache listens on loopback only')
  .refine(config => config.maxArtifactMiB <= config.maxTotalGiB * 1024, 'An artifact cannot exceed the total size');
export type TurboCacheConfig = z.infer<typeof turboCacheConfig>;
