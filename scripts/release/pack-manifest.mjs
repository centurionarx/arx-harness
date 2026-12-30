/**
 * pnpm hook that `pack.ts` loads for every release tarball: a required peer
 * dependency on another `@arx-ai/arx-*` package is published as a dependency.
 *
 * npm walks every path through the peer dependency graph when it places a
 * package, and the arx packages declare enough peers on each other that
 * `npm install @arx-ai/arx` does not finish. Peers on the vendored framework and
 * optional peers are published unchanged
 * ([rationale](../../.agents/notes/implemented/bug-fix/2026-12-30-published-arx-packages-depend-on-each-other.md)).
 *
 * pnpm loads this file with Node directly, so it stays JavaScript.
 */

export const hooks = {
  /**
   * @param {{ dependencies?: Record<string, string>, peerDependencies?: Record<string, string>, peerDependenciesMeta?: Record<string, { optional?: boolean }> }} manifest
   *   The manifest pnpm is about to pack, with `workspace:` ranges already resolved.
   * @returns The manifest to write into the tarball.
   */
  beforePacking(manifest) {
    const moved = Object.entries(manifest.peerDependencies ?? {})
      .filter(([name]) => name.startsWith('@arx-ai/arx-') && manifest.peerDependenciesMeta?.[name]?.optional !== true)
    // An unchanged manifest keeps the bytes, and so the integrity, of a published version.
    if (moved.length === 0) return manifest
    const movedNames = new Set(moved.map(([name]) => name))
    return {
      ...manifest,
      dependencies: { ...Object.fromEntries(moved), ...manifest.dependencies },
      peerDependencies: Object.fromEntries(Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => !movedNames.has(name))),
    }
  },
}
