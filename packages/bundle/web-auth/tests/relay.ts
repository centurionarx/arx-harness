/** Fake supervisor relay shared by the in-process and the built-process worker tests. */
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { SESSION_FORMAT_VERSION } from '@arx-ai/arx-session'
import type { WorkerAssignment } from '../src/index.ts'

interface ModelBody { tools?: unknown[]; messages: { role: string; content: unknown }[] }
interface ModelRequest { url: string; authorization: string | undefined; body: ModelBody }
interface BrokerRequest { operation: string; workerId: string; workspaceId: string; events?: { type: string }[] }

/**
 * Serve the history broker and an OpenAI-compatible model on one Unix socket. The model answers every request with
 * one short text.
 * @param root - Directory that receives the socket and contains the `volume` directory.
 * @returns The listening relay with everything it received; `faults.append` makes it refuse every later
 * history write, and the model answers only after `faults.model`.
 */
export async function relay(root: string) {
  const faults = { append: false, model: Promise.resolve(undefined) }
  const capability = randomBytes(32).toString('base64url')
  const sessionId = randomUUID()
  const header = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: join(root, 'volume') }
  const events: { type: string }[] = []
  const broker: BrokerRequest[] = []
  const models: ModelRequest[] = []
  const answer = (request: BrokerRequest): unknown => {
    switch (request.operation) {
      case 'creation-header': return header
      case 'append': events.push(...request.events!); return String(events.length)
      case 'snapshot': return events.length === 0 ? null : { meta: header, events, revision: String(events.length) }
      case 'revision': return events.length === 0 ? null : String(events.length)
      default: return []
    }
  }
  const server = createServer((request, response) => {
    void (async () => {
      const body = JSON.parse(await text(request)) as unknown
      if (request.url === '/_arx/worker-history') {
        if (request.headers['x-arx-worker-capability'] !== capability) { response.writeHead(403).end('{"error":"refused"}'); return }
        broker.push(body as BrokerRequest)
        if (faults.append && (body as BrokerRequest).operation === 'append') { response.writeHead(500).end('{"error":"private cause"}'); return }
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value: answer(body as BrokerRequest) }))
        return
      }
      await faults.model
      models.push({ url: request.url!, authorization: request.headers.authorization, body: body as ModelBody })
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk',
        created: 1, model: 'small', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(chunk({ role: 'assistant', content: 'done' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n')
    })()
  })
  const socket = join(root, 'relay.sock')
  server.listen(socket); await once(server, 'listening')
  return { server, socket, capability, sessionId, broker, models, events, faults }
}

/**
 * Valid assignment for a worker of `peer`.
 * @param peer - Running relay.
 * @param changes - Fields that replace the valid ones.
 * @returns The assignment.
 */
export function assignment(peer: Awaited<ReturnType<typeof relay>>, changes: Partial<WorkerAssignment> = {}): WorkerAssignment {
  return { workerId: randomUUID(), userId: 'user-1', projectId: 'project-1', workspaceId: 'workspace-1',
    capability: peer.capability, relaySocket: peer.socket, relayToken: 'relay-token',
    providers: { 'company/model': { api: 'openai-completions', apiKeyEnv: 'IGNORED', baseURL: 'https://ignored.invalid',
      models: [{ id: 'small', contextWindow: 65536, maxTokens: 1024 }] } },
    defaultModel: { provider: 'company/model', model: 'small' },
    history: { requestTimeoutMs: 10_000, maxResponseBytes: 1024 * 1024, rawPageBytes: 64 * 1024 }, ...changes }
}
