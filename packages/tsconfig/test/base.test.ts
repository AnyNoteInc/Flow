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
