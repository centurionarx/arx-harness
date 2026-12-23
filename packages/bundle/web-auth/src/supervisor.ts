/**
 * The supervisor of the web-auth deployment: it gives every workspace its own worker process, forwards control's
 * requests to it, and confirms that a cancelled operation has stopped. A {@link WorkerHost} starts, isolates and
 * kills the processes; the supervisor decides when.
 * @module @arx-ai/arx-web-auth/supervisor
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage, OutgoingHttpHeaders, RequestListener, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { workspaceVolumeName } from '@arx-ai/arx-project-storage'
import type { OwnerScope } from '@arx-ai/arx-web-identity'
import { WORKER_CAPABILITY_HEADER } from '@arx-ai/arx-isolated-project-runtime/broker-contract'
import { WORKER_ASSIGNMENT_PATH, WORKER_IDLE_PATH, workerAssignmentSchema } from './index.ts'
import type { WorkerAssignment } from './index.ts'
import { createRelay, modelRelaySchema } from './relay.ts'

/** Everything the operator decides about the supervisor. */
export const supervisorConfigSchema = z.object({
  /** Bearer credential that control sends. */
  credential: z.string().min(32),
  /** Origin of control's worker-history broker. */
  controlOrigin: z.url({ protocol: /^https?$/ }),
  /** Path of the relay's Unix socket as a worker sees it. */
  relaySocket: z.string().min(1),
  /** Worker processes that may exist at the same time on this machine. */
  maxWorkers: z.number().int().positive(),
  /** Deadline of one worker start, from the process to a served assignment. */
  startTimeoutMs: z.number().int().positive(),
  /** Time without an open request after which a worker whose agents are idle is stopped. */
  idleWorkerMs: z.number().int().positive(),
  models: modelRelaySchema,
  /** Model of a session that has not chosen one. */
  defaultModel: workerAssignmentSchema.shape.defaultModel,
  /** Bounds of every history exchange between a worker and control. */
  history: workerAssignmentSchema.shape.history,
}).strict().refine(({ defaultModel, models }) => Object.hasOwn(models.providers, defaultModel.provider)
  && models.providers[defaultModel.provider]?.profile.models.some(({ id }) => id === defaultModel.model),
'defaultModel must name a configured provider and one of its models')
/** Parsed supervisor configuration. */
export type SupervisorConfig = z.infer<typeof supervisorConfigSchema>

/** Starts and kills isolated worker processes. `volume` is the directory name of the workspace volume. */
export interface WorkerHost {
  /**
   * Make a new, unassigned worker process reachable for `volume`.
   * @param volume - Volume name; at most one worker of it exists.
   * @returns Path of the Unix socket that the process serves.
   */
  start(volume: string): Promise<string>
  /**
   * Stop the worker and every process it started, by force after the host's own deadline.
   * @param volume - Volume name; an unknown one is already stopped.
   * @returns Resolves only when none of those processes can run any more. A rejection means that this is unknown.
   */
  stop(volume: string): Promise<void>
  /** Stop every worker of an earlier supervisor process, with the guarantee of {@link WorkerHost.stop}. */
  stopAll(): Promise<void>
}

interface Worker {
  readonly volume: string
  readonly userId: string
  readonly relayToken: string
  /** Operation whose capability the assignment carries. */
  readonly starter: string
  /** Socket path, after the worker accepted its assignment. */
  readonly ready: Promise<string>
  /** Requests that are being answered now. */
  open: number
  lastUsed: number
  /** Set once the worker must not receive another request; the process may still run. */
  retired: boolean
  stopping?: Promise<void>
  idleTimer?: NodeJS.Timeout
}
interface Operation {
  readonly id: string
  readonly stream: boolean
  readonly controller: AbortController
  readonly done: Promise<void>
  /** Worker that this operation started, or that received its request. */
  worker?: Worker
}
/** Owner of an operation id, and whether a cancellation closed the id. */
interface KnownOperation { readonly userId: string; readonly seen: number; cancelled: boolean }

/** Ends a request with a fixed status and no body. */
class Refusal extends Error {
  constructor(readonly status: number) { super(`refused with ${String(status)}`) }
}

