import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    sourcemap: true,
    clean: true,
    target: 'node22',
  },
  {
    // jscodeshift loads transforms with require(), so the codemod ships as CJS only.
    entry: { 'codemods/v1-to-v2': 'src/codemods/v1-to-v2.ts' },
    format: ['cjs'],
    target: 'node22',
    external: ['jscodeshift'],
  },
]);
