/**
 * Install packed tarballs into throwaway consumers outside the repository and
 * drive the installed executable with plain Node.
 *
 * Every tarball the installed tree needs comes from `--from`, through a registry
 * on the loopback interface that owns the `@arx-ai` scope, so the only outside
 * registry traffic is for external dependencies. That matters beyond hermetic
 * verification: the harness packages declare the vendored framework as a peer,
 * those packages live in another release sequence, and this job must not depend
 * on the registry already carrying versions that match — one pull request may
 * bump both families before either publishes — so a arx verification passes the
 * vendored family's pack output too, while publishing only its own
 * ([rationale](../../.agents/notes/implemented/process/2026-08-10-npm-release-sequences.md)).
 *
 * Two consumers install in turn. The first depends only on the entry package, as
 * a user's `npx` does, and must finish within {@link INSTALL_TIMEOUT_MS} with one
 * copy of every arx package: npm places a package's peers differently when the
 * consumer already lists them, so an install that lists every package cannot show
 * that the user's install finishes
 * ([rationale](../../.agents/notes/implemented/bug-fix/2026-12-30-published-arx-packages-depend-on-each-other.md)).
 * The second depends on every tarball, which covers the packages outside the
 * entry package's own dependencies; npm 10 stops that install with an internal
 * error (`reading 'edgesOut'`), so the script needs npm 11, which Node 24 ships.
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

import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { releaseFamily, type InstalledEntry } from './families.ts'
import { capture, isEntry } from './process.ts'
import { serveTarballs, type TarballRegistry } from './tarball-registry.ts'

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
 * Longest one consumer install may take. A working one takes about a minute on a
 * hosted Linux runner and several on a hosted Windows runner, where writing the
 * files is slower.
 */
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000

/**
 * Arguments for the consumer's `npm install`.
 *
 * Optional dependencies are omitted: the Landlock platform packages behind them
 * need a musl toolchain and one build per architecture, and a consumer that
 * cannot install them must still start — which is what optional means here.
 * Their entry package is a plain dependency of arx-sandbox-local, so its tarball
 * is supplied through --from. `--before` excludes every registry version
 * published within {@link REGISTRY_SETTLE_MS} of `now`. `--timing` makes npm record
 * how long resolution took beside its debug log.
 * @param now - the install time.
 * @returns The npm arguments, starting with `install`.
 */
export function consumerInstallArguments(now: Date): string[] {
  const before = new Date(now.getTime() - REGISTRY_SETTLE_MS).toISOString()
  return ['install', '--no-audit', '--no-fund', '--package-lock=false', '--omit=optional', '--timing', `--before=${before}`]
}

/**
 * How to start npm without a shell. On Windows npm on the `PATH` is `npm.cmd`,
 * which a spawn without a shell cannot start, so the npm that ships beside
 * `node.exe` runs through Node.
 * @param args - npm arguments.
 * @param platform - host platform; this process's by default.
 * @param node - Node executable; this process's by default.
 * @returns The command and its arguments.
 */
export function npmInvocation(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  node: string = process.execPath,
): { command: string; args: string[] } {
  if (platform !== 'win32') return { command: 'npm', args: [...args] }
  return { command: node, args: [join(dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...args] }
}

/**
 * Every packed tarball in the given directories.
 *
 * The directories are read by their contents rather than a pack order file: a
 * directory here can hold tarballs packed only to satisfy a cross-sequence
 * dependency, which no release order describes.
 * @param directories - absolute directories holding packed tarballs.
 * @returns Absolute tarball paths.
 */
function packedTarballs(directories: readonly string[]): string[] {
  return directories.flatMap((directory) => {
    const tarballs = readdirSync(directory).filter(name => name.endsWith('.tgz')).sort()
    if (tarballs.length === 0) throw new Error(`${directory} holds no packed tarball`)
    return tarballs.map(name => join(directory, name))
  })
}

/**
 * Arx packages that an installed tree holds in more than one place. Two copies are
 * two module instances, so a class or symbol from one is unknown to the other.
 * @param locations - `packages` keys of npm's `node_modules/.package-lock.json`.
 * @returns Names with several locations, sorted.
 */
export function duplicatedArxPackages(locations: readonly string[]): string[] {
  const names = locations.map(location => location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length))
    .filter(name => name.startsWith('@arx-ai/'))
  return [...new Set(names.filter((name, index) => names.indexOf(name) !== index))].sort()
}

