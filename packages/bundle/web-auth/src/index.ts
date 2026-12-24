/**
 * The isolated project worker of the web-auth deployment: one process that serves one workspace of one user.
 * A supervisor assigns the workspace once over the inherited listening socket; the worker then boots the arx
 * composition and answers owner-scoped API requests on the same socket.
 * @module @arx-ai/arx-web-auth
 */
import { once } from 'node:events'
import { rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { finished, pipeline } from 'node:stream'
import { json } from 'node:stream/consumers'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { Context } from '@arx-ai/cordis'
import type {} from '@arx-ai/arx-agent'
import type {} from '@arx-ai/arx-agent-default-model'
import type { TypertGatewayService } from '@arx-ai/arx-api-gateway'
import { boot, healProfilesModuleFallback, initProfile, loadProfile, resolveProfileDir } from '@arx-ai/arx-app-boot'
import { bridge } from '@arx-ai/arx-client-connection'
import type { FetchHandler } from '@arx-ai/arx-client-connection'
import type { WorkerPersistenceConfig } from '@arx-ai/arx-isolated-project-runtime/worker'
import { toOwnedWorkerFetch } from '@arx-ai/arx-isolated-project-runtime/worker-boundary'
import type { OwnerScope } from '@arx-ai/arx-web-identity'

/** Diagnostic prefix of the worker's fatal errors. */
export const WORKER_NAME = 'arx-web-auth-worker'
/** Path that receives the one assignment; the supervisor never forwards a control request to it. */
export const WORKER_ASSIGNMENT_PATH = '/_arx/assign'
/** Path that answers 204 when no agent of the worker is busy, and 409 otherwise. */
export const WORKER_IDLE_PATH = '/_arx/idle'
/**
 * Path prefix, followed by an operation id: answers 204 once the request of that operation has ended in this process,
 * and refuses the id from then on. The caller closes that request first.
 */
export const WORKER_SETTLED_PATH = '/_arx/settled/'
/** Relay path prefix for model requests, followed by the encoded provider route and the provider's own path. */
export const MODEL_RELAY_PATH = '/_arx/model/'
/** Environment variable that carries the relay token to the model adapter inside this process. */
const RELAY_TOKEN_ENV = 'ARX_WEB_AUTH_RELAY_TOKEN'
/** Both anchors, `src/` and `lib/`, sit one level under the package root. */
const PACKAGE_MANIFEST = fileURLToPath(new URL('../package.json', import.meta.url))
const PROFILE = 'web-auth-worker'

/** Everything a worker process learns from its supervisor. The process has no other source of identity. */
export const workerAssignmentSchema = z.object({
  /** Control-visible id of this process, never used before. */
  workerId: z.uuid(),
  userId: z.string().min(1),
  projectId: z.string().min(1),
  workspaceId: z.string().min(1),
  /** History capability of the request that caused this start. */
  capability: z.string().min(1),
  /** Unix socket of the supervisor's relay for history and model requests. */
  relaySocket: z.string().min(1),
  /** Unix socket of the HTTPS proxy that commands may use. Without it, commands get no proxy variables. */
  egressSocket: z.string().min(1).optional(),
  /** Token that identifies this worker to the model relay; it is not a provider credential. */
  relayToken: z.string().min(1),
  /**
   * `arx-llm-pi-ai` provider profiles by route. The worker replaces their endpoint and credential. `headers` can
   * carry a credential and is refused; the relay adds whatever the real endpoint needs.
   */
  providers: z.record(z.string().min(1), z.looseObject({ headers: z.never().optional() })),
  /** Model of a session that has not chosen one. */
  defaultModel: z.object({ provider: z.string().min(1), model: z.string().min(1) }).strict(),
  /** Bounds of every history exchange with control. */
  history: z.object({
    requestTimeoutMs: z.number().int().positive(),
    maxResponseBytes: z.number().int().positive(),
    rawPageBytes: z.number().int().min(4),
  }).strict(),
}).strict()
/** Parsed worker assignment. */
export type WorkerAssignment = z.infer<typeof workerAssignmentSchema>

/** Values that `worker.patch.yml` reads from `ctx.workerAssignment`. */
export interface WorkerComposition {
  /** Profiles whose endpoint is the relay and whose credential is the relay token. */
  providers: Record<string, Record<string, unknown>>
  defaultModel: WorkerAssignment['defaultModel']
  history: WorkerPersistenceConfig
}

declare module '@arx-ai/cordis' {
  interface Context {
    /** Assignment of an isolated web-auth worker, provided before any composition row mounts. */
    workerAssignment: WorkerComposition
  }
}

/** One serving worker process. */
export interface Worker {
  /**
   * Stop accepting requests, dispose the composition and close the relay forwarder. Rejects when the composition
   * reported an error during disposal; then control may lack the last events of a session.
   */
  close(): Promise<void>
}

/**
 * Listen on a loopback port and forward every connection to a Unix socket. The worker has a private network
 * namespace, so only its own processes reach the port. Provider SDKs, `fetch`, npm and git need a TCP address.
 */
async function forwardTo(path: string): Promise<{ url: string; close(): void }> {
  const forwarder = createTcpServer((client) => {
    // A failure of either side destroys both; the HTTP client on this side reports it.
    pipeline(client, connect(path), client, () => {})
  })
  forwarder.listen(0, '127.0.0.1')
  await once(forwarder, 'listening')
  return { url: `http://127.0.0.1:${String((forwarder.address() as AddressInfo).port)}`, close: () => { forwarder.close() } }
}

/** Boot the worker composition for `assignment`; the current directory is the assigned workspace volume. */
async function start(assignment: WorkerAssignment): Promise<{ carrier: FetchHandler; idle(): boolean; dispose(): Promise<void> }> {
  // The default home belongs to a person, and this program replaces a profile in the home it uses.
  if (!process.env.ARX_HOME) throw new Error('ARX_HOME must name a directory of this worker alone')
  const forwarder = await forwardTo(assignment.relaySocket)
  const egress = assignment.egressSocket === undefined ? undefined : await forwardTo(assignment.egressSocket)
  let ctx: Context | undefined
  let errors = 0
  const dispose = async (): Promise<void> => {
    const before = errors
    try { await ctx?.fiber.dispose() } finally { forwarder.close(); egress?.close() }
    // Disposal never rejects: a failed final history write reaches only the logger.
    if (errors > before) throw new Error('the composition reported errors while it stopped')
  }
  try {
    const relay = forwarder.url
    process.env[RELAY_TOKEN_ENV] = assignment.relayToken
    // Commands inherit these. Tools differ in the case that they read.
    const local = 'localhost,127.0.0.1,::1'
    Object.assign(process.env, egress === undefined ? {}
      : { HTTPS_PROXY: egress.url, https_proxy: egress.url, NO_PROXY: local, no_proxy: local })
    const { workerId, userId, projectId, workspaceId } = assignment
    const composition: WorkerComposition = {
      providers: Object.fromEntries(Object.entries(assignment.providers).map(([route, profile]) => [route,
        { ...profile, apiKeyEnv: RELAY_TOKEN_ENV, baseURL: relay + MODEL_RELAY_PATH + encodeURIComponent(route) }])),
      defaultModel: assignment.defaultModel,
      history: { ...assignment.history, workerId, userId, projectId, workspaceId,
        controlOrigin: relay, fixtureLoopback: true, volumePath: process.cwd() },
    }
    const directory = resolveProfileDir(PROFILE)
    // The agent can write this directory, so a later process does not compose from what it finds there.
    rmSync(directory, { recursive: true, force: true })
    healProfilesModuleFallback(PACKAGE_MANIFEST)
    initProfile(directory, ['@arx-ai/arx-base', '@arx-ai/arx-web-auth'])
    const profile = loadProfile(WORKER_NAME, PROFILE, PACKAGE_MANIFEST, undefined, { userLayer: false })
    const root = join(directory, 'cordis.yml')
    writeFileSync(root, '[]\n')
    ctx = await boot(WORKER_NAME, root, profile.layers.flatMap(layer => layer.patches), (host) => {
      host.provide('workerAssignment', composition)
      // Set directly, because `exporter()` binds it to the root fiber and it would miss the errors of disposal. Level 0
      // is errors. A message can quote user content, so only its source and the classes of its errors are written.
      host.logger.exporters.set(-1, { levels: { default: 0 }, export: ({ name, args }) => {
        errors += 1
        const classes = args.filter(arg => arg instanceof Error).map(error => error.name)
        process.stderr.write(`${WORKER_NAME}: error in ${[name, ...classes].join(': ')}\n`)
      } })
    })
    // The registry lists stored sessions when it mounts, so it follows the capability.
    const { agents } = ctx
    ctx.ownedWorkerHistory.bind(assignment.capability, { userId, projectId, workspaceId } as OwnerScope)
    await ctx.loader.create({ name: '@arx-ai/arx-workspace' })
    await ctx.loader.await()
    const { agentDefaultModel } = ctx
    // The base bundle mounts the canonical provider, whose dispatcher the service interface does not declare.
    const gateway = ctx.typertGateway as TypertGatewayService
    const carrier = toOwnedWorkerFetch(ctx, { cwd: process.cwd(),
      defaultModelSelection: () => agentDefaultModel.currentSelection() }, gateway.dispatchRpc.bind(gateway))
    return { carrier, idle: () => agents.list().every(agent => agent.status === 'idle'), dispose }
  } catch (error) {
    // The boot error is the cause; each disposal error is already on stderr.
    await Promise.allSettled([dispose()])
    throw error
  }
}

/**
 * Serve one workspace on `server`. Until the first request to {@link WORKER_ASSIGNMENT_PATH} succeeds, every
 * other request is refused with 503. The first assignment is final: a process never changes its workspace, and a
 * process that replaces a dead one starts without any.
 * @param server - HTTP server on a socket that only the supervisor can open.
 * @param failed - Called after a refused or failed assignment was answered or its peer disconnected; the process must
 *   then exit, because it cannot accept another assignment.
 * @returns The worker's stop control.
 */
export function serveWorker(server: Server, failed: (error: unknown) => void): Worker {
  let running: ReturnType<typeof start> | undefined
  let serving: Awaited<ReturnType<typeof start>> | undefined
  const requests = new Map<string, Promise<void>>()
  const settled = new Set<string>()
  const assign = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (running !== undefined) { response.writeHead(409).end(); return }
    running = json(request).then(body => start(workerAssignmentSchema.parse(body)))
    try {
      serving = await running
      // The response stays open for the life of the process, so its end tells the supervisor that the process ended.
      response.writeHead(200).flushHeaders()
    } catch (error) {
      // The cause can name operator configuration, so only this process reports it.
      finished(response, () => { failed(error) })
      response.writeHead(500).end()
    }
  }
  server.on('request', (request: IncomingMessage, response: ServerResponse) => {
    if (request.url === WORKER_ASSIGNMENT_PATH) { void assign(request, response); return }
    if (serving === undefined) { response.writeHead(503).end(); return }
    if (request.url === WORKER_IDLE_PATH) { response.writeHead(serving.idle() ? 204 : 409).end(); return }
    if (request.url?.startsWith(WORKER_SETTLED_PATH) === true) {
      const target = request.url.slice(WORKER_SETTLED_PATH.length)
      // The closed request can still be unread in its own connection.
      settled.add(target)
      void Promise.resolve(requests.get(target)).then(() => { response.writeHead(204).end() })
      return
    }
    const id = String(request.headers['x-arx-operation-id'])
    if (settled.has(id)) { response.writeHead(403).end(); return }
    requests.set(id, bridge(request, response, serving.carrier).catch((error: unknown) => {
      // The message can quote user content, so only the class is reported.
      process.stderr.write(`${WORKER_NAME}: request failed: ${(error as Error).name}\n`)
      response.destroy()
    }).finally(() => { requests.delete(id) }))
  })
  return {
    async close() {
      server.close()
      server.closeAllConnections()
      const started = await running?.catch(() => undefined)
      await started?.dispose()
    },
  }
}
