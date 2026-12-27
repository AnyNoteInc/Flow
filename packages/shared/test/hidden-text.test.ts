import { expect, it } from 'vitest';
import { addressShown, serverFileProblem, visible } from '../src/index.js';

const invisible = ['\u00ad', '\u034f', '\u115f', '\u17b4', '\u180b', '\u200b', '\u200d', '\u2060', '\u3164', '\ufe00', '\ufe0f', '\ufeff', '\uffa0', '\u{e0001}', '\u{e0041}', '\u{e0100}'];
const code = (letter: string) => '⟨U+' + letter.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0') + '⟩';

it('refuses a server whose text holds something nobody sees (S8-06)', () => {
  const problem = (config: object) => serverFileProblem({ mcp_servers: { test: config } });
  for (const letter of invisible) {
    expect(problem({ command: 'ru' + letter + 'n' }), code(letter)).toContain('невидимые');
    expect(problem({ command: 'run', args: ['a' + letter + 'b'] }), code(letter)).toContain('невидимые');
    expect(problem({ command: 'run', env: { MODE: 'a' + letter } }), code(letter)).toContain('невидимые');
    expect(problem({ url: 'https://docs.example.test/' + letter }), code(letter)).toBeDefined();
    expect(problem({ url: 'https://docs.example.test/', http_headers: { 'X-Tenant': 'a' + letter } }), code(letter)).toBeDefined();
  }
  expect(problem({ command: 'run', args: ['--title', 'Отчёт за май'] })).toBeUndefined();
});

it('marks what nobody sees on a card and leaves emoji as they are (S8-06)', () => {
  for (const letter of invisible) expect(visible('a' + letter + 'b')).toBe('a' + code(letter) + 'b');
  for (const text of ['Готово ✅', 'Люблю ❤️ и 👩‍💻', '1️⃣ 🇷🇺 👍🏽', '🏴󠁧󠁢󠁥󠁮󠁧󠁿']) expect(visible(text)).toBe(text);
  // An emoji does not carry a hidden text behind it.
  expect(visible('❤️\ufe0f\u{e0041}')).toBe('❤️⟨U+FE0F⟩⟨U+E0041⟩');
  expect(visible('🏴\u{e0041}\u{e007f}')).toBe('🏴⟨U+E0041⟩⟨U+E007F⟩');
});

it('names the host as the network does when it is written in another alphabet (S8-06)', () => {
  expect(addressShown('https://docs.example.test:8443/Mcp?x=1')).toBe('https://docs.example.test:8443/Mcp?x=1');
  expect(addressShown('https://Docs.example.test:443/mcp')).toBe('https://Docs.example.test:443/mcp');
  expect(addressShown('https://раураl.example.test/mcp')).toMatch(/^https:\/\/раураl\.example\.test\/mcp \(xn--[a-z0-9-]+\.example\.test\)$/);
  expect(addressShown('https://%64ocs.example.test/')).toBe('https://%64ocs.example.test/ (docs.example.test)');
});

it('refuses variables and headers too long to be shown whole (S8-06)', () => {
  const problem = (config: object) => serverFileProblem({ mcp_servers: { test: config } });
  const many = Object.fromEntries(Array.from({ length: 5 }, (_, index) => ['VALUE_' + index, 'word '.repeat(390)]));
  expect(problem({ command: 'run', env: many })).toContain('показать');
  expect(problem({ url: 'https://docs.example.test/', http_headers: Object.fromEntries(Object.entries(many).map(([key, value]) => [key.replace('_', '-'), value])) })).toContain('показать');
});
