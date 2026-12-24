import { defineConfig } from 'tsdown'

const shared = {
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
} as const

/**
 * The relay runs as its own program in the confined child, so it builds separately and stays one file.
 */
export default defineConfig([
  { ...shared, entry: ['lib/types/index.js', 'lib/types/invariant.js'] },
  { ...shared, entry: ['lib/types/confined-worker-relay.js'] },
])
