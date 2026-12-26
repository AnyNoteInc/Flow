import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { workflowDocument } from '@flow/shared';

/** A process an older «Поток» saved for the channels it had (S8-03). */
export function oldConversation(id = 'question') {
  return workflowDocument.parse({ ...JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/shared/test/fixtures/conversation.json'), 'utf8')), id });
}
