import {isDeepStrictEqual} from 'node:util';
import {commPost,commThreadKey,type CommChannel,type CommDetail,type CommPost,type CommTarget} from '@flow/shared';
import {mailPage} from './letters.js';
import {mattermostPage} from './mattermost.js';
import {telegramPage} from './telegram.js';

const answers = {
  mail:['Стенд нужен в среду до десяти утра.','Подтверждаю, среда подходит.'],
  telegram:['В субботу в 15:00 будет удобно.','Точно, в субботу в три.'],
  mattermost:['Проверка нужна к пятнице до 16:00.','В пятницу пришлю итог проверки.'],
};
function threads(channel:CommChannel) {
  return (channel==='mail'?[1,2,3]:[2,3,4]).flatMap(i=>(channel==='mail'?mailPage(i):
    channel==='mattermost'?mattermostPage(i):telegramPage(i))?.posts??[]);
}
function reply(anchor:CommPost,index:number,turn:number,at:number) {
  const {target}=anchor;
  const text=answers[target.channel][turn];
  if (!text) return;
  const id=(n:number)=>target.channel==='mail' ? `reply-${index}-${n}@example.invalid` :
    target.channel==='telegram' ? String((40+index*4+n)*1048576) : `reply-${index}-${n}`;
  const externalId=id(turn);
  const dest=target.channel==='mail'?{...target,parent:externalId,references:[...target.references,target.parent,
    ...Array.from({length:turn},(_,i)=>id(i))]}:target.channel==='telegram'?{...target,replyTo:externalId}:target;
  return commPost.parse({...anchor,externalId,target:dest,text,at,revision:1,
    kind:target.channel==='mattermost' && target.space==='channel'?'mention':'message'});
}
export function sampleReply(item:CommDetail,now=Date.now()) {
  const candidates=threads(item.channel);
  const index=candidates.findIndex(p=>commThreadKey(p.target)===commThreadKey(item.target));
  const anchor=candidates[index];
  const previous=item.posts.findLast(p=>!p.self);
  if (!previous || !anchor || !item.posts.some(p=>isDeepStrictEqual(p,anchor))) return;
  const turn=isDeepStrictEqual(anchor,previous)?0:isDeepStrictEqual(reply(anchor,index,0,previous.at),previous)?1:-1;
  if (turn<0) return;
  return reply(anchor,index,turn,Math.max(now,previous.at+1,(item.receipt?.at??0)+1));
}
export function knownReply(target:CommTarget,source?:CommPost) {
  return threads(target.channel).some((anchor,index)=>answers[target.channel].some((_,turn)=>{
    const post=reply(anchor,index,turn,source?.at??0);
    return post && isDeepStrictEqual(post.target,target) && (!source || isDeepStrictEqual(post,source));
  }));
}
