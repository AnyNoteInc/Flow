/** What fits a window of the system on a small screen. */
const maxText = 1400, maxLines = 30;

/** A line too long for one window goes on in the next one, broken between words when it has them. */
function parts(line: string) {
  const found: string[] = [];
  let rest = line;
  while (rest.length > maxText) {
    const near = rest.slice(maxText - 200, maxText).search(/[\s,;:/-][^\s,;:/-]*$/);
    const at = near < 0 ? maxText : maxText - 200 + near + 1;
    found.push(rest.slice(0, at) + ' …');
    rest = '… ' + rest.slice(at);
  }
  return [...found, rest];
}
/** The text of one question for as many windows as it takes. Nothing is left out: whoever agrees has seen all of it (S8-06). */
export function questionPages(text: string): string[] {
  const pages: string[][] = [[]];
  // A line of the native window holds about sixty letters.
  const lines = (page: string[]) => page.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 60)), 0);
  for (const line of text.split('\n').flatMap(parts)) {
    const page = pages.at(-1)!;
    if (page.length && (page.join('\n').length + line.length >= maxText || lines([...page, line]) > maxLines)) pages.push([line]);
    else page.push(line);
  }
  return pages.map(page => page.join('\n').trim()).filter(Boolean);
}
export const oneWindow = (text: string) => questionPages(text).length < 2;
export const pageMark = (index: number, count: number) => count > 1 ? 'Окно ' + (index + 1) + ' из ' + count : '';
