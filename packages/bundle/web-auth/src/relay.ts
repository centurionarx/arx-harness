/**
 * The only way out of an isolated worker: session history to control and inference requests to the model
 * providers. Everything a worker sends is untrusted, because the agent's commands can send it as well.
 * @module @arx-ai/arx-web-auth/relay
 */
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { WORKER_BROKER_PATH, WORKER_CAPABILITY_HEADER } from '@arx-ai/arx-isolated-project-runtime/broker-contract'
import { MODEL_RELAY_PATH } from './index.ts'

/** The one path of each wire protocol that runs inference; the provider key opens no other path. */
const INFERENCE_PATHS = {
  'openai-completions': '/chat/completions',
  'openai-responses': '/responses',
  'anthropic-messages': '/v1/messages',
} as const
const HOUR_MS = 3_600_000

/** Model access of every worker. */
export const modelRelaySchema = z.object({
  /** Providers by route. */
  providers: z.record(z.string().min(1), z.object({
    /** `arx-llm-pi-ai` profile that the worker receives. It must list its models, and only those are admitted. */
    profile: z.looseObject({
      api: z.enum(Object.keys(INFERENCE_PATHS) as [keyof typeof INFERENCE_PATHS]),
      models: z.array(z.looseObject({ id: z.string().min(1) })).min(1),
      headers: z.never().optional(),
    }),
    /** Real endpoint, without the protocol's own path. Plain HTTP is for a loopback model server. */
    baseURL: z.url({ protocol: /^https?$/ }).refine((value) => {
      const { protocol, hostname } = new URL(value)
      return protocol === 'https:' || ['127.0.0.1', '[::1]', 'localhost'].includes(hostname)
    }, 'an endpoint outside loopback must use HTTPS'),
    /** Headers with the real credential. They never reach a worker. */
    headers: z.record(z.string(), z.string()),
  }).strict()),
  /** Inference requests that one user may start within an hour, over all of the user's workers. */
  requestsPerHour: z.number().int().positive(),
  /** Inference requests of one user that may run at the same time. */
  concurrentRequests: z.number().int().positive(),
  /** Largest inference request body. */
  maxRequestBytes: z.number().int().positive(),
}).strict()
/** Parsed model access. */
export type ModelRelayConfig = z.infer<typeof modelRelaySchema>

/** The part of an inference request that the relay checks. */
const inferenceSchema = z.looseObject({
  model: z.string(),
  // A tool with another type runs at the provider, for example a Web search, and would bypass the site list.
  tools: z.array(z.looseObject({ type: z.enum(['function', 'custom']).optional() })).optional(),
  mcp_servers: z.never().optional(),
  web_search_options: z.never().optional(),
  plugins: z.never().optional(),
  background: z.literal(false).optional(),
})

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.byteLength
    if (size > maxBytes) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parseInference(body: Buffer): z.infer<typeof inferenceSchema> | undefined {
  let value: unknown
  try { value = JSON.parse(body.toString()) }
  catch { return undefined } // Only JSON syntax can fail here, and the caller answers it like any other refused body.
  return inferenceSchema.safeParse(value).data
}

/**
 * Create the listener of the relay's Unix socket.
 * @param controlOrigin - Origin of control's worker-history broker.
 * @param config - Model access.
 * @param userOf - Resolves the relay token of a running worker to its user.
 * @param log - Receives one line per provider refusal; it never contains a credential or user content.
 * @returns The HTTP listener.
 */
