import { defineConfig } from 'tsdown'

/**
 * Two entries: the worker server (`index`) and the process entry (`bin`) that `package.json` names. The root build
 * emits only the first.
 */
export default defineConfig({
  entry: ['lib/types/index.js', 'lib/types/invariant.js', 'lib/types/bin.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
