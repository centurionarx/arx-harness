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
    baseURL: z.url({ protocol: /^https?$/, abort: true }).refine((value) => {
      const { protocol, hostname, username, password, search, hash } = new URL(value)
      return username + password + search + hash === ''
        && (protocol === 'https:' || ['127.0.0.1', '[::1]', 'localhost'].includes(hostname))
    }, 'an endpoint must use HTTPS outside loopback and have no user info, query or fragment'),
    /** Headers with the real credential. They never reach a worker and replace a header of the same name. */
    headers: z.record(z.string().toLowerCase(), z.string().min(1)),
  }).strict()),
  /** Inference requests that one user may start in one window of an hour, over all workers. A refused one counts too. */
  requestsPerHour: z.number().int().positive(),
  /** Inference requests of one user that may run at the same time. */
  concurrentRequests: z.number().int().positive(),
  /** Largest inference request body. */
  maxRequestBytes: z.number().int().positive(),
}).strict()
/** Parsed model access. */
export type ModelRelayConfig = z.infer<typeof modelRelaySchema>

const fields = (...names: string[]): Record<string, z.ZodOptional<z.ZodUnknown>> =>
  Object.fromEntries(names.map(name => [name, z.unknown().optional()]))
/**
 * Every field that an inference request may have. Other fields can select another model, load stored data or run
 * something at the provider. A tool of another type runs at the provider, for example a Web search, and would bypass the
 * site list. The relay sends the parsed value, so a provider that reads JSON differently sees the same request.
 */
const INFERENCE_SCHEMAS = {
  'openai-completions': z.strictObject({ model: z.string(),
    tools: z.array(z.strictObject({ type: z.literal('function'), ...fields('function', 'cache_control') })).optional(),
    store: z.literal(false).optional(),
    ...fields('messages', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'stop', 'seed',
      'tool_choice', 'parallel_tool_calls', 'tool_stream', 'reasoning', 'reasoning_effort', 'thinking', 'enable_thinking',
      'chat_template_kwargs', 'chat_template_args', 'prompt_cache_key', 'prompt_cache_retention') }),
  'openai-responses': z.strictObject({ model: z.string(),
    tools: z.array(z.strictObject({ type: z.enum(['function', 'custom']),
      ...fields('name', 'description', 'parameters', 'strict', 'format', 'defer_loading') })).optional(),
    // Without the field, the provider stores the answer, and a later request could name it.
    instructions: z.string().optional(), store: z.literal(false).default(false),
    text: z.strictObject({ verbosity: z.unknown() }).optional(),
    ...fields('input', 'stream', 'max_output_tokens', 'temperature', 'top_p', 'tool_choice', 'parallel_tool_calls',
      'reasoning', 'include', 'prompt_cache_key', 'prompt_cache_options', 'prompt_cache_retention') }),
  'anthropic-messages': z.strictObject({ model: z.string(),
    tools: z.array(z.strictObject({ type: z.literal('custom').optional(), ...fields('name', 'description', 'input_schema', 'cache_control',
      'strict', 'eager_input_streaming', 'defer_loading', 'input_examples') })).optional(),
    fallbacks: z.array(z.strictObject({ model: z.string() })).optional(),
    output_config: z.strictObject({ effort: z.unknown() }).optional(),
    ...fields('messages', 'system', 'stream', 'max_tokens', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'tool_choice', 'thinking',
      'metadata', 'cache_control') }),
}

/** Content that the model adapters send. Any other type can make the provider load an address or a stored file, or run a tool. */
const CONTENT_TYPES = new Set(['text', 'image', 'base64', 'image_url', 'ephemeral', 'thinking', 'redacted_thinking', 'tool_use', 'tool_result',
  'tool_reference', 'tool_addition', 'tool_removal', 'function', 'custom', 'grammar', 'message', 'input_text', 'output_text', 'input_image',
  'refusal', 'reasoning', 'reasoning_text', 'summary_text', 'reasoning.text', 'reasoning.summary', 'reasoning.encrypted', 'function_call',
  'function_call_output', 'custom_tool_call', 'custom_tool_call_output', 'additional_tools', 'tool_search_call', 'tool_search_output'])
