import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformWithEsbuild } from 'vite';
import { expect, it } from 'vitest';

it('reads page text for Jev after lowering optional calls and minifying', async () => {
  const source = readFileSync(new URL('../elementIdentity.ts', import.meta.url), 'utf8');
  const { code } = await transformWithEsbuild(source, 'elementIdentity.ts', {
    target: 'es2018',
    format: 'cjs',
    minify: true,
  });
  const compiled = { exports: {} as { progressKey: (state: object, text?: string) => string } };
  runInNewContext(code, { module: compiled });
  const { progressKey } = compiled.exports;
  const state = { elementTree: { clickableElementsToString: () => 'quantity 2' } };
  expect(progressKey(state)).toBe(progressKey(state, 'quantity 2'));
  expect(progressKey(state)).not.toBe(progressKey(state, 'quantity 1'));
});