/**
 * Install packages from the loopback registry into a new consumer and run the entry.
 * @param label - consumer name for the log.
 * @param registry - registry serving the packed tarballs.
 * @param names - packages the consumer depends on.
 * @param entry - the executable to drive.
 */
async function verifyConsumer(label: string, registry: TarballRegistry, names: readonly string[], entry: InstalledEntry): Promise<void> {
  const consumerRoot = mkdtempSync(join(tmpdir(), `arx-packed-${label}-`))
  try {
    writeFileSync(join(consumerRoot, '.npmrc'), `@arx-ai:registry=${registry.url}\n`)
    writeFileSync(join(consumerRoot, 'package.json'), `${JSON.stringify({
      name: `arx-packed-install-${label}`,
      version: '0.0.0',
      private: true,
      dependencies: Object.fromEntries(names.map(name => [name, registry.versions.get(name)])),
    }, null, 2)}\n`)

    const environment = consumerEnvironment(consumerRoot)
    console.log(`release verify-packed-install: ${label}: installing ${String(names.length)} package(s) into ${consumerRoot}`)
    const started = Date.now()
    // The registry answers from this process, so npm runs without blocking it.
    const npm = npmInvocation(consumerInstallArguments(new Date()))
    await promisify(execFile)(npm.command, npm.args, {
      cwd: consumerRoot, env: environment, timeout: INSTALL_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: Infinity,
    }).catch((error: unknown) => {
      if ((error as { killed?: boolean }).killed !== true) throw error
      throw new Error(`${label}: npm install did not finish in ${String(INSTALL_TIMEOUT_MS / 1000)} s`, { cause: error })
    })
    const seconds = (milliseconds: number): string => String(Math.round(milliseconds / 1000))
    const logs = join(consumerRoot, '.npm-cache', '_logs')
    const timing = readdirSync(logs).find(name => name.endsWith('-timing.json'))
    if (timing === undefined) throw new Error(`${label}: npm wrote no timing file to ${logs}`)
    const { timers } = JSON.parse(readFileSync(join(logs, timing), 'utf8')) as { timers: { idealTree: number } }
    console.log(`release verify-packed-install: ${label}: npm install took ${seconds(Date.now() - started)} s, ${seconds(timers.idealTree)} s of it resolving dependencies`)

    const lock = JSON.parse(readFileSync(join(consumerRoot, 'node_modules', '.package-lock.json'), 'utf8')) as { packages: Record<string, unknown> }
    const duplicated = duplicatedArxPackages(Object.keys(lock.packages))
    if (duplicated.length > 0) throw new Error(`${label}: npm installed several copies of ${duplicated.join(', ')}`)

    const bin = join(consumerRoot, 'node_modules', ...entry.packageName.split('/'), entry.binPath)
    const version = capture(process.execPath, [bin, '--version'], { cwd: consumerRoot, env: environment })
    const expected = registry.versions.get(entry.packageName)
    if (version !== expected) {
      throw new Error(`${label}: installed ${entry.packageName} --version reported ${JSON.stringify(version)}, expected ${String(expected)}`)
    }
    console.log(`release verify-packed-install: ${label}: installed ${entry.packageName} reports ${version}`)
  } finally {
    rmSync(consumerRoot, { recursive: true, force: true, maxRetries: 10 })
  }
}

/** Install the `--family` entry, then every tarball under `--from`, and drive the entry each time. */
async function main(): Promise<void> {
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
  const registry = await serveTarballs(packedTarballs(values.from.map(directory => resolve(root, directory))))
  try {
    if (!registry.versions.has(entry.packageName)) throw new Error(`${entry.packageName} is not among the packed tarballs`)
    await verifyConsumer('entry', registry, [entry.packageName], entry)
    await verifyConsumer('all', registry, [...registry.versions.keys()], entry)
  } finally {
    registry.close()
  }
}

if (isEntry(import.meta.url)) await main()
