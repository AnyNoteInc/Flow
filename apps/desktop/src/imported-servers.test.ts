import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { headerSecret } from '@flow/config';
import { afterEach, expect, it } from 'vitest';
import { importedServers } from './imported-servers';

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'flow-servers-'));
  folders.push(home);
  const dir = join(home, 'mcp');
  mkdirSync(dir);
  const scan = importedServers(home, generation => generation === 2 ? 'user' : undefined, value => value.includes('hidden'));
  function write(name: string, value: string) {
    writeFileSync(join(dir, name + '.toml'), '[mcp_servers.' + name + ']\n' + value);
  }
  return { write, scan, dir };
}

it('limits the inventory to the current session and omits private arguments, env, URL paths and references', () => {
  const { write, scan } = fixture();
  write('Local_App', 'command="/private/tool"\nargs=["private-value"]\nenv={PROJECT="private-env"}\nflow={desktop_only=true}');
  write('offline', 'url="https://test.example/private/path"\nenabled=false\nstartup_timeout_sec=60.0');
  const url = 'https://proxy.example/private/mcp';
  for (const scheme of ['raw', 'bearer'] as const) {
    const ref = headerSecret(scheme, url, scheme);
    write(scheme, `url="${url}"\nflow={token="${ref}", header="x-litellm-api-key", header_scheme="${scheme}"}`);
  }
  expect(() => scan({ generation: 1 })).toThrow();
  const result = scan({ generation: 2 });
  expect(result.errors).toEqual([]);
  expect(result.items).toHaveLength(4);
  expect(result.items.filter(item => item.kind === 'litellm' && item.secretRequired)).toHaveLength(2);
  expect(result.items).toContainEqual(expect.objectContaining({ name: 'Local_App', kind: 'desktop', target: 'tool' }));
  expect(result.items).toContainEqual(expect.objectContaining({ name: 'offline', enabled: false, target: 'https://test.example' }));
  expect(JSON.stringify(result)).not.toMatch(/private|secret:|PROJECT/);
});

it('refuses redirects of bound references, malformed header declarations, helper programs and symlinks', () => {
  const { write, scan, dir } = fixture();
  const ref = headerSecret('bound', 'https://old.example/', 'raw');
  write('bound', `url="https://new.example/"\nflow={token="${ref}",header="x-litellm-api-key",header_scheme="raw"}`);
  write('stripped', `url="https://new.example/"\nflow={token="${ref}"}`);
  write('env', `command="tool"\nenv={KEY="${ref}"}`);
  write('missing', 'url="https://new.example"\nflow={header="x-litellm-api-key",header_scheme="raw"}');
  write('unsafe', 'url="https://new.example"\nhttp_headers_helper="private-program"');
  write('hidden', 'command="local"');
  symlinkSync(join(dir, 'hidden.toml'), join(dir, 'link.toml'));
  const result = scan({ generation: 2 });
  expect(result.items).toEqual([]);
  expect(result.errors).toHaveLength(7);
  expect(JSON.stringify(result)).not.toMatch(/private|secret:|hidden|new\.example/);
});
