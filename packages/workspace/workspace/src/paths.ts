/**
 * Path canonicalization for workspace identity.
 * @module @arx-ai/arx-workspace/src/paths
 */

import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { PlatformPath } from 'node:path'

/**
 * Whether a path names one location independent of the process's current
 * directory and current drive. POSIX requires a leading `/`. Windows requires a
 * drive letter followed by a separator (`C:\work`) or a UNC or device prefix
 * (`\\server\share`, `\\?\C:\work`); drive-relative (`C:work`) and
 * root-relative (`\work`) spellings resolve against process-wide state and are
 * rejected.
 * @param candidate - The path text to classify.
 * @param platform - The path rules to apply; the host's rules by default.
 * @returns `true` when the text is fully qualified under `platform`.
 */
export function isFullyQualifiedPath(candidate: string, platform: PlatformPath = path): boolean {
  if (!platform.isAbsolute(candidate)) return false
  // POSIX has no drive or root-relative forms, so absolute is fully qualified there.
  return platform.sep === '/' || /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(candidate)
}

/**
 * Canonicalize a directory path via `fs.realpath`: trailing slashes, `..`
 * segments, and symlinks are all resolved. This is the ONE uniqueness canon of
 * the package — workspace paths are stored canonicalized, uniqueness is
 * string equality of canonicalized paths (a symlink to an existing
 * workspace's directory collides), and attach-time session `cwd` checks go
 * through the same canon. A path that is not fully qualified (see
 * {@link isFullyQualifiedPath}) rejects before any file-system access, because
 * the same text would name different directories under different process
 * states. A path that does not exist rejects with the original `ENOENT` — this
 * is `create`'s reject path (a workspace must point at an existing directory).
 * @param candidate - The fully qualified path to canonicalize.
 * @returns the canonical absolute path.
 */
export async function realpathNormalize(candidate: string): Promise<string> {
  if (!isFullyQualifiedPath(candidate)) {
    throw new Error(`workspace path '${candidate}' is not a fully qualified path`)
  }
  return await realpath(candidate)
}

/**
 * Display title derived from a canonical workspace path: its last segment, or
 * the whole path for a file-system root, which has no last segment.
 * @param canonical - A path returned by {@link realpathNormalize}.
 * @param platform - The path rules to apply; the host's rules by default.
 * @returns a non-empty display title.
 */
export function defaultWorkspaceTitle(canonical: string, platform: PlatformPath = path): string {
  return platform.basename(canonical) || canonical
}
