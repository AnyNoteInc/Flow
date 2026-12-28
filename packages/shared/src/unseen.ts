// S8-11: a character nobody sees may hide words from the person who approves the text. Joiners and VS16 count only inside an emoji.
const emoji = /[0-9#*]\uFE0F\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*/gu;
const unseen = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
/** Where an unseen character is, in the person's words. Stored texts of earlier releases may have one: they open and cannot be saved, checked or published. */
export function unseenIssue(value: string): string | undefined {
  const at = value.replace(emoji, found => '-'.repeat(found.length)).replace(/[\n\t]/g, ' ').search(unseen);
  if (at < 0) return;
  const before = value.slice(0, at).replace(/\s+/g, ' ').trimEnd().slice(-20);
  return before ? 'После «' + before + '» есть невидимый символ. Сотрите его.' : 'Текст начинается с невидимого символа. Сотрите его.';
}