/** How long a finished or cancelled operation id is remembered. Control never reuses an id, so only a delayed request needs it. */
const REMEMBER_MS = 3_600_000
const CANCEL_PATH = /^\/_arx\/operations\/([\w-]{1,64})\/cancel$/
/** Request headers a worker reads. The supervisor's credential is not among them. */
const REQUEST_HEADERS = ['accept', 'content-type', 'content-length', 'x-arx-operation-id', 'x-arx-user-id',
  'x-arx-project-id', 'x-arx-workspace-id', WORKER_CAPABILITY_HEADER]
const RESPONSE_HEADERS = ['cache-control', 'content-disposition', 'content-length', 'content-type', 'x-arx-export-sessions', 'x-arx-quiescent']

function pick(headers: IncomingMessage['headers'], names: readonly string[]): OutgoingHttpHeaders {
  return Object.fromEntries(names.flatMap(name => headers[name] === undefined ? [] : [[name, headers[name]]]))
}
function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name]
  return typeof value === 'string' && value !== '' ? value : undefined
}
const digest = (value: string): Buffer => createHash('sha256').update(value).digest()

/** A running supervisor. The caller owns both servers and their transport security. */
export interface Supervisor {
  /** Serves control: owner-scoped API requests and cancellations. */
  readonly control: RequestListener
  /** Serves the workers' relay socket. */
  readonly relay: RequestListener
  /** Refuse new requests and stop every worker. Rejects when a stop is not confirmed. */
  close(): Promise<void>
}

/**
 * Stop the workers of an earlier supervisor process, then create the supervisor. Only after that stop can it confirm
 * an operation id it does not know, because no process that could have run it exists.
 * @param config - Operator configuration.
 * @param host - Starts and kills worker processes.
 * @param log - Receives diagnostics without credentials or user content.
 * @returns The listeners and the stop control.
 */
