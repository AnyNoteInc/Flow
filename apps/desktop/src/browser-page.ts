/// <reference lib="dom" />
// S7-08: what the core does inside a page of the built-in browser for the agent.
//
// The code below is fixed: the agent never sends script. It runs in an isolated world of the main frame, so the page
// cannot see its state or replace the DOM methods it calls, and it acts on the element a ref names rather than on
// whatever has focus. Password fields are never read or filled for the agent; only the core's sign-in fills them.

/** The isolated world of the core's page script; Electron keeps 999 for its own. */
export const pageWorld = 1001;

export type PageOperation =
  | { op: 'read'; limit: number }
  | { op: 'click'; ref: string }
  | { op: 'type'; ref: string; text: string }
  | { op: 'select'; ref: string; value: string }
  | { op: 'form'; ref: string }
  /** Sends the form only if the page is still at `url` and describes the form exactly as `expected` (JSON of `form`). */
  | { op: 'submit'; ref: string; url: string; expected: string }
  | { op: 'text'; text: string }
  | { op: 'secrets' }
  /** The address and title of the page as the agent may see them. No address: it repeats a password. */
  | { op: 'place' }
  /** Starts watching the document's fields; the core runs it when a page of a tab is ready, before anyone types. */
  | { op: 'watch'; /** The person typed before the script could run: what they changed may be a password. */ early?: true }
  /** Where the sign-in form of the page sends: the core checks the site before it gives the password. */
  | { op: 'signin' }
  /** Fills and sends the sign-in form only if the page and the form's address are still the ones `signin` gave. */
  | { op: 'login'; url: string; action: string; username: string; password: string };

export interface PageField { name: string; label: string; value: string; secret: boolean }
export interface PageForm { action: string; method: 'get' | 'post' | 'dialog'; control: string; fields: PageField[] }
export type PageAnswer =
  | { ok: true; lines?: string[]; truncated?: boolean; form?: PageForm; found?: boolean; rects?: number[][]; width?: number;
    url?: string; action?: string; typed?: string[]; title?: string }
  | { ok: false; error: PageError };
export type PageError = 'ref' | 'secret' | 'kind' | 'submit' | 'form' | 'option' | 'disabled' | 'large' | 'changed' | 'signin' | 'repeated' | 'target';

