import { z } from 'zod';
import { executionMode } from './execution.ts';

// Syntax only. The selected adapter must authorize the repository, branch,
// destination and returned provider URL before accepting a receipt.
const path = z.string().max(180).regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9._-]*)*$/)
  .refine(value => !value.includes('..') && !value.split('/').some(part => part.endsWith('.lock') || part.endsWith('.')));
export const deliveryTarget = z.strictObject({
  repository: path, branch: path, base: path, channel: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
});
export const gitRevision = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const mergeRequest = z.strictObject({
  iid: z.int().positive(),
  title: z.string().min(1).max(250),
  url: z.httpUrl().max(180).refine(raw => {
    if (!URL.canParse(raw)) return false;
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !/[?#@\\\s]/.test(raw);
  }),
});
const result = z.strictObject({
  mode: executionMode, target: deliveryTarget, commit: gitRevision,
});
export const preparedDraft = result.extend({
  stage: z.literal('draft'), mr: mergeRequest, text: z.string().min(1).max(2190),
});
export const delivery = z.discriminatedUnion('stage', [
  result.extend({ stage: z.literal('push') }),
  result.extend({ stage: z.literal('mr'), mr: mergeRequest }),
  preparedDraft,
]);
export type Delivery = z.infer<typeof delivery>;
export type DeliveryTarget = z.infer<typeof deliveryTarget>;
export type MergeRequest = z.infer<typeof mergeRequest>;

export const pushReceipt = z.strictObject({ ref: z.string(), after: gitRevision, project: path });
export const gitlabResponse = z.strictObject({
  iid: z.int().positive(), state: z.literal('opened'),
  source_branch: path, target_branch: path, sha: gitRevision,
  title: mergeRequest.shape.title, web_url: mergeRequest.shape.url,
});
