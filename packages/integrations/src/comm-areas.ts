import { isDeepStrictEqual } from 'node:util';
import { runId, type CommunicationTarget, messageTrigger, type CommChannel, type CommPost, type MessageTrigger } from '@flow/shared';
import { noticeBot,mattermostPage } from './mattermost.js';
import { mailPage } from './letters.js';
import { telegramPage } from './telegram.js';

// Only these subscriptions and areas can be simulated. Workflow parameters
// never select an account, an endpoint, a recipient or a raw chat ID.
export function sampleArea(channel:CommChannel) {
  const post = channel === 'mattermost' ? mattermostPage(2)!.posts[0]! :
    channel === 'mail' ? mailPage(1)!.posts[0]! : telegramPage(3)!.posts[0]!;
  const scope = { mattermost:'pay-dev',mail:'stand',telegram:'meeting' }[channel];
  const trigger = messageTrigger.parse({kind:'message',source:channel,connection:post.target.connection,scope});
  return {trigger,post};
}
export function recordedArea(input:MessageTrigger,post?:CommPost) {
  const sample = sampleArea(input.source);
  return isDeepStrictEqual(sample.trigger,input) && (!post || isDeepStrictEqual(post,sample.post));
}

export function recordedNoticeTarget(target:CommunicationTarget) {
  return target.target==='notice' && target.connection===noticeBot.connection && target.room==='pay-dev';
}
export function noticeDestination(run:string) {
  return {...noticeBot,room:'pay-dev',root:'notice-'+runId.parse(run),space:'channel',sender:'bot'} as const;
}
export function noticeRequest(run:string,at:number):CommPost {
  const target = noticeDestination(run);
  return {target,externalId:target.root,revision:1,actor:'workflow',author:'Учебный процесс',
    at,subject:'Уточнение срока',text:'Нужно запросить срок в канале проекта.',kind:'service',self:false};
}