// The function is turned into text and called with its operation as a JSON literal.
function page(input: PageOperation): PageAnswer {
  // `secrets`: every field that was ever a password stays one, so a page that turns it into text ("show password")
  // does not hand its value over. `values`: what was typed into such fields, so that a copy of it in another field or
  // in anything the page shows is not handed over either; it never leaves this world. Its flag tells a value the page
  // may have used from one that was only passed on the way while typing. `last`: a field's value at the last look.
  // `typed`: what the agent filled or pressed, which the core's sign-in never sends.
  type Last = { value: string; at: number; down: boolean };
  type Store = { refs: Map<string, WeakRef<Element>>; ids: WeakMap<Element, string>; next: number;
    secrets: WeakSet<Element>; values: Map<string, boolean>; last: WeakMap<Element, Last>; typed: WeakSet<Element>;
    /** Looks after the fields of a shadow root too; set once the document is watched. */
    adopt?: (root: Document | ShadowRoot) => void };
  const scope = globalThis as unknown as { flowAgent?: Store };
  const store: Store = scope.flowAgent ??= { refs: new Map(), ids: new WeakMap(), next: 1, secrets: new WeakSet(), values: new Map(), last: new WeakMap(), typed: new WeakSet() };
  const hidden = '(скрыто: похоже на пароль)';
  const flat = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
  const quote = (text: string) => JSON.stringify(text);
  const secretTypes = /(?:^|\s)(?:current-password|new-password|one-time-code)(?:\s|$)/;
  const masked = (node: Element) => {
    const style = getComputedStyle(node) as CSSStyleDeclaration & { webkitTextSecurity?: string };
    return !!style.webkitTextSecurity && style.webkitTextSecurity !== 'none';
  };
  const looksSecret = (node: Element) => (node instanceof HTMLInputElement &&
    (node.type === 'password' || secretTypes.test(node.autocomplete || node.getAttribute('autocomplete') || ''))) ||
    ((node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) && masked(node));
  const remember = (value: string, used: boolean) => {
    if (value.length < 4) return;
    const before = store.values.get(value);
    if (before === undefined && store.values.size >= 50)
      store.values.delete([...store.values].find(([, kept]) => !kept)?.[0] ?? store.values.keys().next().value!);
    store.values.set(value, used || !!before);
  };
  const plainField = (item: Element): item is HTMLInputElement => item instanceof HTMLInputElement && ['text', 'tel'].includes(item.type);
  const mark = (item: Element, typing = false, person = false) => {
    // "Show password" may put another field in place of the password: it holds the same value, or stands beside the
    // password that is hidden now. What the agent types beside one is not the person's
    // password; what the person types there after it may be.
    if (plainField(item) && (store.values.has(item.value) || (typing && (person || !store.typed.has(item)) && [...item.parentElement?.children ?? []].some(other =>
      other !== item && other instanceof HTMLInputElement && other.type === 'password' && !other.getClientRects().length)))) store.secrets.add(item);
    if (!looksSecret(item) && !store.secrets.has(item)) return;
    store.secrets.add(item);
    // Every key gives a value. Only the longest one is kept, or "pass" on the way to a password would hide half the
    // page; but a value that stood for a while, or that the page could have used, is kept when the person goes on.
    const value = (item as HTMLInputElement).value ?? '';
    const last = store.last.get(item);
    if (last?.value !== value) {
      const down = !!last && value.length < last.value.length;
      if (last?.value) {
        const step = typing && (value.startsWith(last.value) || last.value.startsWith(value));
        if (!step || (down && !last.down) || (last.value.length >= 6 && Date.now() - last.at > 2000)) remember(last.value, true);
        else if (!store.values.get(last.value)) store.values.delete(last.value);
      }
      store.last.set(item, { value, at: Date.now(), down });
    }
    remember(value, !typing && last?.value !== value);
  };
  /** The document and the open shadow roots in it: forms made of web components live there. */
  const roots = () => {
    const found: (Document | ShadowRoot)[] = [document];
    for (const root of found) for (const item of root.querySelectorAll('*')) if (item.shadowRoot) found.push(item.shadowRoot);
    return found;
  };
  const everywhere = roots();
  if (!store.adopt) {
    const watched = new WeakSet<Node>();
    // A field is marked the moment it stops looking like a password, and what is typed into a password is kept.
    const observer = new MutationObserver(records => {
      // The same when the page swaps one element for the other: they come and go in one batch, under one name or one for
      // one in one place. A new view in the place of the sign-in form is no such swap: its fields are not passwords.
      const inputs = (nodes: NodeList) => [...nodes].flatMap(node => node instanceof Element ?
        [node, ...node.querySelectorAll('input')].filter((item): item is HTMLInputElement => plainField(item) || (item instanceof HTMLInputElement && item.type === 'password')) : []);
      const secretInput = (item: Element) => looksSecret(item) || store.secrets.has(item);
      const gone = records.flatMap(record => inputs(record.removedNodes)).filter(secretInput);
      const places = new Map<Node, { out: HTMLInputElement[]; in: HTMLInputElement[]; view: boolean }>();
      if (gone.length) for (const record of records) if (record.type === 'childList') {
        const place = places.get(record.target) ?? { out: [], in: [], view: false };
        place.out.push(...inputs(record.removedNodes));
        place.in.push(...inputs(record.addedNodes));
        place.view ||= [...record.removedNodes, ...record.addedNodes].some(node => node instanceof Element &&
          (node.matches('body, main, form, h1') || !!node.querySelector('main, form, h1')));
        places.set(record.target, place);
      }
      const swapped = new Set<Element>();
      for (const place of places.values())
        if (!place.view && place.out.length === 1 && place.in.length === 1 && secretInput(place.out[0]!)) swapped.add(place.in[0]!);
      for (const record of records) {
        if (record.type === 'attributes' && record.target instanceof Element) {
          const old = (record.oldValue ?? '').toLowerCase();
          if ((record.attributeName === 'type' && old === 'password') || (record.attributeName === 'autocomplete' && secretTypes.test(old)))
            store.secrets.add(record.target);
          mark(record.target);
        } else for (const node of record.addedNodes)
          if (node instanceof Element) for (const item of [node, ...node.querySelectorAll('*')]) {
            if (plainField(item) && (swapped.has(item) || gone.some(old => (!!item.name && item.name === old.name) || (!!item.id && item.id === old.id))))
              store.secrets.add(item);
            mark(item);
            if (item.shadowRoot) store.adopt!(item.shadowRoot);
          }
      }
    });
    store.adopt = root => {
      if (watched.has(root)) return;
      watched.add(root);
      for (const item of root.querySelectorAll('*')) {
        mark(item);
        if (item.shadowRoot) store.adopt!(item.shadowRoot);
      }
      observer.observe(root, { subtree: true, childList: true, attributes: true, attributeOldValue: true,
        attributeFilter: ['type', 'autocomplete', 'style', 'class'] });
    };
    const typedIn = (event: Event) => {
      // Outside a web component the event names the component, not its field.
      const field = event.composedPath()[0];
      if (!(field instanceof Element)) return;
      const root = field.getRootNode();
      if (root instanceof ShadowRoot) store.adopt!(root);
      mark(field, true, event.isTrusted);
    };
    const used = () => { for (const value of store.values.keys()) store.values.set(value, true); };
    // A web component that came later is watched before its own "show password" button acts.
    const met = (event: Event) => { for (const item of event.composedPath()) if (item instanceof Element && item.shadowRoot) store.adopt!(item.shadowRoot); };
    for (const name of ['pointerdown', 'focusin', 'keydown', 'click']) document.addEventListener(name, met, true);
    document.addEventListener('input', typedIn, true);
    document.addEventListener('change', event => { typedIn(event); used(); }, true);
    document.addEventListener('keydown', event => { if (event.key === 'Enter') used(); }, true);
    for (const name of ['focusout', 'click', 'submit']) document.addEventListener(name, used, true);
  }
  for (const root of everywhere) {
    store.adopt(root);
    for (const item of root.querySelectorAll('input, textarea')) {
      // Frameworks keep the default value equal to the typed one, so a changed field cannot be told from a prefilled one.
      if (input.op === 'watch' && input.early && plainField(item) && item.value) store.secrets.add(item);
      mark(item);
    }
  }
  // A page repeats a password with other case (text-transform), spacing or percent-encoding: that is the password too.
  const patterns = [...store.values.keys()].map(value => value.trim()).filter(value => value.length >= 4)
    .map(value => new RegExp(value.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&').replace(/\s+/g, '[\\s+]+'), 'giu'));
  const decoded = (text: string) => text.replace(/(?:%[0-9a-f]{2})+/gi, part => { try { return decodeURIComponent(part); } catch { return part; } });
  const known = (text: string) => {
    if (!patterns.length || text.length < 4) return false;
    // An address may hold another one, encoded once more.
    for (let round = 0, form = text; round < 4; round++) {
      if (patterns.some(pattern => form.search(pattern) >= 0)) return true;
      const next = decoded(form);
      if (next === form) return false;
      form = next;
    }
    return false;
  };
  // Every text of the page goes to the agent or on a card through here. The whole text is looked at before it is cut,
  // so that no part of a password stays at the cut.
  const clean = (text: string | null | undefined, max = 200) => known(text ?? '') ? hidden : flat(text).slice(0, max);
  const secret = (node: Element) => store.secrets.has(node) || looksSecret(node) ||
    ((node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) && known(node.value));
  if (input.op === 'watch') return { ok: true };
  // A form's own properties can be shadowed by a field named like them (`<input name="method">`): read the browser's.
  const formGet = <T,>(form: HTMLFormElement, key: 'method' | 'action' | 'target' | 'elements'): T =>
    Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, key)!.get!.call(form) as T;
  const send = (form: HTMLFormElement, used?: HTMLElement | null) => HTMLFormElement.prototype.requestSubmit.call(form, used ?? undefined);
  const shown = (node: Element) => {
    if (node.closest('[aria-hidden="true"],[hidden],[inert]')) return false;
    const style = getComputedStyle(node);
    return style.visibility !== 'hidden' && style.display !== 'none' && node.getClientRects().length > 0;
  };
  let cover: { texts: Set<Node>; above: Set<Node> } | undefined;
  /** The texts of the page that show a known password, also one split over several elements, and all they are inside of. */
  function repeats() {
    if (cover) return cover;
    cover = { texts: new Set(), above: new Set() };
    if (!patterns.length) return cover;
    for (const root of everywhere) {
      const walker = document.createTreeWalker(root === document ? document.body ?? document.documentElement : root, NodeFilter.SHOW_TEXT);
      const parts: { node: Node; end: number }[] = [];
      let joined = '';
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(node.parentNode?.nodeName.toUpperCase() ?? '')) continue;
        const text = node.textContent ?? '';
        if (known(text)) cover.texts.add(node);
        joined += text;
        parts.push({ node, end: joined.length });
      }
      for (const pattern of patterns) {
        let at = 0;
        for (const match of joined.matchAll(pattern)) {
          while (parts[at]!.end <= match.index) at++;
          for (let next = at; next < parts.length && (next === at || parts[next - 1]!.end < match.index + match[0].length); next++) cover.texts.add(parts[next]!.node);
        }
      }
    }
    for (const node of cover.texts)
      for (let parent = node.parentNode; parent && !cover.above.has(parent); parent = parent.parentNode) cover.above.add(parent);
    return cover;
  }
  const control = (node: Element) => node instanceof HTMLInputElement || node instanceof HTMLButtonElement ||
    node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement;
  const submits = (node: Element) =>
    (node instanceof HTMLButtonElement && node.type === 'submit' && !!node.form) ||
    (node instanceof HTMLInputElement && (node.type === 'submit' || node.type === 'image') && !!node.form);
  function role(node: Element): string | undefined {
    const explicit = node.getAttribute('role')?.split(/\s+/)[0];
    if (explicit && ['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'switch', 'textbox', 'combobox', 'searchbox'].includes(explicit))
      return explicit;
    if (node instanceof HTMLAnchorElement && node.hasAttribute('href')) return 'link';
    if (node instanceof HTMLButtonElement || node.tagName === 'SUMMARY') return 'button';
    if (node instanceof HTMLSelectElement) return 'combobox';
    if (node instanceof HTMLTextAreaElement) return 'textbox';
    if (node instanceof HTMLInputElement) {
      if (['submit', 'button', 'reset', 'image'].includes(node.type)) return 'button';
      if (node.type === 'checkbox' || node.type === 'radio') return node.type;
      if (node.type === 'hidden' || node.type === 'file') return undefined;
      return 'textbox';
    }
    if (node instanceof HTMLElement && node.isContentEditable && node.getAttribute('contenteditable') !== null) return 'textbox';
    return undefined;
  }
  function name(node: Element): string {
    const label = node.getAttribute('aria-label');
    if (label) return clean(label);
    const by = node.getAttribute('aria-labelledby');
    if (by) {
      const text = by.split(/\s+/).map(id => document.getElementById(id)?.textContent ?? '').join(' ');
      if (clean(text)) return clean(text);
    }
    const labels = (node as HTMLInputElement).labels;
    if (labels && labels.length) return clean([...labels].map(item => item.textContent).join(' '));
    if (node instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(node.type)) return clean(node.value);
    if (node instanceof HTMLInputElement && node.type === 'image') return clean(node.alt);
    const plain = control(node) && !(node instanceof HTMLButtonElement);
    if (!plain && repeats().above.has(node)) return hidden;
    const text = plain ? '' : clean((node as HTMLElement).innerText ?? node.textContent);
    return text || clean(node.getAttribute('placeholder') || node.getAttribute('title') || node.getAttribute('alt'));
  }
  function ref(node: Element) {
    let id = store.ids.get(node);
    if (!id) {
      id = 'e' + store.next++;
      store.ids.set(node, id);
      store.refs.set(id, new WeakRef(node));
    }
    return id;
  }
  function target(id: string) {
    const node = store.refs.get(id)?.deref();
    return node && node.isConnected && node.ownerDocument === document ? node : undefined;
  }
  function value(node: Element) {
    if (secret(node)) return '';
    if (node instanceof HTMLSelectElement) return clean(node.selectedOptions[0]?.textContent ?? '');
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return clean(node.value, 500);
    return '';
  }
  function owner(node: Element) {
    return node instanceof HTMLFormElement ? node : (node as HTMLInputElement).form ?? node.closest('form');
  }
  const elements = (form: HTMLFormElement) => [...formGet<HTMLFormControlsCollection>(form, 'elements')];
  /** Where the form goes: without its own attribute a button's formAction is the page's address, not the form's. */
  function destination(form: HTMLFormElement, used: Element | null) {
    const method = used?.hasAttribute('formmethod') ? (used as HTMLButtonElement).formMethod : formGet<string>(form, 'method');
    const action = used?.hasAttribute('formaction') ? (used as HTMLButtonElement).formAction : formGet<string>(form, 'action');
    // Without a target of the form or its button, the document's <base target> decides.
    const target = used?.hasAttribute('formtarget') ? (used as HTMLButtonElement).formTarget : formGet<string>(form, 'target') ||
      (document.querySelector('base[target]')?.getAttribute('target') ?? '');
    return { method: (method === 'post' || method === 'dialog' ? method : 'get') as PageForm['method'], action, target };
  }
  /** The answer comes into this tab: `_top` and `_parent` of the top document are the document itself. */
  function sameTab(target: string) {
    const name = target.toLowerCase();
    return !name || name === '_self' || ((name === '_top' || name === '_parent') && window.top === window);
  }
  /** Exactly what the form would send: the entries of FormData, with the button, every selected option and dirname. */
  const typedNames: string[] = [];
  function describe(form: HTMLFormElement, used: Element | null): PageForm | 'large' | 'repeated' | 'target' {
    const fields: PageField[] = [];
    const owned = elements(form);
    typedNames.length = 0;
    for (const [key, entry] of new FormData(form, (used as HTMLElement | null) ?? undefined)) {
      if (fields.length >= 60 || key.length > 200) return 'large';
      if (known(key)) return 'repeated';
      const items = owned.filter(item => (item as HTMLInputElement).name === key);
      const hidden = items.length > 0 && items.every(item => item instanceof HTMLInputElement && item.type === 'hidden');
      // An entry of no plain field (a custom element, a formdata listener) may be a password the script cannot see.
      const plain = (item: Element) => item instanceof HTMLInputElement || item instanceof HTMLSelectElement || item instanceof HTMLTextAreaElement;
      const text = typeof entry === 'string' ? entry : 'файл ' + entry.name;
      const covered = !items.length || items.some(item => secret(item) || !plain(item)) || known(text);
      if (items.some(item => store.typed.has(item)) && !typedNames.includes(key)) typedNames.push(key);
      if (!covered && text.length > 2000) return 'large';
      const shownBy = items.find(item => (item as HTMLInputElement).checked) ?? items[0];
      fields.push({ name: key, label: hidden || !shownBy ? '' : name(shownBy), secret: covered, value: covered ? '' : text });
    }
    const { method, action, target } = destination(form, used);
    // Only into this tab: an answer in another window or frame is out of the guard of the agent's tab, and a target the
    // page sets after the approval would not be seen. Checked again when the form is sent.
    if (method !== 'dialog' && !sameTab(target)) return 'target';
    if (action.length > 2048) return 'large';
    // The card is kept in the database and names both addresses as they are: a password in one of them gets no card.
    if (known(action) || known(location.href)) return 'repeated';
    return { action, method, control: used ? name(used) : '', fields };
  }
  // The page's own setter would let it see the value before the events; the prototype of this world is the browser's.
  function fill(node: HTMLInputElement | HTMLTextAreaElement, text: string) {
    const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    node.focus();
    store.typed.add(node);
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(node, text);
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  }

  if (input.op === 'read') {
    const lines: string[] = [];
    let size = 0;
    let truncated = false;
    const push = (line: string) => {
      if (lines.length >= input.limit || size + line.length > 60_000) { truncated = true; return false; }
      lines.push(line);
      size += line.length + 1;
      return true;
    };
    push('title ' + quote(clean(document.title, 300)));
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let skip: Element | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (skip && skip.contains(node)) continue;
      skip = null;
      if (node.nodeType === Node.TEXT_NODE) {
        const parent = node.parentElement;
        const text = clean(node.textContent, 300);
        if (!text || !parent || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(parent.tagName) || !shown(parent)) continue;
        if (repeats().texts.has(node)) { if (!push('text ' + hidden)) break; continue; }
        if (!push('text ' + quote(text))) break;
        continue;
      }
      const element = node as Element;
      if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME'].includes(element.tagName.toUpperCase())) {
        if (element.tagName === 'IFRAME' && shown(element)) push('frame ' + quote(clean(element.getAttribute('title'))) + ' (не читается)');
        skip = element;
        continue;
      }
      if (/^H[1-6]$/.test(element.tagName) && shown(element)) {
        if (!push('heading ' + quote(name(element)) + ' level=' + element.tagName[1])) break;
        skip = element;
        continue;
      }
      const kind = role(element);
      if (!kind || !shown(element)) continue;
      const parts = [kind, quote(name(element)), '[' + ref(element) + ']'];
      if (secret(element)) parts.push('password');
      else if (kind === 'textbox' || kind === 'combobox' || kind === 'searchbox') parts.push('value=' + quote(value(element)));
      if ((element as HTMLInputElement).checked) parts.push('checked');
      if ((element as HTMLInputElement).disabled) parts.push('disabled');
      if (submits(element)) parts.push('submit');
      if (element instanceof HTMLAnchorElement && element.href) parts.push('-> ' + clean(element.href, 300));
      if (element instanceof HTMLSelectElement)
        parts.push('options=' + quote([...element.options].slice(0, 30).map(option => clean(option.textContent, 80)).join(' | ')));
      if (!push(parts.join(' '))) break;
      if (kind !== 'textbox') skip = element;
    }
    return { ok: true, lines, truncated };
  }
  if (input.op === 'text') {
    if (!patterns.length) return { ok: true, found: (document.body?.innerText ?? '').includes(input.text) };
    // Only in what `read` would show: otherwise the agent could ask for a repeated password letter by letter.
    let text = '';
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(parent.tagName) || !shown(parent)) continue;
      text += repeats().texts.has(node) ? '\0' : (node.textContent ?? '').replace(/[\s\0]+/g, ' ');
    }
    return { ok: true, found: text.replace(/ +/g, ' ').toLowerCase().includes(flat(input.text).toLowerCase()) };
  }
  if (input.op === 'place') return { ok: true, title: clean(document.title, 300), ...(!known(location.href) && { url: location.href.slice(0, 8192) }) };
  if (input.op === 'secrets') {
    // Whatever has a box is painted: a field behind a dialog is marked as hidden or inert and still seen.
    const { texts, above } = repeats();
    const boxes = everywhere.flatMap(root => [...root.querySelectorAll('input, textarea, select')])
      .filter(item => secret(item) || above.has(item) || known(item.getAttribute('placeholder') ?? ''))
      .map(item => item.getBoundingClientRect());
    // A frame is another document this script does not see into: a sign-in in it may show a password as text.
    boxes.push(...everywhere.flatMap(root => [...root.querySelectorAll('iframe, frame, embed, object')]).map(item => item.getBoundingClientRect()));
    for (const item of texts) {
      const range = document.createRange();
      range.selectNodeContents(item);
      boxes.push(...range.getClientRects());
    }
    const rects = boxes.filter(box => box.width > 0 && box.height > 0).map(box => [box.left, box.top, box.width, box.height]);
    return { ok: true, rects, width: window.innerWidth };
  }
  if (input.op === 'signin' || input.op === 'login') {
    // A sign-in form: one shown password field that is not a new password, sent to this window, with nothing the
    // agent filled. Anything else (a confirmation with a password, a form the agent prepared) goes through the Inbox.
    const passwords = [...document.querySelectorAll('input')].filter(item => secret(item) && shown(item) && !item.disabled);
    const password = passwords[0];
    const form = password?.form;
    if (passwords.length !== 1 || !form || /new-password/.test(password.autocomplete || '')) return { ok: false, error: 'signin' };
    const owned = elements(form);
    if (owned.some(item => store.typed.has(item)) || owned.filter(item => secret(item) && !(item as HTMLInputElement).disabled).length !== 1)
      return { ok: false, error: 'signin' };
    // A sign-in names the account: a form with a password only is a confirmation, and those go through the Inbox.
    const fields = owned.filter((item): item is HTMLInputElement => item instanceof HTMLInputElement && shown(item) && !item.disabled);
    const before = fields.slice(0, fields.indexOf(password)).reverse();
    const user = before.find(item => ['text', 'email', 'tel', ''].includes(item.type) && !secret(item));
    if (!user) return { ok: false, error: 'signin' };
    // Everything else is as the page came: nothing ticked, chosen or prefilled since it loaded.
    const changed = owned.some(item => item !== user && item !== password && (
      (item instanceof HTMLInputElement && (item.checked !== item.defaultChecked || (item.type !== 'checkbox' && item.type !== 'radio' && item.value !== item.defaultValue))) ||
      (item instanceof HTMLTextAreaElement && item.value !== item.defaultValue) ||
      (item instanceof HTMLSelectElement && [...item.options].some(option => option.selected !== option.defaultSelected))));
    const { method, action, target } = destination(form, null);
    if (changed || method !== 'post' || !sameTab(target)) return { ok: false, error: 'signin' };
    if (input.op === 'signin') return { ok: true, url: location.href, action };
    if (location.href !== input.url || action !== input.action) return { ok: false, error: 'changed' };
    fill(user, input.username);
    fill(password, input.password);
    store.secrets.add(password);
    // fill() marks both fields as typed, so the same form is not signed in twice without the page loading anew.
    send(form);
    return { ok: true };
  }

  const node = target(input.ref);
  if (!node) return { ok: false, error: 'ref' };
  if ((node as HTMLInputElement).disabled) return { ok: false, error: 'disabled' };
  if (input.op === 'form' || input.op === 'submit') {
    const form = owner(node);
    if (!form) return { ok: false, error: 'form' };
    const used = submits(node) ? node : null;
    const described = describe(form, used);
    if (typeof described === 'string') return { ok: false, error: described };
    if (input.op === 'form') return { ok: true, form: described, url: location.href, typed: [...typedNames] };
    // The check and the send happen in this one run. The page's own formdata listeners do run inside it, as they run
    // when the browser sends a form: what they change is outside what the core can hold (like a request a script sends).
    if (location.href !== input.url || JSON.stringify(described) !== input.expected) return { ok: false, error: 'changed' };
    send(form, used as HTMLElement | null);
    return { ok: true };
  }
  if (secret(node)) return { ok: false, error: 'secret' };
  node.scrollIntoView({ block: 'center', inline: 'nearest' });
  if (input.op === 'click') {
    // A form is sent only through the Inbox: also not by a label of its button or by an element inside the button.
    const label = node.closest('label');
    const button = node.closest('button, input[type=submit], input[type=image]');
    if (submits(node) || (button && submits(button)) || (label?.control && submits(label.control))) return { ok: false, error: 'submit' };
    store.typed.add(node);
    // A label of a password only moves the focus there: the agent put nothing in it.
    if (label?.control && !secret(label.control)) store.typed.add(label.control);
    (node as HTMLElement).click();
    return { ok: true };
  }
  if (input.op === 'type') {
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
      if (node instanceof HTMLInputElement && ['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file', 'hidden', 'range', 'color'].includes(node.type))
        return { ok: false, error: 'kind' };
      fill(node, input.text);
      return { ok: true };
    }
    if (node instanceof HTMLElement && node.isContentEditable) {
      node.focus();
      store.typed.add(node);
      node.textContent = input.text;
      node.dispatchEvent(new InputEvent('input', { bubbles: true, data: input.text, inputType: 'insertText' }));
      return { ok: true };
    }
    return { ok: false, error: 'kind' };
  }
  if (!(node instanceof HTMLSelectElement)) return { ok: false, error: 'kind' };
  const wanted = input.value;
  const option = [...node.options].find(item => item.value === wanted) ?? [...node.options].find(item => flat(item.textContent) === flat(wanted));
  if (!option || option.disabled) return { ok: false, error: 'option' };
  store.typed.add(node);
  node.value = option.value;
  node.dispatchEvent(new Event('input', { bubbles: true }));
  node.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
}

/** The script that performs one operation. The operation is data: JSON is a literal in the script, never code. */
export function pageScript(operation: PageOperation) {
  return '(' + page.toString() + ')(' + JSON.stringify(operation).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029') + ')';
}
