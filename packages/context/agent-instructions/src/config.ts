/**
 * Configuration normalization for workspace instruction discovery and rendering.
 *
 * @module @arx-ai/arx-agent-instructions/config
 */

import { relative } from 'node:path'
import z from '@arx-ai/schemastery'
import { resolveArxHome } from '@arx-ai/arx-home-paths'
import type { InstructionByteLimits } from './render.ts'

const DEFAULT_PROJECT_ROOT_MARKERS = ['.git'] as const
const DEFAULT_INSTRUCTION_FILE_CANDIDATES = ['AGENTS.md', 'CLAUDE.md'] as const
const DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES = ['AGENTS.local.md', 'CLAUDE.local.md'] as const
const DEFAULT_MAX_SOURCE_BYTES = 1_048_576
const RESERVED_PATH_SEGMENTS = new Set(['', '.', '..'])

/** User-facing workspace instruction loader configuration. */
export interface Config {
  /** Harness home containing the fixed user-global `AGENTS.md`; defaults to `$ARX_HOME` or `~/.arx`. */
  arxHome?: string
  /** Directory entries that identify the project root while walking upward from the session cwd. */
  projectRootMarkers?: string[]
  /**
   * Removed key. A configuration that still sets it, including to `null`, fails
   * at load with a message that names `userGlobalMaxBytes` and `projectMaxBytes`.
   */
  maxBytes?: never
  /**
   * UTF-8 byte cap for the user-global `AGENTS.md` in one rendered baseline or
   * dynamic batch; non-positive or non-finite disables the user-global file.
   */
  userGlobalMaxBytes: number
  /**
   * UTF-8 byte cap for the project chain and nested project instructions in one
   * rendered baseline or dynamic batch; non-positive or non-finite disables them.
   */
  projectMaxBytes: number
  /** Maximum UTF-8 bytes read from one instruction file; larger files are ignored. */
  maxSourceBytes?: number
  /**
   * Ordered same-directory project candidates; every existing file loads, with
   * per-directory trimmed-content duplicates collapsed to the earliest candidate.
   */
  instructionFileCandidates?: string[]
  /**
   * Ordered same-directory local-overlay candidates loaded after the base files
   * under the same per-directory trimmed-content dedup; empty disables the overlay.
   */
  localInstructionFileCandidates?: string[]
}

// ValidationError prefixes the message with the `$.maxBytes` path.
const REMOVED_MAX_BYTES_MESSAGE = 'was removed; set userGlobalMaxBytes and projectMaxBytes instead'

function removedMaxBytes(): never {
  throw new z.ValidationError(REMOVED_MAX_BYTES_MESSAGE, { path: ['maxBytes'] })
}

// Schemastery resolves an absent or null property without calling its schema,
// so this per-key schema rejects only a non-null value; the object-level check
// below rejects the null left by an empty `maxBytes:` YAML entry.
const RemovedMaxBytes: z<never> = z.transform(z.any(), removedMaxBytes)
// A schema that nests this one in a union reports the union's field listing
// instead of the message above; the listing then shows the key as `never`.
RemovedMaxBytes.toString = () => 'never'

const ConfigObject: z<Config> = z.object({
  // Listed first: object keys validate in order, so a configuration that still
  // sets the removed key to a value fails with the removal message before the
  // required-key checks.
  maxBytes: RemovedMaxBytes,
  arxHome: z.string(),
  projectRootMarkers: z.array(z.string()).default([...DEFAULT_PROJECT_ROOT_MARKERS]),
  userGlobalMaxBytes: z.number().required(),
  projectMaxBytes: z.number().required(),
  maxSourceBytes: z.number().step(1).min(1).default(DEFAULT_MAX_SOURCE_BYTES),
  instructionFileCandidates: z.array(z.string()).default([...DEFAULT_INSTRUCTION_FILE_CANDIDATES]),
  localInstructionFileCandidates: z.array(z.string()).default([...DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES]),
})

/**
 * Plugin configuration schema. The resolved object keeps a key the input set
 * to null, so a `maxBytes` key that reaches the callback was set without a
 * value. The string form is the inner object's, so a nesting union still lists
 * `maxBytes?: never`.
 */
export const Config: z<Config> = z.transform(ConfigObject, (config: Config): Config => {
  if (Object.hasOwn(config, 'maxBytes')) removedMaxBytes()
  return config
})

/** Normalized instruction discovery configuration. */
export interface ResolvedDiscoveryConfig {
  arxHome: string
  projectRootMarkers: string[]
  instructionFileCandidates: string[]
  localInstructionFileCandidates: string[]
}

/** Normalized configuration used by discovery and reconciliation. */
export interface ResolvedConfig extends ResolvedDiscoveryConfig, InstructionByteLimits {
  maxSourceBytes: number
}

/**
 * Identify the discovery, precedence, and budget semantics of one baseline.
 * @param config - normalized plugin configuration.
 * @param cwd - absolute session working directory.
 * @param projectRoot - project root selected for the current baseline.
 * @returns stable serialized identity for compatibility checks on resume.
 */
export function workspaceBaselineIdentity(
  config: ResolvedConfig,
  cwd: string,
  projectRoot: string,
): string {
  return JSON.stringify({
    projectRoot: relative(cwd, projectRoot),
    projectRootMarkers: config.projectRootMarkers,
    userGlobalMaxBytes: config.userGlobalMaxBytes,
    projectMaxBytes: config.projectMaxBytes,
    maxSourceBytes: config.maxSourceBytes,
    instructionFileCandidates: config.instructionFileCandidates,
    localInstructionFileCandidates: config.localInstructionFileCandidates,
  })
}

/**
 * Resolve defaults, the harness home, and valid same-directory candidates.
 * @param config - user-facing plugin configuration.
 * @returns normalized runtime configuration.
 */
export function resolveConfig(config: Config): ResolvedConfig {
  return {
    ...resolveDiscoveryConfig(config),
    userGlobalMaxBytes: config.userGlobalMaxBytes,
    projectMaxBytes: config.projectMaxBytes,
    maxSourceBytes: config.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES,
  }
}

/**
 * Resolve the subset of configuration used before instruction content is rendered.
 * @param config - optional discovery controls.
 * @returns normalized home, root markers, and instruction candidates.
 */
export function resolveDiscoveryConfig(
  config: Pick<Config, 'arxHome' | 'projectRootMarkers' | 'instructionFileCandidates' | 'localInstructionFileCandidates'>,
): ResolvedDiscoveryConfig {
  return {
    arxHome: resolveArxHome(config.arxHome),
    projectRootMarkers: config.projectRootMarkers ?? [...DEFAULT_PROJECT_ROOT_MARKERS],
    instructionFileCandidates: resolveInstructionFileCandidates(
      config.instructionFileCandidates,
      DEFAULT_INSTRUCTION_FILE_CANDIDATES,
    ),
    localInstructionFileCandidates: resolveInstructionFileCandidates(
      config.localInstructionFileCandidates,
      DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES,
    ),
  }
}

function resolveInstructionFileCandidates(candidates: string[] | undefined, fallback: readonly string[]): string[] {
  return (candidates ?? [...fallback]).filter(candidate => (
    !RESERVED_PATH_SEGMENTS.has(candidate) && !/[\\/]/.test(candidate)
  ))
}
