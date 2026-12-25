// The Russian cua_repl tree is a tab-indented, numbered view of the current
// window. Never search preview text, the reading pane or other windows for data.
const windowHeader = 'Window: "Входящие", App: Почта.';
const anyWindow = /^[ \t]*(?:\[\d+\][^\S\r\n]*)?(?:AX)?Window\b/im;
const nativeRoot = /^[ \t]*\d+ стандартное окно(?: |$)/im;
const viewer = /^0 стандартное окно Входящие [–—-] (\d+)\s+(?:письмо|письма|писем)(?:, (\d+)\s+непрочитанн(?:ое|ых))?, ID: Mail\.messageViewer\.window\.\d+, Secondary Actions: Raise$/;
const table = /^(\t+)(\d+) таблица Description: письма, ID: Mail\.messageList \(showing (\d+)-(\d+) of (\d+) items\)$/;
const scrollbar = /^полоса прокрутки \(settable, float\) (?:0(?:\.\d+)?|1(?:\.0+)?)$/;
const contradictory = /disclosureButton|Mail\.messageView\.unread|Secondary Actions: Прочитано(?:,|$)/i;
const account = /^(\t+)\d+ row \(selectable, expanded\) Description: Exchange, Secondary Actions: Collapse$/;
const inbox = /^(\t+)\d+ row \(selected\) (?:(\d+), )?(?:Description: )?Входящие$/;

function exchangeCounts(sidebar: string[], title: RegExpExecArray) {
  // Mail flattens section headers and folders to the same level. A selected
  // favorite above Exchange is not proof of the account, even if counts match.
  const sections = sidebar.filter(line => /^\t+\d+ row .*Description: Exchange(?:,|$)/.test(line));
  const selected = sidebar.filter(line => /^\t+\d+ row \([^)]*\bselected\b/.test(line));
  if (sections.length !== 1 || selected.length !== 1) return;
  const depth = account.exec(sections[0]!)?.[1];
  const folder = inbox.exec(selected[0]!);
  if (!depth || folder?.[1] !== depth) return;
  const next = sidebar.indexOf(sections[0]!) + 1;
  const index = sidebar.indexOf(selected[0]!);
  if (index !== next && !(index === next + 1 &&
      /^(\t+)\d+ row \(selectable\) Архив$/.exec(sidebar[next]!)?.[1] === depth)) return;
  if (title[2] && folder[2] && title[2] !== folder[2]) return;
  const total = Number(title[1]);
  const unread = Number(title[2] ?? folder[2] ?? 0);
  if (!Number.isSafeInteger(total) || unread >= total) return;
  return { total, read: total - unread };
}

// These are available actions, not the current state. "Не прочитано" is the
// action to mark a read message as unread. Require it on both the row and cell.
const actions = 'Secondary Actions: Не прочитано, Напомнить, Удалить';
const row = 'row (selectable) ' + actions;
const cell = '\tячейка ' + actions;
const view = '\t\tunknown Mail.messageList.cell.view';
const attachment = '\t\t\tunknown Description: вложенный файл, ID: Mail.messageList.cell.view.attachment';
const labelFirst = /^\t{3}текст ID: Mail\.messageList\.cell\.view\.(\w+), Value: (.+)$/;
const valueFirst = /^\t{3}текст Value: (.+), ID: Mail\.messageList\.cell\.view\.(\w+)$/;
const labels = new Map([
  ['addressLabel', 'sender'], ['subjectLabel', 'subject'], ['dateLabel', 'date'], ['summaryLabel', 'preview'],
]);

