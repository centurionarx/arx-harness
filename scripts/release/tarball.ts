/**
 * Reading packed npm tarballs and the order file that accompanies them.
 *
 * The release steps after pack treat a directory of tarballs as the unit of
 * work, so they read what a tarball declares rather than what the checkout
 * currently says.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { capture } from './process.ts'

/** Name of the file recording the order in which a packed family uploads. */
export const PUBLISH_ORDER_FILE = 'publish-order.txt'

/** What a packed tarball calls itself. */
interface PackedIdentity {
  /** Package name from the packed manifest. */
  readonly name: string
  /** Package version from the packed manifest. */
  readonly version: string
}

/**
 * List a tarball's members.
 * @param tarball - absolute tarball path.
 * @returns Every path inside the archive.
 */
export function tarballFiles(tarball: string): string[] {
  return capture('tar', ['-tzf', tarball]).split('\n').filter(line => line !== '')
}

/** A packed `package.json`: the identity plus every other field it declares. */
export type PackedManifest = PackedIdentity & Readonly<Record<string, unknown>>

/**
 * Read a packed tarball's own manifest.
 * @param tarball - absolute tarball path.
 * @returns The manifest, with the name and version checked.
 */
export function packedManifest(tarball: string): PackedManifest {
  const manifest: unknown = JSON.parse(capture('tar', ['-xOzf', tarball, 'package/package.json']))
  if (manifest === null || typeof manifest !== 'object') throw new Error(`${tarball} has no manifest`)
  const { name, version } = manifest as Record<string, unknown>
  if (typeof name !== 'string' || typeof version !== 'string') throw new Error(`${tarball} manifest lacks name/version`)
  return { ...manifest, name, version }
}

/**
 * Required peer dependencies on `@arx-ai/arx-*` packages that a manifest declares.
 * A published one makes `npm install @arx-ai/arx` walk every path through the peer graph
 * ([rationale](../../.agents/notes/implemented/bug-fix/2026-12-30-published-arx-packages-depend-on-each-other.md)).
 * @param manifest - a packed manifest.
 * @returns The peer names, empty for a manifest that may be published.
 */
export function requiredArxPeers(manifest: Readonly<Record<string, unknown>>): string[] {
  const peers = (manifest.peerDependencies ?? {}) as Record<string, string>
  const meta = (manifest.peerDependenciesMeta ?? {}) as Record<string, { optional?: boolean }>
  return Object.keys(peers).filter(name => name.startsWith('@arx-ai/arx-') && meta[name]?.optional !== true)
}

/**
 * Read a packed directory's upload order.
 * @param directory - absolute path of a pack output directory.
 * @returns Tarball filenames in upload order.
 */
export function readPublishOrder(directory: string): string[] {
  return readFileSync(join(directory, PUBLISH_ORDER_FILE), 'utf8').split('\n').filter(line => line !== '')
}
