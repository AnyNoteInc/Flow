import { z } from 'zod';

// The local rehearsal has exactly one synthetic project and one destination.
// Expanding these literals requires a separate reviewed connector perimeter.
export const deliveryTarget = z.strictObject({
  repository: z.literal('demo/billing'), branch: z.string().regex(/^flow\/payment-[0-9a-f-]{36}$/),
  base: z.literal('main'), channel: z.literal('pay-dev'),
});
export function replayTarget(id: string) {
  return deliveryTarget.parse({ repository: 'demo/billing', branch: 'flow/payment-' + z.uuid().parse(id),
    base: 'main', channel: 'pay-dev' });
}
export const replayIssue = z.string().regex(/^PAY-[1-9][0-9]{0,11}$/);
export function replayMrTitle(issue: string) {
  return replayIssue.parse(issue) + ' · Повторная оплата';
}
export const gitRevision = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const replayMergeRequest = z.strictObject({
  iid: z.int().positive(),
  title: z.string().min(1).max(250),
  url: z.string().regex(/^https:\/\/gitlab\.invalid\/demo\/billing\/-\/merge_requests\/[1-9][0-9]{0,15}$/),
}).refine(value => value.url.endsWith('/' + value.iid));
const result = z.strictObject({
  mode: z.literal('replay'), target: deliveryTarget, commit: gitRevision,
});
export const preparedDraft = result.extend({
  stage: z.literal('draft'), mr: replayMergeRequest, text: z.string().min(1).max(2190),
});
export const delivery = z.discriminatedUnion('stage', [
  result.extend({ stage: z.literal('push') }),
  result.extend({ stage: z.literal('mr'), mr: replayMergeRequest }),
  preparedDraft,
]);
export type Delivery = z.infer<typeof delivery>;
export type DeliveryTarget = z.infer<typeof deliveryTarget>;
export type MergeRequest = z.infer<typeof replayMergeRequest>;

export const pushReceipt = z.strictObject({ ref: z.string(), after: gitRevision, project: z.literal('demo/billing') });
export const gitlabResponse = z.strictObject({
  iid: z.int().positive(), state: z.literal('opened'),
  source_branch: deliveryTarget.shape.branch, target_branch: z.literal('main'), sha: gitRevision,
  title: z.string().min(1).max(250), web_url: z.string().max(180),
});
