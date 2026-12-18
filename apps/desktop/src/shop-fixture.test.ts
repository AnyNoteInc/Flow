import { expect, it } from 'vitest';
import { isSceneResource, serveScene, shopOrigin } from './shop-fixture';

it('limits the offline test browser to three static scenes and a stylesheet', async () => {
  for (const name of ['cart', 'receipt', 'processing', 'style.css']) {
    const res = serveScene(new Request(shopOrigin + name));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(await res.text()).not.toMatch(/<script|<iframe|<form|<a |<input/);
  }
  for (const url of ['https://example.invalid', 'file:///etc', 'flow://ui/index.html', shopOrigin + 'receipt?a=1',
    shopOrigin + '../style.css', shopOrigin + 'cart#1', shopOrigin + 'foo', 'flow://user@staging/cart']) {
    expect(isSceneResource(url)).toBe(false);
  }
  expect(serveScene(new Request(shopOrigin + 'cart', { method: 'POST' })).status).toBe(403);
});