/** Every field of a message or of its content that the adapters send. A field can name an address or a stored item even without a type. */
const CONTENT_FIELDS = new Set(['role', 'content', 'type', 'text', 'name', 'id', 'call_id', 'tool_call_id', 'tool_calls', 'function', 'status',
  'phase', 'source', 'media_type', 'data', 'detail', 'image_url', 'url', 'cache_control', 'ttl', 'thinking', 'signature', 'tool_use_id', 'is_error',
  'summary', 'encrypted_content', 'output', 'annotations', 'refusal', 'reasoning', 'reasoning_content', 'reasoning_text', 'reasoning_details',
  'format', 'index', 'tools', 'tool', 'tool_name', 'description', 'strict', 'defer_loading', 'eager_input_streaming', 'syntax', 'definition',
  'execution', 'namespace', 'output_config', 'effort'])

/** Whether a tool schema refers only to itself. Some providers load a schema from its address. */
function isLocalSchema(value: unknown): boolean {
  return !/"\$(ref|dynamicRef|recursiveRef)":"(?!#)/.test(JSON.stringify([value]))
}

/** Whether the provider can answer from this content alone. */
function isSelfContained(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true
  if (Array.isArray(value)) return value.every(isSelfContained)
  return Object.entries(value).every(([key, item]: [string, unknown]) => {
    // Tool arguments are data for the model, with any field names.
    if (key === 'arguments' || key === 'input') return true
    if (key === 'parameters' || key === 'input_schema') return isLocalSchema(item)
    if (key === 'type') return typeof item === 'string' && CONTENT_TYPES.has(item)
    if (key === 'url' || (key === 'image_url' && typeof item !== 'object')) return typeof item === 'string' && item.startsWith('data:')
    return CONTENT_FIELDS.has(key) && isSelfContained(item)
  })
}

function refuse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message } }))
}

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

