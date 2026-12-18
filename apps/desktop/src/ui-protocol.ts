import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

export const uiUrl = 'flow://ui/index.html';
const mime = new Map([
  ['.js', 'text/javascript'],
  ['.css', 'text/css'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);

const csp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'",
  "img-src 'self' data:", "font-src 'self'", "connect-src 'none'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

export function isUiDocument(url: string) {
  return url.split('#', 1)[0] === uiUrl;
}

// Accept only the flat Vite asset directory. Never resolve an arbitrary URL as a file.
export function uiResource(url: string) {
  if (isUiDocument(url)) return { file: 'index.html', type: 'text/html; charset=utf-8' };
  const file = /^flow:\/\/ui\/(assets\/[\w.-]+)$/.exec(url)?.[1];
  if (!file) return;
  const type = mime.get(extname(file));
  if (type) return { file, type };
}

export async function serveUi(request: Request): Promise<Response> {
  const asset = uiResource(request.url);
  if (!asset || request.method !== 'GET') return new Response(null, { status: 403 });
  try {
    const body = await readFile(join(__dirname, 'ui', asset.file));
    return new Response(body, {
      headers: {
        'Content-Type': asset.type,
        'Content-Security-Policy': csp,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}
