import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import ts from 'typescript';
import base from '../src/index.js';

it('resolves the shared settings as strict ESM with bundler imports', () => {
  const { options, errors } = ts.convertCompilerOptionsFromJson(base.compilerOptions, '.');
  expect(errors).toEqual([]);
  expect(options.strict).toBe(true);
  expect(options.module).toBe(ts.ModuleKind.ESNext);
  expect(options.moduleResolution).toBe(ts.ModuleResolutionKind.Bundler);
});

it('matches the Node.js version used by nvm and CI to versions.json', () => {
  const root = new URL('../../../', import.meta.url);
  const versions = JSON.parse(readFileSync(new URL('versions.json', root), 'utf8'));
  expect(readFileSync(new URL('.nvmrc', root), 'utf8').trim()).toBe(versions.node);
});

it('pins every team stand image to versions.json by tag and digest', () => {
  const versions = JSON.parse(readFileSync(new URL('../../../versions.json', import.meta.url), 'utf8'));
  const expected: Record<string, string> = {
    n8n: 'n8nio/n8n:' + versions.n8n, redis: 'redis:' + versions.redis + '-alpine',
    postgres: 'postgres:' + versions.postgres + '-alpine', node: 'node:' + versions.node + '.',
  };
  expect(Object.keys(versions.images).sort()).toEqual(Object.keys(expected).sort());
  for (const [name, image] of Object.entries<string>(versions.images)) {
    expect(image.startsWith(expected[name]!)).toBe(true);
    expect(image).toMatch(/^[a-z0-9/]+:[A-Za-z0-9.-]+@sha256:[0-9a-f]{64}$/);
  }
});