interface Inference {
  model: string
  fallbacks?: { model: string }[] | undefined
  tools?: unknown
  messages?: unknown
  system?: unknown
  input?: unknown
}
/** The request that may leave, with every model it names, or undefined when the relay refuses it. */
function parseInference(api: keyof typeof INFERENCE_SCHEMAS, body: Buffer): { models: string[]; body: string } | undefined {
  try {
    const inference: Inference = INFERENCE_SCHEMAS[api].parse(JSON.parse(body.toString()))
    const { model, fallbacks = [], messages, system, input, tools } = inference
    // The Responses protocol reads an item without a type and a role as a reference to a stored item. A message needs
    // content. A reasoning item can be a bare id, because some providers omit its encrypted content.
    const reference = Array.isArray(input) && input.some((item: { type?: unknown; role?: unknown; content?: unknown } | null) =>
      (item?.type ?? 'message') === 'message' && (item?.role === undefined || item.content === undefined))
    if (reference || ![messages, system, input].every(isSelfContained) || !isLocalSchema(tools)) return undefined
    return { models: [model, ...fallbacks.map(fallback => fallback.model)], body: JSON.stringify(inference) }
  } catch { return undefined } // Not JSON, a refused field, or nesting deeper than the stack. The caller answers each alike.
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

  /**
   * Send one request and stream its answer. With `secrets`, an error answer loses every occurrence of them, and a refused
   * credential becomes a 502, because a provider can quote the credential in whole or in part.
   */
  const forward = async (response: ServerResponse, url: string, init: RequestInit, secrets: string[]): Promise<number> => {
    const controller = new AbortController()
    response.once('close', () => { controller.abort() })
    const result = await fetch(url, { ...init, method: 'POST', redirect: 'error', signal: controller.signal })
    if (secrets.length > 0 && (result.status === 401 || result.status === 403)) {
      await result.body?.cancel()
      response.writeHead(502).end()
      return result.status
    }
    const headers = ['content-type', 'retry-after', 'cache-control'].flatMap((name) => {
      const value = result.headers.get(name)
      return value === null ? [] : [[name, value] as const]
    })
    response.writeHead(result.status, Object.fromEntries(headers))
    if (secrets.length > 0 && !result.ok) {
      response.end(secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), await result.text()))
    } else if (result.body === null) response.end()
    else await pipeline(Readable.fromWeb(result.body as Parameters<typeof Readable.fromWeb>[0]), response)
    return result.status
  }

  const history = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // Control authenticates the capability and bounds the body.
    await forward(response, new URL(WORKER_BROKER_PATH, controlOrigin).href, {
      headers: { 'content-type': 'application/json',
        [WORKER_CAPABILITY_HEADER]: String(request.headers[WORKER_CAPABILITY_HEADER] ?? '') },
      body: Readable.toWeb(request) as unknown as ReadableStream, duplex: 'half',
    } as RequestInit, [])
  }

  const model = async (request: IncomingMessage, response: ServerResponse, path: string, search: string): Promise<void> => {
    // The Anthropic SDK sends its key in `x-api-key`; the others use a bearer token.
    const token = request.headers['x-api-key'] ?? request.headers.authorization?.replace(/^Bearer /, '')
    const user = userOf(String(token))
    if (user === undefined) { response.writeHead(401).end(); return }
    const [route, provider] = Object.entries(config.providers).find(([name, { profile }]) =>
      path === MODEL_RELAY_PATH + encodeURIComponent(name) + INFERENCE_PATHS[profile.api]) ?? []
    if (route === undefined || provider === undefined) { response.writeHead(404).end(); return }
    const now = Date.now()
    let used = usage.get(user)
    if (used === undefined) usage.set(user, used = { since: now, started: 0, running: 0 })
    if (now - used.since >= HOUR_MS) { used.since = now; used.started = 0 }
    if (used.started >= config.requestsPerHour || used.running >= config.concurrentRequests) {
      refuse(response, 429, 'The model usage limit of this account was reached')
      return
    }
    // Counted before the body is read, so unfinished bodies are bounded as well.
    used.running += 1
    used.started += 1
    try {
      const body = await readBody(request, config.maxRequestBytes)
      if (body === undefined) { response.writeHead(413).end(); return }
      const inference = parseInference(provider.profile.api, body)
      if (inference?.models.every(model => provider.profile.models.some(({ id }) => id === model)) !== true) {
        refuse(response, 403, 'The request has a model, field or tool that this deployment does not allow')
        return
      }
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      for (const name of ['accept', 'anthropic-version', 'anthropic-beta']) {
        const value = request.headers[name]
        if (value !== undefined) headers[name] = String(value)
      }
      // The whole header value first, then the credential without its scheme, such as `Bearer`.
      const secrets = Object.values(provider.headers).flatMap(value => [value, value.replace(/^\S+ /, '')])
      const status = await forward(response, provider.baseURL.replace(/\/$/, '') + INFERENCE_PATHS[provider.profile.api] + search,
        { headers: { ...headers, ...provider.headers }, body: inference.body }, secrets)
      if (status === 401 || status === 403) log(`provider ${route} refused the configured credential (${String(status)})`)
    } finally { used.running -= 1 }
  }

  return (request, response) => {
    // A request sent before the previous answer has no socket yet, and its response would never report a lost connection.
    // HTTP clients do not send one unless they are told to.
    if (response.socket === null) { request.socket.destroy(); return }
    // The Anthropic SDK adds this query. Any other one could override what the relay checked, and matches no path.
    const [path, search] = /^(.*?)((?:\?beta=true)?)$/.exec(request.url as string)?.slice(1) as [string, string]
    const task = request.method !== 'POST' ? undefined
      : path === WORKER_BROKER_PATH ? history(request, response)
        : path.startsWith(MODEL_RELAY_PATH) ? model(request, response, path, search) : undefined
    if (task === undefined) { response.writeHead(404).end(); return }
    task.catch((error: unknown) => {
      // The worker left, or `pipeline` ended an answer that had already begun.
      if (response.destroyed) return
      log(`relay request failed: ${(error as Error).name}`)
      response.writeHead(502).end()
    })
  }
}
