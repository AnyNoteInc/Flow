import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mattermostPage, mailPage, telegramPage } from '@flow/integrations';
import type { Storage } from '@flow/db';
import type { Redactor } from '@flow/logging';
import { decodeEscapes, commLink, commPreview, commText, graphAgentTask, graphAgentAnswer, plainInstruction, type CommAnalysis,
  type CommDetail, type CommRules, type CommLink, type CommStyle, type SourceKind } from '@flow/shared';
import { localProject } from './access';
import { repoAvailability } from './repositories';
import type { GraphAgent } from './summary';

// Only complete pinned incoming records select a local case. No URL, project,
// file, recipient or tool name is taken from message text or model output.
const catalogue = {
  payment: {
    post: mattermostPage(2)!.posts[0]!,
    links: [
      { kind:'mr', id:'mr-241', version:2, title:'MR !241 · Повторная оплата',
        url:'https://gitlab.invalid/demo/billing/-/merge_requests/241', summary:'Исправление подготовлено. Проверка на учебном стенде ещё идёт.' },
      { kind:'issue', id:'PAY-241', version:4, title:'Задача PAY-241',
        url:'https://jira.invalid/browse/PAY-241', summary:'Ожидается подтверждение проверки оплаты.' },
      { kind:'error', id:'billing-241', version:3, title:'Ошибка Sentry · 241',
        url:'https://sentry.invalid/issues/241', summary:'Зафиксирована повторная оплата одного заказа.' },
    ],
  },
  environment: { post: mailPage(1)!.posts[0]!, links: [
    { kind:'document', id:'test-stand', version:2, title:'Готовность стенда',
      url:'https://docs.invalid/stand/2',summary:'Время открытия объявят по результатам проверки.' },
  ] },
  release: { post: telegramPage(2)!.posts[0]!, links: [
    { kind:'document', id:'release-2.4', version:1, title:'План релиза 2.4',
      url:'https://docs.invalid/releases/2.4/1',summary:'Дата зависит от результатов тестирования.' },
  ] },
} as const;
const source = { mr:'gitlab', issue:'jira', error:'sentry' } satisfies Record<string,SourceKind>;
const cases = Object.keys(catalogue) as Array<keyof typeof catalogue>;
function match(item: CommDetail) {
  return cases.find(id => isDeepStrictEqual(catalogue[id].post,item.posts.findLast(post => !post.self)));
}
export function references(db: Storage, item: CommDetail): CommLink[] {
  const name = match(item);
  if (!name || db.runs.mode !== 'replay' || item.runId) return [];
  return catalogue[name].links.flatMap(raw => {
    const link = commLink.parse(raw);
    if (link.kind !== 'document' && (!db.access.repo(localProject.id) || !db.access.enabled(source[link.kind]))) return [];
    return [link];
  });
}
export function codeProject(db: Storage,item: CommDetail) {
  if (match(item) !== 'payment' || !references(db,item).some(row => row.kind === 'issue')) return;
  const project = db.repos.get('catalog-api');
  if (!project || repoAvailability(project) !== 'available' || !project.agents.includes('analyst')) return;
  return project;
}
function attach(text: string, links: CommLink[]) {
  // Include a single primary reference by default. Other links are offered
  // in the explanation for explicit insertion by the user.
  const link = links.find(link => link.kind === 'mr' || link.kind === 'document');
  const extended = link && commText.safeParse(text + '\n\n' + link.url);
  return extended && extended.success ? extended.data : commText.parse(text);
}
export function manualByRule(item: CommDetail,rules: CommRules): CommAnalysis | undefined {
  if (!match(item)) return;
  if (rules.review === 'all' || rules.review === item.channel)
    return { group:'manual',urgent:false,reason:'Ручное правило для учебных клиентов имеет приоритет перед черновиком статуса.' };
  if (!rules.draftStatus)
    return { group:'manual',urgent:false,reason:'Вы отключили подготовку черновиков для вопросов о статусе.' };
}
export function referencedAnswer(db: Storage, item: CommDetail, analysis: CommAnalysis) {
  if (!analysis.draft) return analysis;
  return { ...analysis, draft: attach(analysis.draft,references(db,item)) };
}
export function allowedLinks(db: Storage,item: CommDetail,text: string) {
  const mr = item.target.channel === 'mattermost' && item.target.root.startsWith('mr-');
  // A service draft is additionally checked against its immutable MR receipt.
  const links = mr ? [] : references(db,item);
  const residue = text.split(/\s+/u).filter(part =>
    !(mr && /^https:\/\/gitlab\.invalid\/demo\/billing\/-\/merge_requests\/[1-9][0-9]*$/.test(part)) &&
    !links.some(link => link.url === part)).join(' ');
  return noExternalLink(residue);
}
export function noExternalLink(value: string) {
  const plain = decodeEscapes(decodeEscapes(value)).normalize('NFKC').replace(/[。｡]/gu,'.');
  return !/(?:[\\/]{2}|@|[a-z][a-z0-9+.-]{0,40}:\S|\][\s]*[([]|<[^>]+>|[\p{L}\p{N}]\.(?:[\p{L}-]{2,}|xn--\w+)|(?:\d+\.){3}\d+|\[[a-f0-9:]+:\w*\])/iu.test(plain);
}
export async function rewriteAnswer(db: Storage,item: CommDetail,style: CommStyle,agent: GraphAgent,
  redactor: Redactor,signal: AbortSignal) {
  const topic = match(item);
  if (!topic || !item.draft || !['draft','failed'].includes(item.status) || item.runId || item.analysis?.group !== 'draft')
    throw new Error('No draft');
  const links = references(db,item);
  const facts = links.map(({ id,version }) => ({id,version}));
  const task = graphAgentTask.parse({ role:'analyst',threadId:randomUUID(),model:'replay-triage',
    prompt:'Дай новый вариант ответа в выбранном стиле. Только текст получателю. Без пояснений, адресов, ссылок и действий.',
    input:JSON.stringify({ task:'rewrite',topic,style,facts }) });
  signal.throwIfAborted();
  const response = graphAgentAnswer.parse(await agent(task,signal));
  signal.throwIfAborted();
  const text = plainInstruction.max(1200).parse(JSON.parse(response.report));
  if (response.model !== task.model || redactor.containsSecret(text) || !isDeepStrictEqual(links,references(db,item)) ||
      !noExternalLink(text)) throw new Error('Unverified answer');
  return commPreview.parse({ text:attach(text,links), links });
}
