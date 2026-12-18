import { expect, it } from 'vitest';
import { uiResource, uiUrl } from './ui-protocol';

it('serves the single document and Vite resources', () => {
  expect(uiResource(uiUrl + '#/settings')?.file).toBe('index.html');
  expect(uiResource('flow://ui/assets/Inter-123.woff2')?.type).toBe('font/woff2');
  expect(uiResource('flow://ui/assets/app-123.js')?.type).toBe('text/javascript');
});

it.each([
  'https://example.org/assets/app.js', 'file:///etc/passwd', 'flow://other/assets/app.js',
  'flow://ui/assets/../index.js', 'flow://ui/assets/..%2findex.js',
  'flow://ui/assets/app.js?query', 'flow://ui/assets/index.html',
  'flow://ui/preload.cjs', 'flow://ui/assets/main.js.map',
])('blocks access outside the UI bundle (%s)', (url) => {
  expect(uiResource(url)).toBeUndefined();
});
