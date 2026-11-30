/**
 * Verify that a deployed runtime closure installs exactly the third-party
 * package versions and integrity hashes that the workspace `pnpm-lock.yaml`
 * resolves for the deploy root's production dependencies. Workspace packages
 * must carry their source manifest version. The single-executable build runs
 * this check on its staging directory; the CLI checks any deployed directory.
 */
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { join, posix, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import yaml from 'js-yaml'

/** Dependency map of one lockfile importer: package name to `{ version }`. */
type ImporterDependencies = Record<string, { version: string }>

/** The subset of a pnpm v9 lockfile this check reads. */
export interface PnpmLockfile {
  importers?: Record<string, {
    dependencies?: ImporterDependencies
    optionalDependencies?: ImporterDependencies
  }>
  packages?: Record<string, { resolution?: { integrity?: string } }>
  snapshots?: Record<string, {
    dependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
  }>
}

/** One package directory found below a deployed `node_modules`. */
export interface StagedPackage {
  name: string
  version: string
  /** Location relative to the deployed directory, for diagnostics. */
  path: string
}

/** The lockfile's production closure for one importer. */
export interface LockedClosure {
  /** `name@version` to the lockfile integrity, or `undefined` when the resolution has none. */
  thirdParty: Map<string, string | undefined>
  /** `name@version` entries reachable without crossing an optional edge. */
  required: Set<string>
  /** Workspace importer ids reached through `link:` versions. */
  workspaceImporters: Set<string>
}

/**
 * Strip the peer suffix from a snapshot key or lockfile version.
 * @param reference - `1.2.3(peer@4.5.6)` or `name@1.2.3(peer@4.5.6)`.
 * @returns the reference without its first parenthesized suffix.
 */
function withoutPeers(reference: string): string {
  const index = reference.indexOf('(')
  return index === -1 ? reference : reference.slice(0, index)
}

/**
 * Collect the production closure of one importer from a pnpm v9 lockfile.
 * `link:` versions continue into the referenced workspace importer; every
 * other version resolves through `snapshots` and is keyed in `packages`
 * without its peer suffix.
 * @param lockfile - the parsed workspace lockfile.
 * @param importerId - the deploy root's importer id, e.g. `python/sdk-runtime`.
 * @returns the third-party packages, required subset, and reached workspace importers.
 */
export function lockedClosure(lockfile: PnpmLockfile, importerId: string): LockedClosure {
  const closure: LockedClosure = { thirdParty: new Map(), required: new Set(), workspaceImporters: new Set() }
  // Node key to whether it was reached as required; a node is revisited only to upgrade it to required.
  const visited = new Map<string, boolean>()
  const shouldVisit = (key: string, required: boolean): boolean => {
    const previous = visited.get(key)
    if (previous === true || (previous === false && !required)) return false
    visited.set(key, required)
    return true
  }
  const pending: { from: string; name: string; version: string; required: boolean }[] = []
  const enqueue = (from: string, dependencies: Record<string, string> = {}, required: boolean): void => {
    for (const [name, version] of Object.entries(dependencies)) pending.push({ from, name, version, required })
  }
  const visitImporter = (id: string, required: boolean): void => {
    if (!shouldVisit(`importer:${id}`, required)) return
    const importer = lockfile.importers?.[id]
    if (importer === undefined) throw new Error(`verify-staged-lockfile: importer ${id} is absent from the lockfile.`)
    closure.workspaceImporters.add(id)
    const versions = (dependencies: ImporterDependencies = {}): Record<string, string> =>
      Object.fromEntries(Object.entries(dependencies).map(([name, { version }]) => [name, version]))
    enqueue(id, versions(importer.dependencies), required)
    enqueue(id, versions(importer.optionalDependencies), false)
  }
  visitImporter(importerId, true)
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (next.version.startsWith('link:')) {
      visitImporter(posix.normalize(posix.join(next.from, next.version.slice('link:'.length))), next.required)
      continue
    }
    // An aliased dependency (`alias: real-name@1.2.3`) names its real package in the version.
    const snapshotKey = /^@?[^@(]+@/.test(next.version) ? next.version : `${next.name}@${next.version}`
    if (!shouldVisit(`snapshot:${snapshotKey}`, next.required)) continue
    const packageKey = withoutPeers(snapshotKey)
    const resolution = lockfile.packages?.[packageKey]
    if (resolution === undefined) throw new Error(`verify-staged-lockfile: package ${packageKey} is absent from the lockfile packages.`)
    closure.thirdParty.set(packageKey, resolution.resolution?.integrity)
    if (next.required) closure.required.add(packageKey)
    const snapshot = lockfile.snapshots?.[snapshotKey]
    // A `link:` inside a snapshot, such as an `overrides` target, is relative to the lockfile root.
    enqueue('.', snapshot?.dependencies, next.required)
    enqueue('.', snapshot?.optionalDependencies, false)
  }
  return closure
}

/**
 * List every package installed below a deployed `node_modules`, including
 * nested `node_modules` trees. pnpm metadata directories (`.bin`, `.pnpm`) are skipped.
 * @param deployDir - the deployed directory that holds `node_modules`.
 * @returns the installed packages in traversal order.
 */
export async function stagedPackages(deployDir: string): Promise<StagedPackage[]> {
  const found: StagedPackage[] = []
  const visitNodeModules = async (nodeModules: string): Promise<void> => {
    for (const entry of await readdir(nodeModules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const path = join(nodeModules, entry.name)
      if (entry.name.startsWith('@')) {
        for (const scoped of await readdir(path, { withFileTypes: true })) {
          if (scoped.isDirectory()) await visitPackage(join(path, scoped.name))
        }
      } else {
        await visitPackage(path)
      }
    }
  }
  const visitPackage = async (path: string): Promise<void> => {
    const manifestPath = join(path, 'package.json')
    if (!existsSync(manifestPath)) return
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { name?: string; version?: string }
    if (manifest.name === undefined || manifest.version === undefined) {
      throw new Error(`verify-staged-lockfile: ${manifestPath} has no name or version.`)
    }
    found.push({ name: manifest.name, version: manifest.version, path: relative(deployDir, path) })
    const nested = join(path, 'node_modules')
    if (existsSync(nested)) await visitNodeModules(nested)
  }
  await visitNodeModules(join(deployDir, 'node_modules'))
  return found
}

/** Inputs of {@link compareStagedToLockfile}. */
export interface StagedLockfileComparison {
  /** The workspace lockfile's closure for the deploy root. */
  closure: LockedClosure
  /** Workspace package name to its source manifest version. */
  workspaceVersions: Map<string, string>
  /** Packages installed in the deployed directory. */
  staged: readonly StagedPackage[]
  /** The deployed install's own lockfile (`node_modules/.pnpm/lock.yaml`), if present. */
  stagedLockfile: PnpmLockfile | undefined
}

/**
 * Compare a deployed tree with the workspace lockfile closure.
 * @param input - the closure, workspace versions, installed packages, and deployed lockfile.
 * @returns one message per divergence; empty when the deployed tree matches the lockfile.
 */
export function compareStagedToLockfile(input: StagedLockfileComparison): string[] {
  const problems: string[] = []
  const installed = new Set<string>()
  for (const pkg of input.staged) {
    const workspaceVersion = input.workspaceVersions.get(pkg.name)
    if (workspaceVersion !== undefined) {
      if (pkg.version !== workspaceVersion) {
        problems.push(`${pkg.path}: workspace package ${pkg.name} is ${pkg.version}, source manifest is ${workspaceVersion}`)
      }
      continue
    }
    const key = `${pkg.name}@${pkg.version}`
    installed.add(key)
    if (!input.closure.thirdParty.has(key)) {
      const locked = [...input.closure.thirdParty.keys()].filter(locked => locked.startsWith(`${pkg.name}@`))
      problems.push(`${pkg.path}: ${key} is not in the lockfile closure${locked.length > 0 ? ` (locked: ${locked.join(', ')})` : ''}`)
      continue
    }
    const lockedIntegrity = input.closure.thirdParty.get(key)
    const stagedIntegrity = input.stagedLockfile?.packages?.[key]?.resolution?.integrity
    if (lockedIntegrity !== undefined && stagedIntegrity !== lockedIntegrity) {
      problems.push(`${pkg.path}: ${key} integrity ${stagedIntegrity ?? '(none recorded by the deployed install)'} differs from the lockfile's ${lockedIntegrity}`)
    }
  }
  for (const key of input.closure.required) {
    if (!installed.has(key)) problems.push(`${key} is required by the lockfile closure but is not installed`)
  }
  return problems
}

/**
 * Run the comparison for one deployed directory.
 * @param options - the workspace root, deploy root importer id, and deployed directory.
 * @param options.root - the workspace root holding `pnpm-lock.yaml`.
 * @param options.importerId - the deploy root's lockfile importer id.
 * @param options.deployDir - the directory produced by `pnpm deploy`.
 * @returns one message per divergence; empty when the deployed tree matches the lockfile.
 */
export async function verifyStagedLockfile(options: { root: string; importerId: string; deployDir: string }): Promise<string[]> {
  const lockfile = yaml.load(await readFile(join(options.root, 'pnpm-lock.yaml'), 'utf8')) as PnpmLockfile
  const closure = lockedClosure(lockfile, options.importerId)
  const workspaceVersions = new Map<string, string>()
  for (const id of closure.workspaceImporters) {
    const manifest = JSON.parse(await readFile(join(options.root, id, 'package.json'), 'utf8')) as { name?: string; version?: string }
    if (manifest.name === undefined) continue
    if (manifest.version === undefined) throw new Error(`verify-staged-lockfile: workspace package ${manifest.name} at ${id} has no version.`)
    workspaceVersions.set(manifest.name, manifest.version)
  }
  const stagedLockfilePath = join(options.deployDir, 'node_modules', '.pnpm', 'lock.yaml')
  const stagedLockfile = existsSync(stagedLockfilePath)
    ? yaml.load(await readFile(stagedLockfilePath, 'utf8')) as PnpmLockfile
    : undefined
  return compareStagedToLockfile({
    closure,
    workspaceVersions,
    staged: await stagedPackages(options.deployDir),
    stagedLockfile,
  })
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'deploy-dir': { type: 'string' },
      'importer': { type: 'string', default: 'python/sdk-runtime' },
    },
  })
  const root = resolve(import.meta.dirname, '..')
  const deployDir = resolve(values['deploy-dir'] ?? join(root, 'python/sdk-runtime/src/arx_harness_runtime/runtime/node'))
  const problems = await verifyStagedLockfile({ root, importerId: values.importer, deployDir })
  if (problems.length > 0) {
    console.error(`verify-staged-lockfile: ${deployDir} diverges from pnpm-lock.yaml in ${problems.length} place(s):`)
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exitCode = 1
    return
  }
  console.log(`verify-staged-lockfile: ${deployDir} matches pnpm-lock.yaml.`)
}

if (import.meta.main) await main()