function readRow(lines: string[]) {
  if (lines[0] !== row || lines[1] !== cell || lines[2] !== view) return;
  const fields = new Map<string, string>();
  let attached = false;
  for (const line of lines.slice(3)) {
    if (contradictory.test(line)) return;
    if (!attached && line === attachment) { attached = true; continue; }
    // Unknown images, disclosure buttons, extra cells and duplicate or injected
    // labels invalidate this row, including any contradictory unread badge.
    const first = labelFirst.exec(line);
    const last = first ? null : valueFirst.exec(line);
    const key = labels.get(first?.[1] ?? last?.[2] ?? '');
    const value = first?.[2] ?? last?.[1];
    if (!key || !value || fields.has(key) || /\t|Mail\.message|(?:ID|Value|Description|Secondary Actions):/.test(value)) return;
    fields.set(key, value);
  }
  if (fields.size === labels.size) return fields;
}

// undefined means the older AX format. A malformed native view must never
// fall back to interpreting arbitrary strings in an email as legacy AX nodes.
export function localizedMailRows(blocks: string[]) {
  const native = (block: string) => nativeRoot.test(block) || /^Window: "[^"\r\n]*", App: |Mail\.messageViewer\.window\./im.test(block);
  const windows = blocks.filter(block => anyWindow.test(block) || native(block));
  if (windows.length !== 1) return [];
  if (!native(windows[0]!)) return;
  if (blocks.some(block => block !== windows[0] && (contradictory.test(block) || /^[ \t]*\d+ /m.test(block)))) return [];
  const lines = windows[0]!.trimEnd().split(/\r?\n/);
  // The final focus annotation repeats an existing node, sometimes the table.
  if (lines.at(-1)?.startsWith('The focused UI element is ')) lines.pop();
  const header = lines.indexOf(windowHeader);
  const title = viewer.exec(lines[header + 1] ?? '');
  if (header < 0 || !title ||
      lines.filter(line => anyWindow.test(line)).length !== 1 ||
      lines.filter(line => nativeRoot.test(line)).length !== 1 ||
      lines.filter(line => line.includes('ID: Mail.messageViewer.window.')).length !== 1 ||
      lines.filter(line => line.includes('ID: Mail.messageList (')).length !== 1) return [];
  const index = lines.findIndex(line => table.test(line));
  if (index <= header) return [];
  const counts = exchangeCounts(lines.slice(header + 2, index), title);
  if (!counts) return [];
  const match = table.exec(lines[index]!)!;
  const depth = match[1]!.length;
  let id = Number(match[2]);
  const expected = Number(match[4]) - Number(match[3]);
  // One row can represent several messages, so these counts need not be equal.
  if (expected < 1 || Number(match[4]) > Number(match[5]) || Number(match[5]) > counts.total) return [];

  // Verify node order and the list's advertised row count. A line break in a
  // label cannot introduce a second row or make the reading pane part of a row.
  const rows: string[][] = [];
  let boundary: number | undefined;
  for (const line of lines.slice(index + 1)) {
    if (!line) continue;
    const element = /^(\t*)(\d+) (.+)$/.exec(line);
    if (boundary !== undefined) {
      // Check the remaining node IDs even after the scrollbar. A forged end
      // embedded in a preview would otherwise hide a real badge or disclosure.
      if (contradictory.test(line)) return [];
      // Reading-pane text may span unnumbered lines after its first node.
      if (id > boundary && !element && !/^\s*\d+\s|^\t/.test(line)) continue;
    }
    id++;
    if (!element || Number(element[2]) !== id) return [];
    if (boundary !== undefined) {
      continue;
    }
    const level = element[1]!.length - depth;
    if (level <= 0) {
      if (level !== 0 || !scrollbar.test(element[3]!)) return [];
      boundary = id;
      continue;
    }
    if (level === 1) {
      if (!element[3]!.startsWith('row (')) return [];
      rows.push([]);
    }
    if (!rows.length) return [];
    rows.at(-1)!.push('\t'.repeat(level - 1) + element[3]!);
  }
  if (boundary === undefined || boundary === id || rows.length !== expected) return [];
  const result = rows.flatMap(lines => readRow(lines) ?? []);
  return result.length <= counts.read ? result : [];
}
