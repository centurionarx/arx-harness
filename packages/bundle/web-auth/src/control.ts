/**
 * Control of the authenticated Web deployment: accounts, owned projects and session history, the pages of users and of
 * the administrator, and the private history server for the supervisor.
 * @module @arx-ai/arx-web-auth/control
 */
import { access, mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { format } from 'node:util'
import { z } from 'zod'
import type { Context } from '@arx-ai/cordis'
import { boot } from '@arx-ai/arx-app-boot'
import { credentialRef } from '@arx-ai/arx-credentials'
import type {} from '@arx-ai/arx-isolated-project-runtime'
import type {} from '@arx-ai/arx-web-identity'

/** Diagnostic prefix of the control program. */
export const CONTROL_NAME = 'arx-web-auth-control'
/** Reference under which control reads its credential for the supervisor. */
const SUPERVISOR_CREDENTIAL = 'ARX_WEB_AUTH_SUPERVISOR_CREDENTIAL'

const port = z.number().int().min(1).max(65535)
const milliseconds = z.number().int().positive()
/** One browser-facing server. It listens on loopback without TLS, behind the HTTPS proxy of the operator. */
const siteSchema = z.object({
  /** Public HTTPS origin, for example `https://arx.example`. */
  origin: z.url({ protocol: /^https$/, abort: true }).refine(value => new URL(value).origin === value, 'an origin has no path and no final slash'),
  port,
}).strict()

/** Everything that differs between deployments. The file contains credentials. */
export const controlConfigSchema = z.object({
  /** Site of the users. */
  user: siteSchema,
  /** Site of the administrator. It must have another host name, so that neither page can act as the other. */
  admin: siteSchema,
  /** Loopback port of the history server; the supervisor's `controlOrigin` names it. */
  historyPort: port,
  /** Database, project index and session history. Back it up. */
  stateDirectory: z.string().startsWith('/'),
  /** Journal of accounts and grants. Never restore it from a backup: it prevents that an old backup revives an account. */
  authorityDirectory: z.string().startsWith('/'),
  /** Parent of the workspace volumes as a worker sees it; the session records contain these paths. */
  volumeDirectory: z.string().startsWith('/'),
  /** The one administrator account. The program creates it at initialization. */
  administrator: z.object({ username: z.string().min(1), email: z.email() }).strict(),
  /** 32 random bytes as Base64. They protect session checks and pending mail; keep them out of the backup of the state. */
  identityKey: z.string().refine(value => Buffer.from(value, 'base64').byteLength === 32, 'the identity key must be 32 bytes as Base64'),
  /** Longest login, and longest time without an action of the user. */
  login: z.object({ lifetimeMs: milliseconds, idleMs: milliseconds,
    /** Attempts per minute from one address and for one account name. */
    attemptsPerMinute: z.number().int().positive() }).strict(),
  supervisor: z.object({
    /** HTTPS address of the supervisor. */
    endpoint: z.url({ protocol: /^https$/ }),
    /** The same credential as in the supervisor's configuration. */
    credential: z.string().min(32),
    /** Longest unary request. It includes the start of a worker. */
    requestTimeoutMs: milliseconds,
    /** Longest wait for the confirmation of a cancellation. */
    cancellationTimeoutMs: milliseconds,
    /** Longest stop of a worker, from the supervisor's configuration. */
    stopTimeoutMs: milliseconds,
  }).strict(),
  maxWorkspacesPerUser: z.number().int().positive(),
  /** Largest request body of a user, attachments included. Control holds a whole body in memory. */
  maxRequestBytes: z.number().int().positive(),
  /** Mail for invitations and recovery through Resend. Without it, mail waits in the database and nobody can join. */
  email: z.object({ key: z.string().min(1), from: z.string().min(1) }).strict().optional(),
}).strict().refine(({ user, admin }) => new URL(user.origin).hostname !== new URL(admin.origin).hostname,
  'the sites of the users and of the administrator need different host names')
/** Parsed control configuration. */
export type ControlConfig = z.infer<typeof controlConfigSchema>

/** Values that `control.cordis.yml` reads, each the configuration of one row. */
function composition(config: ControlConfig, secrets: string, initialize: boolean): Record<string, object | undefined> {
  const { stateDirectory: state, volumeDirectory, supervisor, login } = config
  const server = (port: number, accessMode: 'local' | 'authenticated') => ({ host: '127.0.0.1', port, accessMode })
  const api = (audience: 'user' | 'admin') => ({ audience, origin: config[audience].origin, publicRateLimitAttempts: login.attemptsPerMinute })
  const connection = (audience: 'user' | 'admin') => ({ accessMode: 'authenticated', trustedHosts: [new URL(config[audience].origin).host],
    maxRequestBodyBytes: config.maxRequestBytes })
  return {
    journal: { root: config.authorityDirectory, allowInitialize: initialize, protectedRoots: [state, volumeDirectory] },
    identity: { path: join(state, 'identity', 'identity.sqlite'), privateKeyPath: join(secrets, 'identity.key'), allowInitialize: initialize,
      sessionTtlMs: login.lifetimeMs, sessionIdleTtlMs: login.idleMs, bootstrapAccount: config.administrator,
      recoveryOrigins: { user: config.user.origin, admin: config.admin.origin },
      modules: [{ id: 'runtime', label: 'Runtime', operations: ['tools.execute'] },
        { id: 'storage', label: 'Storage', operations: ['projects.create', 'sessions.read'] }] },
    email: config.email === undefined ? undefined : { keyFile: join(secrets, 'email.key'), from: config.email.from },
    history: { root: join(state, 'history') },
    storage: { indexPath: join(state, 'index', 'projects.sqlite'), logRoot: join(state, 'history'), volumeRoot: volumeDirectory,
      maxPageBytes: 128 * 1024, pageSize: 50, historyPageBytes: 128 * 1024, appendBytes: 32 * 1024 * 1024, busyTimeoutMs: 5000,
      maxWorkspacesPerUser: config.maxWorkspacesPerUser },
    credentials: { path: join(secrets, 'credentials.yaml'), arxHome: secrets, watch: false },
    runtime: { endpoint: supervisor.endpoint, credentialRef: SUPERVISOR_CREDENTIAL, requestTimeoutMs: supervisor.requestTimeoutMs,
      cancellationTimeoutMs: supervisor.cancellationTimeoutMs, supervisorStopTimeoutMs: supervisor.stopTimeoutMs,
      maxRequestBytes: config.maxRequestBytes, maxResponseBytes: 16 * 1024 * 1024 },
    historyServer: server(config.historyPort, 'local'),
    adminServer: server(config.admin.port, 'authenticated'), adminApi: api('admin'), adminConnection: connection('admin'),
    userServer: server(config.user.port, 'authenticated'), userApi: api('user'), userConnection: connection('user'),
    frontend: { distIndex: pagesIndex() },
  }
}

/** Start page of the installed Web frontend. */
function pagesIndex(): string {
  return join(dirname(createRequire(import.meta.url).resolve('@arx-ai/arx-web-frontend/package.json')), 'dist', 'index.html')
}

/**
 * Refuse an installation without the built pages, which would answer every page with 404. A source checkout has them
 * only after a build, so {@link startControl} does not call this.
 * @param index - Path of the start page.
 */
export async function assertPages(index = pagesIndex()): Promise<void> {
  try { await access(index) } catch (error) { throw new Error(`the pages are missing: ${index}`, { cause: error }) }
}

/** An object can carry a credential or a response, so a line on stderr has only the class of an error and the type of any other object. */
function withoutContent(value: unknown): unknown {
  return value instanceof Error ? value.name : typeof value === 'object' && value !== null ? Object.prototype.toString.call(value) : value
}

declare module '@arx-ai/cordis' {
  interface Context {
    /** Row configurations of the control composition, provided before any row mounts. */
    webAuthControl: Record<string, object | undefined>
  }
}

/**
 * Start control.
 * @param config - Parsed configuration.
 * @param secrets - Private directory in memory, which receives the keys as files because the providers accept only files.
 * @param options - `initialize` permits the creation of the authority journal and of the database. Never set it for a
 *   normal start: control then could not tell a lost journal from a new deployment.
 * @returns The running composition; dispose its fiber to stop control.
 */
export async function startControl(config: ControlConfig, secrets: string, options: { initialize?: boolean } = {}): Promise<Context> {
  await mkdir(secrets, { recursive: true, mode: 0o700 })
  await writeFile(join(secrets, 'identity.key'), Buffer.from(config.identityKey, 'base64'), { mode: 0o600 })
  if (config.email !== undefined) await writeFile(join(secrets, 'email.key'), config.email.key, { mode: 0o600 })
  const file = createRequire(import.meta.url).resolve('@arx-ai/arx-web-auth/control.cordis.yml')
  const ctx = await boot(CONTROL_NAME, file, [], (host) => {
    host.provide('webAuthControl', composition(config, secrets, options.initialize ?? false))
    // Set directly, because `exporter()` binds it to the root fiber and it would miss the errors of disposal. Level 0 is
    // errors.
    host.logger.exporters.set(-1, { levels: { default: 0 }, export: ({ name, args }) => {
      process.stderr.write(`${CONTROL_NAME}: error in ${name}: ${format(...args.map(withoutContent))}\n`)
    } })
  })
  await ctx.credentials.set(credentialRef(SUPERVISOR_CREDENTIAL), config.supervisor.credential)
  return ctx
}

/**
 * Create the journal, the database and the administrator account of a new deployment, then stop. A repeated call leaves
 * an existing administrator unchanged.
 * @param config - Parsed configuration.
 * @param secrets - Private directory in memory.
 * @param password - First password of the administrator, who must change it at the first login.
 */
export async function initializeControl(config: ControlConfig, secrets: string, password: string): Promise<void> {
  const ctx = await startControl(config, secrets, { initialize: true })
  try { await ctx.webIdentity.bootstrapMaster(password) } finally { await ctx.fiber.dispose() }
}
