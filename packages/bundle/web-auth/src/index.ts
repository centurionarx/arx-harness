/**
 * The isolated project worker of the web-auth deployment: one process that serves one workspace of one user.
 * A supervisor assigns the workspace once over the inherited listening socket; the worker then boots the arx
 * composition and answers owner-scoped API requests on the same socket.
 * @module @arx-ai/arx-web-auth
 */
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import type { AddressInfo, Server as TcpServer } from 'node:net'
import { pipeline } from 'node:stream'
import { json } from 'node:stream/consumers'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { Context } from '@arx-ai/cordis'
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
  /** Token that identifies this worker to the model relay; it is not a provider credential. */
  relayToken: z.string().min(1),
  /** `arx-llm-pi-ai` provider profiles by route. The worker replaces their endpoint and credential. */
  providers: z.record(z.string().min(1), z.record(z.string(), z.unknown())),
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
  /** Stop accepting requests, dispose the composition and close the relay forwarder. */
  close(): Promise<void>
}

/**
 * Listen on a loopback port and forward every connection to a Unix socket. The worker has a private network
 * namespace, so only its own processes reach the port. Provider SDKs and `fetch` need a TCP address.
 */
async function forwardTo(path: string): Promise<TcpServer> {
  const forwarder = createTcpServer((client) => {
    // A failure of either side destroys both; the HTTP client on this side reports it.
    pipeline(client, connect(path), client, () => {})
  })
  forwarder.listen(0, '127.0.0.1')
  await once(forwarder, 'listening')
  return forwarder
}

/** Boot the worker composition for `assignment`; the current directory is the assigned workspace volume. */
async function start(assignment: WorkerAssignment): Promise<{ carrier: FetchHandler; dispose(): Promise<void> }> {
  const forwarder = await forwardTo(assignment.relaySocket)
  let ctx: Context | undefined
  const dispose = async (): Promise<void> => {
    try { await ctx?.fiber.dispose() } finally { forwarder.close() }
  }
  try {
    const relay = `http://127.0.0.1:${String((forwarder.address() as AddressInfo).port)}`
    process.env[RELAY_TOKEN_ENV] = assignment.relayToken
    const { workerId, userId, projectId, workspaceId } = assignment
    const composition: WorkerComposition = {
      providers: Object.fromEntries(Object.entries(assignment.providers).map(([route, profile]) => [route,
        { ...profile, apiKeyEnv: RELAY_TOKEN_ENV, baseURL: relay + MODEL_RELAY_PATH + encodeURIComponent(route) }])),
      defaultModel: assignment.defaultModel,
      history: { ...assignment.history, workerId, userId, projectId, workspaceId,
        controlOrigin: relay, fixtureLoopback: true, volumePath: process.cwd() },
    }
    healProfilesModuleFallback(PACKAGE_MANIFEST)
    const directory = resolveProfileDir(PROFILE)
    initProfile(directory, ['@arx-ai/arx-base', '@arx-ai/arx-web-auth'])
    const profile = loadProfile(WORKER_NAME, PROFILE, PACKAGE_MANIFEST, undefined, { userLayer: false })
    const root = join(directory, 'cordis.yml')
    writeFileSync(root, '[]\n')
    ctx = await boot(WORKER_NAME, root, profile.layers.flatMap(layer => layer.patches), (host) => {
      host.provide('workerAssignment', composition)
    })
    // The registry lists stored sessions when it mounts, so it follows the capability.
    ctx.ownedWorkerHistory.bind(assignment.capability, { userId, projectId, workspaceId } as OwnerScope)
    await ctx.loader.create({ name: '@arx-ai/arx-workspace' })
    await ctx.loader.await()
    const { agentDefaultModel } = ctx
    // The base bundle mounts the canonical provider, whose dispatcher the service interface does not declare.
    const gateway = ctx.typertGateway as TypertGatewayService
    const carrier = toOwnedWorkerFetch(ctx, { cwd: process.cwd(),
      defaultModelSelection: () => agentDefaultModel.currentSelection() }, gateway.dispatchRpc.bind(gateway))
    return { carrier, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

/**
 * Serve one workspace on `server`. Until the first request to {@link WORKER_ASSIGNMENT_PATH} succeeds, every
 * other request is refused with 503. The first assignment is final: a process never changes its workspace, and a
 * process that replaces a dead one starts without any.
 * @param server - HTTP server on a socket that only the supervisor can open.
 * @param failed - Called after a refused or failed assignment was answered; the process must then exit, because
 *   it cannot accept another assignment.
 * @returns The worker's stop control.
 */
export function serveWorker(server: Server, failed: (error: unknown) => void): Worker {
  let running: ReturnType<typeof start> | undefined
  let carrier: FetchHandler | undefined
  const assign = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (running !== undefined) { response.writeHead(409).end(); return }
    running = json(request).then(body => start(workerAssignmentSchema.parse(body)))
    try {
      carrier = (await running).carrier
      response.writeHead(204).end()
    } catch (error) {
      // The cause can name operator configuration, so only this process reports it.
      response.writeHead(500).end(() => { failed(error) })
    }
  }
  server.on('request', (request: IncomingMessage, response: ServerResponse) => {
    if (request.url === WORKER_ASSIGNMENT_PATH) { void assign(request, response); return }
    if (carrier === undefined) { response.writeHead(503).end(); return }
    bridge(request, response, carrier).catch((error: unknown) => {
      // The message can quote user content, so only the class is reported.
      process.stderr.write(`${WORKER_NAME}: request failed: ${(error as Error).name}\n`)
      response.destroy()
    })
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