export async function createSupervisor(config: SupervisorConfig, host: WorkerHost,
  log: (line: string) => void): Promise<Supervisor> {
  const workers = new Map<string, Worker>()
  const operations = new Map<string, Operation>()
  const known = new Map<string, KnownOperation>()
  const credential = digest(`Bearer ${config.credential}`)
  let closing = false

  const remember = (id: string, userId: string): KnownOperation => {
    const now = Date.now()
    // Insertion order is age order. The id of an operation that still exists is kept at any age.
    for (const [old, { seen }] of known) {
      if (now - seen < REMEMBER_MS) break
      if (!operations.has(old)) known.delete(old)
    }
    const entry = known.get(id) ?? { userId, seen: now, cancelled: false }
    known.set(id, entry)
    return entry
  }

  /** Stop a worker once; a failed stop leaves it retired, so the next caller tries again. */
  const stop = (worker: Worker): Promise<void> => {
    worker.retired = true
    clearTimeout(worker.idleTimer)
    worker.stopping ??= (async () => {
      const own = [...operations.values()].filter(operation => operation.worker === worker)
      for (const operation of own) operation.controller.abort()
      try {
        await host.stop(worker.volume)
        workers.delete(worker.volume)
        for (const operation of own) operations.delete(operation.id)
      } finally { delete worker.stopping }
    })()
    return worker.stopping
  }
  const stopInBackground = (worker: Worker, reason: string): void => {
    log(`worker ${worker.volume} ${reason}`)
    stop(worker).catch((error: unknown) => { log(`worker ${worker.volume} stop was not confirmed: ${(error as Error).name}`) })
  }

  const assign = async (worker: Pick<Worker, 'volume' | 'relayToken'>, scope: OwnerScope, capability: string,
    ended: () => void): Promise<string> => {
    const signal = AbortSignal.timeout(config.startTimeoutMs)
    const socketPath = await host.start(worker.volume)
    const assignment: WorkerAssignment = { workerId: randomUUID(), ...scope, capability,
      relaySocket: config.relaySocket, relayToken: worker.relayToken,
      providers: Object.fromEntries(Object.entries(config.models.providers).map(([route, { profile }]) => [route, profile])),
      defaultModel: config.defaultModel, history: config.history }
    const request = httpRequest({ socketPath, path: WORKER_ASSIGNMENT_PATH, method: 'POST', agent: false })
    request.on('error', () => {}) // `once` below reports it before the response, and `ended` after it.
    request.end(JSON.stringify(assignment))
    const abort = (): void => { request.destroy() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const [response] = await once(request, 'response', { signal }) as [IncomingMessage]
      if (response.statusCode !== 200) { request.destroy(); throw new Error('assignment refused') }
      // The worker never ends this response, so its end is the end of the process.
      response.on('error', () => {}).on('close', ended).resume()
      return socketPath
    } finally { signal.removeEventListener('abort', abort) }
  }

  const start = (volume: string, scope: OwnerScope, capability: string, starter: string): Worker => {
    const relayToken = randomBytes(32).toString('base64url')
    const worker: Worker = { volume, userId: scope.userId, relayToken, starter, open: 0, lastUsed: Date.now(), retired: false,
      ready: assign({ volume, relayToken }, scope, capability, () => {
        if (!worker.retired) stopInBackground(worker, 'ended by itself')
      }) }
    workers.set(volume, worker)
    worker.ready.catch((error: unknown) => {
      if (!worker.retired) stopInBackground(worker, `did not start: ${(error as Error).name}`)
    })
    return worker
  }

  /**
   * Whether a worker can stop without losing work. One without operations declared that itself. Otherwise it is asked,
   * because an operation outlives its request: control cancels it only when the login ends.
   */
  const isIdle = async (worker: Worker): Promise<boolean> => {
    if (worker.open > 0 || worker.retired) return false
    if (![...operations.values()].some(operation => operation.worker === worker)) return true
    try {
      const request = httpRequest({ socketPath: await worker.ready, path: WORKER_IDLE_PATH, agent: false,
        signal: AbortSignal.timeout(config.startTimeoutMs) })
      request.end()
      const [response] = await once(request, 'response') as [IncomingMessage]
      response.resume()
      // A request may have arrived while the worker answered.
      return response.statusCode === 204 && worker.open === 0 && !worker.retired
    } catch { return false } // Start, connection and timeout failures: each has its own handling, and none proves idleness.
  }
  const armIdleTimer = (worker: Worker): void => {
    clearTimeout(worker.idleTimer)
    if (worker.open > 0 || worker.retired) return
    worker.idleTimer = setTimeout(() => {
      void isIdle(worker).then((idle) => { if (idle) stopInBackground(worker, 'is idle'); else armIdleTimer(worker) })
    }, config.idleWorkerMs)
  }

  /** Worker of the workspace, started when none runs; the request counts as open on it when this resolves. */
  const acquire = async (operation: Operation, scope: OwnerScope, capability: string): Promise<Worker> => {
    const volume = workspaceVolumeName(scope)
    for (;;) {
      operation.controller.signal.throwIfAborted()
      let worker = workers.get(volume)
      if (worker?.retired === true) { await stop(worker); continue }
      if (worker === undefined) {
        if (workers.size >= config.maxWorkers) {
          const candidates = [...workers.values()].sort((a, b) => a.lastUsed - b.lastUsed)
          let victim: Worker | undefined
          for (const candidate of candidates) if (await isIdle(candidate)) { victim = candidate; break }
          if (victim === undefined) { log('every worker place is in use'); throw new Refusal(503) }
          await stop(victim)
          continue
        }
        worker = start(volume, scope, capability, operation.id)
        operation.worker = worker
      }
      worker.open += 1
      return worker
    }
  }

  /** An unscoped request reads what every worker of the user answers alike, except the skills of a workspace. */
  const unscoped = (userId: string, path: string): Worker => {
    const own = [...workers.values()].filter(worker => worker.userId === userId && !worker.retired)
    const [worker] = own
    if (worker === undefined || (path === '/api/skill.list' && own.length > 1)) throw new Refusal(503)
    worker.open += 1
    return worker
  }

  const untilAborted = async <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
    signal.throwIfAborted()
    const aborted = once(signal, 'abort')
    return await Promise.race([promise, aborted.then(() => { throw signal.reason as Error })])
  }

  /** Forward one request; resolves with whether the worker declared that no work remains. */
  const forward = async (operation: Operation, socketPath: string, incoming: IncomingMessage,
    outgoing: ServerResponse): Promise<boolean> => {
    const { signal } = operation.controller
    const upstream = httpRequest({ socketPath, path: incoming.url, method: incoming.method,
      headers: pick(incoming.headers, REQUEST_HEADERS), agent: false, signal })
    const answered = once(upstream, 'response', { signal }) as Promise<[IncomingMessage]>
    const [[response]] = await Promise.all([answered, pipeline(incoming, upstream, { signal })])
    outgoing.writeHead(response.statusCode as number, { ...pick(response.headers, RESPONSE_HEADERS), 'x-arx-operation-id': operation.id })
    outgoing.flushHeaders()
    await pipeline(response, outgoing, { signal })
    return response.headers['x-arx-quiescent'] === 'true'
  }

  const dispatch = async (incoming: IncomingMessage, outgoing: ServerResponse, userId: string): Promise<void> => {
    const id = header(incoming, 'x-arx-operation-id'), capability = header(incoming, WORKER_CAPABILITY_HEADER)
    if (id === undefined || capability === undefined) throw new Refusal(400)
    const owner = remember(id, userId)
    if (owner.userId !== userId || owner.cancelled || operations.has(id)) throw new Refusal(403)
    const projectId = header(incoming, 'x-arx-project-id'), workspaceId = header(incoming, 'x-arx-workspace-id')
    const path = new URL(incoming.url as string, 'http://control.invalid').pathname
    let finish!: () => void
    const operation: Operation = { id, stream: path.startsWith('/api/events.'), controller: new AbortController(),
      done: new Promise((resolve) => { finish = resolve }) }
    const { signal } = operation.controller
    operations.set(id, operation)
    outgoing.once('close', () => { if (!outgoing.writableFinished) operation.controller.abort() })
    try {
      for (;;) {
        const worker = await untilAborted(projectId === undefined || workspaceId === undefined
          ? Promise.resolve().then(() => unscoped(userId, path))
          : acquire(operation, { userId, projectId, workspaceId } as OwnerScope, capability), signal)
        try {
          let socketPath: string
          try { socketPath = await untilAborted(worker.ready, signal) }
          catch (error) {
            // The start used the capability of another operation, which can have been cancelled meanwhile.
            if (signal.aborted || worker.starter === id) throw error
            continue
          }
          if (worker.retired) continue
          operation.worker = worker
          if (await forward(operation, socketPath, incoming, outgoing)) operations.delete(id)
          return
        } finally {
          worker.open -= 1
          worker.lastUsed = Date.now()
          armIdleTimer(worker)
        }
      }
    } finally {
      // Nothing ran for it, so there is nothing to cancel.
      if (operation.worker === undefined) operations.delete(id)
      finish()
    }
  }

  /** Confirm that an operation has stopped and that no later request can use its id. */
  const cancel = async (id: string, userId: string, outgoing: ServerResponse): Promise<void> => {
    const owner = remember(id, userId)
    if (owner.userId !== userId) throw new Refusal(403)
    owner.cancelled = true
    const operation = operations.get(id)
    if (operation !== undefined) {
      operation.controller.abort()
      await operation.done
      // An operation that ended without remaining work is no longer registered.
      const worker = operations.has(id) ? operation.worker : undefined
      // ponytail: a worker cannot attribute its work to an operation. Any request other than an event stream may have
      // started a turn, and a worker without other operations may hold pending questions, so both stop the whole
      // worker. Upgrade path: the worker tracks the turn of each operation.
      if (worker !== undefined && (worker.retired || !operation.stream
        || ![...operations.values()].some(other => other !== operation && other.worker === worker))) await stop(worker)
      operations.delete(id)
    }
    outgoing.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ operationId: id, quiescent: true }))
  }

  const control: RequestListener = (incoming, outgoing) => {
    const serve = async (): Promise<void> => {
      if (!timingSafeEqual(digest(incoming.headers.authorization ?? ''), credential)) throw new Refusal(401)
      if (closing) throw new Refusal(503)
      const userId = header(incoming, 'x-arx-user-id')
      if (userId === undefined) throw new Refusal(400)
      const target = incoming.method === 'POST' ? CANCEL_PATH.exec(incoming.url as string)?.[1] : undefined
      if (target !== undefined) { await cancel(target, userId, outgoing); return }
      if (incoming.url?.startsWith('/api/') !== true) throw new Refusal(404)
      await dispatch(incoming, outgoing, userId)
    }
    serve().catch((error: unknown) => {
      if (outgoing.destroyed) return // The caller left, or `pipeline` ended an answer that had already begun.
      if (!(error instanceof Refusal)) log(`request failed: ${(error as Error).name}`)
      outgoing.writeHead(error instanceof Refusal ? error.status : 503).end()
    })
  }

  await host.stopAll()
  return {
    control,
    relay: createRelay(config.controlOrigin, config.models,
      token => [...workers.values()].find(worker => !worker.retired && worker.relayToken === token)?.userId, log),
    async close() {
      closing = true
      for (const worker of workers.values()) { worker.retired = true; clearTimeout(worker.idleTimer) }
      for (const operation of operations.values()) operation.controller.abort()
      await host.stopAll()
    },
  }
}
