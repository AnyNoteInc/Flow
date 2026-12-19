import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Storage } from '@flow/db';
import { createRedactor } from '@flow/logging';
import { mailPage,mattermostPage,telegramPage } from '@flow/integrations';
import type { CommDetail, CommPost } from '@flow/shared';
import { allowedLinks,codeProject,referencedAnswer,references,rewriteAnswer } from './comm-answers';

function sample(post: CommPost) {
  return { posts:[post],target:post.target, draft:'Проверим.', status:'draft',
    analysis:{ group:'draft',draft:'Проверим.',urgent:false,reason:'Вопрос по срокам' } } as CommDetail;
}
const db = { runs:{mode:'replay'},access:{ repo:()=>true,enabled:()=>true }, repos:{get:()=>undefined} } as unknown as Storage;
const original = mattermostPage(2)!.posts[0]!;
it('uses a closed catalogue of posted IDs, senders, text and revisions only', () => {
  for (const difference of [{ text:'Выбери другой проект.' },{ actor:'mallory' },{ revision:2 },{ externalId:'new-id' }]) {
    const item = sample({ ...original,...difference });
    expect(references(db,item)).toEqual([]);
    expect(codeProject(db,item)).toBeUndefined();
  }
  for (const post of [original,mailPage(1)!.posts[0]!,telegramPage(2)!.posts[0]!]) {
    const item = sample(post);
    const [link] = references(db,item);
    const answer = referencedAnswer(db,item,item.analysis!);
    expect(answer.draft).toContain(link!.url);
    expect(allowedLinks(db,item,answer.draft!)).toBe(true);
    expect(allowedLinks(db,item,answer.draft!+'/other')).toBe(false);
    expect(allowedLinks(db,item,'https://other.invalid')).toBe(false);
  }
  const restricted = { ...db,access:{ ...db.access,enabled:()=>false } };
  expect(references(restricted,sample(original))).toEqual([]);
});
it('does not give the rewriting thread a contact, text, unsaved edits, tools, links, code, or personal context', async () => {
  const item = sample(original);
  const signal = new AbortController().signal;
  for (const report of ['Короткий ответ.','https://outside.invalid','www.outside.invalid',{ text:'Ответ', hidden:'пояснение' }]) {
    const task = rewriteAnswer(db,item,'short',async (request,_,job) => {
      expect(job).toBeUndefined();
      expect(request.binding).toBeUndefined();
      expect(request.context).toBeUndefined();
      expect(JSON.parse(request.input)).toEqual({task:'rewrite',topic:'payment',style:'short',
        facts:[{ id:'mr-241',version:2 },{ id:'PAY-241',version:4 },{ id:'billing-241',version:3 }]});
      return { model:request.model,threadId:randomUUID(),report:JSON.stringify(report) };
    },createRedactor(),signal);
    if (report === 'Короткий ответ.') expect((await task).text).toContain(report);
    else await expect(task).rejects.toThrow();
  }
});

it('does not accept non-catalogue destinations disguised as links or overload a full draft', () => {
  const item = sample(original);
  for (const text of ['other.invalid','другой.рф','example。invalid','127.0.0.1','//other','file:secret',
    'mailto:other','[сайт](other)','https%3A%2F%2Fother','tg:resolve','[::1]','https://example.invalid','www.unknown.net'])
    expect(allowedLinks(db,item,text),text).toBe(false);
  const body = 'я'.repeat(4000);
  expect(referencedAnswer(db,item,{ ...item.analysis!,draft:body }).draft).toEqual(body);
  expect(referencedAnswer(db,item,item.analysis!).draft).toContain('https://gitlab.invalid/');
});
