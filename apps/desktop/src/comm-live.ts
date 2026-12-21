import { randomUUID } from 'node:crypto';
import type { Redactor } from '@flow/logging';
import { commAnalysis, commPreview, commText, graphAgentAnswer, graphAgentTask, type CommAnalysis, type CommDetail, type CommPost, type CommRules, type CommStyle } from '@flow/shared';
import { noExternalLink } from './comm-answers';
import type { GraphAgent } from './summary';

// S6-17.5: how Codex reads a real message. The thread has no tools, code, memory or repository; the
// text of the conversation is data. Its answer is a draft: only the person sends anything.
const manual: CommAnalysis = { group: 'manual', reason: 'Разбор недоступен. Проверьте сообщение самостоятельно.', urgent: false };

/** The person's own rules come before any thread: such a message never goes to Codex. */
export function liveRule(item: CommDetail, rules: CommRules): CommAnalysis | undefined {
  if (rules.review === 'all' || rules.review === item.channel)
    return { group: 'manual', urgent: false, reason: 'По вашему правилу сообщения этого канала вы разбираете сами.' };
}
/** A draft may repeat an address from the conversation, and may not bring one of its own. */
export function ownWords(text: string, item: { posts: readonly Pick<CommPost, 'text'>[] }) {
  const bare = (word: string) => word.replace(/^[«"'(]+|[.,;:!?»"')]+$/gu, '');
  const known = new Set(item.posts.flatMap(post => post.text.split(/\s+/u).map(bare)));
  return noExternalLink(text.split(/\s+/u).filter(word => !known.has(bare(word))).join(' '));
}
function conversation(item: CommDetail) {
  const posts = item.posts.filter(post => post.kind === 'message' || post.kind === 'mention').slice(-6);
  return posts.map(post => ({ from: post.self ? 'я' : 'собеседник', text: post.text.slice(0, 2000) }));
}

export async function analyzeLive(item: CommDetail, agent: GraphAgent, redactor: Redactor, rules: CommRules, signal: AbortSignal): Promise<CommAnalysis> {
  const messages = conversation(item);
  const last = item.posts.findLast(post => !post.self);
  if (!last || last.kind !== 'message' && last.kind !== 'mention') return manual;
  const input = JSON.stringify({ channel: item.channel, subject: item.subject, messages });
  if (redactor.containsSecret(input)) return manual;
  try {
    const task = graphAgentTask.parse({ role: 'analyst', model: 'default', threadId: randomUUID(), output: 'triage', input,
      prompt: 'Разбери последнее сообщение собеседника: нужен ли ответ, насколько срочно, и если можно, предложи черновик от моего имени ' +
        'на языке собеседника. Не обещай сроков и действий, о которых в переписке не сказано.' });
    signal.throwIfAborted();
    const answer = graphAgentAnswer.parse(await agent(task, signal));
    const result = commAnalysis.parse(JSON.parse(answer.report));
    if (answer.model !== task.model || redactor.containsSecret(answer.report) || result.workflow) return manual;
    // A reason or a draft with an address the conversation does not have is not shown.
    if (!ownWords(result.reason, item)) return { ...result, reason: 'Codex разобрал сообщение. Пояснение не показано: в нём посторонний адрес.', ...outside(result, item, rules) };
    return { ...result, ...outside(result, item, rules) };
  } catch (error) {
    if (signal.aborted) throw error;
    return manual;
  }
}
function outside(result: CommAnalysis, item: CommDetail, rules: CommRules): Partial<CommAnalysis> {
  if (!result.draft) return {};
  if (!rules.draftStatus) return { group: 'manual', draft: undefined, reason: 'Нужен ваш ответ. Подготовку черновиков вы отключили.' };
  if (!ownWords(result.draft, item)) return { group: 'manual', draft: undefined, reason: 'Черновик Codex не показан: в нём посторонний адрес или ссылка.' };
  return {};
}

const styles: Record<CommStyle, string> = {
  short: 'коротко, одно или два предложения', detailed: 'подробнее, но без новых фактов', formal: 'в деловом тоне',
};
export async function rewriteLive(item: CommDetail, style: CommStyle, agent: GraphAgent, redactor: Redactor, signal: AbortSignal) {
  if (!item.draft || !['draft', 'failed'].includes(item.status) || item.runId) throw new Error('No draft');
  const input = JSON.stringify({ channel: item.channel, subject: item.subject, messages: conversation(item), draft: item.draft });
  if (redactor.containsSecret(input)) throw new Error('Private conversation');
  const task = graphAgentTask.parse({ role: 'analyst', model: 'default', threadId: randomUUID(), input,
    prompt: 'Перепиши черновик ответа из поля draft: ' + styles[style] + '. Верни только текст получателю, без пояснений и новых обещаний.' });
  signal.throwIfAborted();
  const answer = graphAgentAnswer.parse(await agent(task, signal));
  signal.throwIfAborted();
  const text = commText.max(1500).parse(answer.report);
  if (answer.model !== task.model || redactor.containsSecret(text) || !ownWords(text, item)) throw new Error('Unverified answer');
  return commPreview.parse({ text, links: [] });
}