export function createRelay(controlOrigin: string, config: ModelRelayConfig, userOf: (token: string) => string | undefined,
  log: (line: string) => void): RequestListener {
  // ponytail: one small entry per user that ever used a model, kept until the supervisor restarts, which also
  // resets the counts. Upgrade path: account usage in control, together with a spending limit.
  const usage = new Map<string, { since: number; started: number; running: number }>()

  /** Send one request and stream its answer. `refusals: false` answers 502 instead of passing a 401 or 403 on. */
  const forward = async (response: ServerResponse, url: string, init: RequestInit, refusals: boolean): Promise<number> => {
    const controller = new AbortController()
    response.once('close', () => { controller.abort() })
    const result = await fetch(url, { ...init, method: 'POST', redirect: 'error', signal: controller.signal })
    if (!refusals && (result.status === 401 || result.status === 403)) {
      await result.body?.cancel()
      response.writeHead(502).end()
      return result.status
    }
    const headers = ['content-type', 'retry-after', 'cache-control'].flatMap((name) => {
      const value = result.headers.get(name)
      return value === null ? [] : [[name, value] as const]
    })
    response.writeHead(result.status, Object.fromEntries(headers))
    if (result.body === null) response.end()
    else await pipeline(Readable.fromWeb(result.body as Parameters<typeof Readable.fromWeb>[0]), response)
    return result.status
  }

  const history = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // Control authenticates the capability and bounds the body.
    await forward(response, new URL(WORKER_BROKER_PATH, controlOrigin).href, {
      headers: { 'content-type': 'application/json',
        [WORKER_CAPABILITY_HEADER]: String(request.headers[WORKER_CAPABILITY_HEADER] ?? '') },
      body: Readable.toWeb(request) as unknown as ReadableStream, duplex: 'half',
    } as RequestInit, true)
  }

  const model = async (request: IncomingMessage, response: ServerResponse, path: string, search: string): Promise<void> => {
    // The Anthropic SDK sends its key in `x-api-key`; the others use a bearer token.
    const token = request.headers['x-api-key'] ?? request.headers.authorization?.replace(/^Bearer /, '')
    const user = userOf(String(token))
    if (user === undefined) { response.writeHead(401).end(); return }
    const [route, provider] = Object.entries(config.providers).find(([name, { profile }]) =>
      path === MODEL_RELAY_PATH + encodeURIComponent(name) + INFERENCE_PATHS[profile.api]) ?? []
    if (route === undefined || provider === undefined) { response.writeHead(404).end(); return }
    const body = await readBody(request, config.maxRequestBytes)
    if (body === undefined) { response.writeHead(413).end(); return }
    const inference = parseInference(body)
    if (inference === undefined || !provider.profile.models.some(({ id }) => id === inference.model)) {
      response.writeHead(403).end(); return
    }
    const now = Date.now()
    let used = usage.get(user)
    if (used === undefined) usage.set(user, used = { since: now, started: 0, running: 0 })
    if (now - used.since >= HOUR_MS) { used.since = now; used.started = 0 }
    if (used.started >= config.requestsPerHour || used.running >= config.concurrentRequests) {
      response.writeHead(429, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'The model usage limit of this account was reached' } }))
      return
    }
    used.started += 1
    used.running += 1
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      for (const name of ['accept', 'anthropic-version', 'anthropic-beta']) {
        const value = request.headers[name]
        if (value !== undefined) headers[name] = String(value)
      }
      // A provider can quote part of the credential when it refuses it, so the worker does not see that answer.
      const status = await forward(response, provider.baseURL.replace(/\/$/, '') + INFERENCE_PATHS[provider.profile.api] + search,
        { headers: { ...headers, ...provider.headers }, body: new Uint8Array(body) }, false)
      if (status === 401 || status === 403) log(`provider ${route} refused the configured credential (${String(status)})`)
    } finally { used.running -= 1 }
  }

  return (request, response) => {
    const [path, query] = (request.url as string).split('?', 2) as [string, string?]
    const task = request.method !== 'POST' ? undefined
      : path === WORKER_BROKER_PATH ? history(request, response)
        : path.startsWith(MODEL_RELAY_PATH) ? model(request, response, path, query === undefined ? '' : `?${query}`) : undefined
    if (task === undefined) { response.writeHead(404).end(); return }
    task.catch((error: unknown) => {
      // The worker left, or `pipeline` ended an answer that had already begun.
      if (response.destroyed) return
      log(`relay request failed: ${(error as Error).name}`)
      response.writeHead(502).end()
    })
  }
}
