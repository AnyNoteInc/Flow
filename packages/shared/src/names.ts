import { credentialLiteral } from './sensitive.ts';
import { plainInstruction } from './workflows.ts';

/**
 * Text from outside (a comment in a company system, an answer of Codex) as cards, events and drafts
 * may carry it: cut to `max`, links and template markers replaced. Undefined when nothing safe is left.
 */
export function plainText(value: string, max: number) {
  const text = value.replace(/[\p{Cc}]/gu, char => char === '\n' || char === '\t' ? char : ' ')
    .replace(/(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/\S+/gi, '[ссылка]').replace(/\{\{|\$\{/g, '{ ').trim();
  const cut = text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
  return cut && !credentialLiteral(value) && plainInstruction.max(max).safeParse(cut).success ? cut : undefined;
}
