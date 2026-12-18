import { ESLint } from 'eslint';
import { expect, it } from 'vitest';
import config from '../src/index.js';

it('applies TypeScript rules in both renderer and main process sources', async () => {
  const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: config });
  for (const filePath of ['src/renderer.tsx', 'src/main.ts']) {
    const [result] = await eslint.lintText('export const value: any = 0;', { filePath });
    expect(result?.messages.map((item) => item.ruleId)).toContain('@typescript-eslint/no-explicit-any');
  }
});
