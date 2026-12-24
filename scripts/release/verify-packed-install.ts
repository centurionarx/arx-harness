/**
 * Install packed tarballs into a throwaway consumer outside the repository and
 * drive the installed executable with plain Node.
 *
 * Every tarball the installed tree needs comes from `--from`, so the only
 * registry traffic is for external dependencies. That matters beyond hermetic
 * verification: the harness packages declare the vendored framework as a peer,
 * those packages live in another release sequence, and this job must not depend
 * on the registry already carrying versions that match — one pull request may
 * bump both families before either publishes — so a arx verification passes the
 * vendored family's pack output too, while publishing only its own
 * ([rationale](../../.agents/notes/implemented/process/2026-08-10-npm-release-sequences.md)).
 *
 * What this proves is that `files` selected a complete payload and that the
 * published dependency ranges resolve. A workspace link or a stale `lib/` in the
 * checkout cannot stand in for a missing file here.
 *
 * External dependencies resolve against the registry as it stood
 * {@link REGISTRY_SETTLE_MS} before the install, not against the lockfile, so a
 * broken external release still fails this check while a release that the
 * registry has not finished propagating does not
 * ([rationale](../../.agents/notes/implemented/bug-fix/2026-12-10-packed-install-ignores-unsettled-releases.md)).
 */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { releaseFamily } from './families.ts'
import { capture, isEntry } from './process.ts'
import { packedIdentity } from './tarball.ts'

/**
 * Environment for the installed artifact: no host Node hooks, no host harness
 * home, no ambient npm user agent that would confuse npm, and an npm cache inside
 * the consumer directory. The host cache can hold a tarball that the registry no
 * longer serves, which would hide a broken external release.
 * @param consumerRoot - the throwaway consumer directory.
 * @param ambient - the environment to derive from; this process's by default.
 * @returns The child environment.
 */
export function consumerEnvironment(consumerRoot: string, ambient: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // npm reads its `npm_config_` variables in any letter case, so an ambient
  // spelling of the cache setting is removed by its lowercase name.
  const environment: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(ambient)
    .filter(([name]) => name.toLowerCase() !== 'npm_config_cache'))
  delete environment.npm_config_user_agent
  delete environment.NPM_CONFIG_USER_AGENT
  delete environment.NODE_OPTIONS
  delete environment.NODE_PATH
  environment.npm_config_cache = resolve(consumerRoot, '.npm-cache')
  environment.ARX_HOME = resolve(consumerRoot, '.arx')
  environment.ARX_AGENTS_HOME = resolve(consumerRoot, '.agents')
  environment.ARX_TELEMETRY_DISABLED = '1'
  return environment
}

/**
 * How long a registry publication must be visible before the packed install
 * resolves it. The npm registry lists a new version in its metadata before its
 * CDN serves the tarball at every edge; for minutes after a publish, an install
 * that picks the new version can fail with E404. One hour exceeds that
 * propagation delay with margin and delays a broken external release's failure
 * by at most an hour.
 */
const REGISTRY_SETTLE_MS = 60 * 60 * 1000

/**
 * Arguments for the consumer's `npm install`.
 *
 * Optional dependencies are omitted: the Landlock platform packages behind them
 * need a musl toolchain and one build per architecture, and a consumer that
 * cannot install them must still start — which is what optional means here.
 * Their entry package is a plain dependency of arx-sandbox-local, so its tarball
 * is supplied through --from. `--before` excludes every registry version
 * published within {@link REGISTRY_SETTLE_MS} of `now`.
 * @param now - the install time.
 * @returns The npm arguments, starting with `install`.
 */
export function consumerInstallArguments(now: Date): string[] {
  const before = new Date(now.getTime() - REGISTRY_SETTLE_MS).toISOString()
  return ['install', '--no-audit', '--no-fund', '--package-lock=false', '--omit=optional', `--before=${before}`]
}

/**
 * Every packed tarball in the given directories, as `file:` dependency entries.
 *
 * The directories are read by their contents rather than a pack order file: a
 * directory here can hold tarballs packed only to satisfy a cross-sequence
 * dependency, which no release order describes.
 * @param directories - absolute directories holding packed tarballs.
 * @returns Package name to tarball file URL, and the version each carries.
 */
function packedDependencies(directories: readonly string[]): Map<string, { url: string; version: string }> {
  const dependencies = new Map<string, { url: string; version: string }>()
  for (const directory of directories) {
    const tarballs = readdirSync(directory).filter(name => name.endsWith('.tgz')).sort()
    if (tarballs.length === 0) throw new Error(`${directory} holds no packed tarball`)
    for (const filename of tarballs) {
      const tarball = join(directory, filename)
      const { name, version } = packedIdentity(tarball)
      dependencies.set(name, { url: pathToFileURL(tarball).href, version })
    }
  }
  return dependencies
}

/** Install every tarball under `--from` and drive the `--family` entry. */
function main(): void {
  const { values } = parseArgs({
    options: { family: { type: 'string' }, from: { type: 'string', multiple: true } },
    allowPositionals: false,
  })
  if (values.family === undefined || values.from === undefined || values.from.length === 0) {
    throw new Error('usage: verify-packed-install.ts --family <arx|vendor> --from <packed directory> [--from ...]')
  }

  const family = releaseFamily(values.family)
  const entry = family.installedEntry
  if (entry === undefined) {
    console.log(`release verify-packed-install: family ${family.id} publishes no executable, nothing to drive`)
    return
  }

  const root = process.cwd()
  const packed = packedDependencies(values.from.map(directory => resolve(root, directory)))
  const expected = packed.get(entry.packageName)
  if (expected === undefined) throw new Error(`${entry.packageName} is not among the packed tarballs`)

  const consumerRoot = mkdtempSync(join(tmpdir(), `arx-packed-${family.id}-`))
  try {
    writeFileSync(join(consumerRoot, 'package.json'), `${JSON.stringify({
      name: `arx-packed-install-${family.id}`,
      version: '0.0.0',
      private: true,
      dependencies: Object.fromEntries([...packed].map(([name, entryPacked]) => [name, entryPacked.url])),
    }, null, 2)}\n`)

    const environment = consumerEnvironment(consumerRoot)
    console.log(`release verify-packed-install: installing ${String(packed.size)} tarball(s) into ${consumerRoot}`)
    capture('npm', consumerInstallArguments(new Date()), { cwd: consumerRoot, env: environment })

    const bin = join(consumerRoot, 'node_modules', ...entry.packageName.split('/'), entry.binPath)
    const version = capture(process.execPath, [bin, '--version'], { cwd: consumerRoot, env: environment })
    if (version !== expected.version) {
      throw new Error(`installed ${entry.packageName} --version reported ${JSON.stringify(version)}, expected ${expected.version}`)
    }
    console.log(`release verify-packed-install: installed ${entry.packageName} reports ${version}`)
  } finally {
    rmSync(consumerRoot, { recursive: true, force: true })
  }
}

if (isEntry(import.meta.url)) main()
