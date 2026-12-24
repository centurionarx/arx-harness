/** Supervisor behavior against scripted worker processes: plain HTTP servers on Unix sockets. */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json, text } from 'node:stream/consumers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createModels, createProvider } from '@earendil-works/pi-ai'
import type { Api, Context, Model } from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { workspaceVolumeName } from '@arx-ai/arx-project-storage'
import { WORKER_ASSIGNMENT_PATH, WORKER_IDLE_PATH, WORKER_SETTLED_PATH } from '../src/index.ts'
import type { WorkerAssignment } from '../src/index.ts'
import { createSupervisor, supervisorConfigSchema } from '../src/supervisor.ts'
import type { Supervisor, WorkerHost } from '../src/supervisor.ts'

const CREDENTIAL = 'fixture-credential-'.padEnd(40, 'x')
const settings = (changes: Record<string, unknown> = {}) => ({ credential: CREDENTIAL, controlOrigin: 'http://127.0.0.1:9',
  relaySocket: '/run/relay.sock', maxWorkers: 2, startTimeoutMs: 2000, probeTimeoutMs: 200, idleWorkerMs: 60_000,
  models: { providers: { main: { profile: { api: 'openai-completions', models: [{ id: 'small' }] },
    baseURL: 'https://model.invalid/v1', headers: { authorization: 'Bearer real' } } },
  requestsPerHour: 5, concurrentRequests: 2, maxRequestBytes: 4096 },
  defaultModel: { provider: 'main', model: 'small' },
  history: { requestTimeoutMs: 1000, maxResponseBytes: 1024, rawPageBytes: 64 }, ...changes })

let root: string
let closers: (() => Promise<void> | void)[]
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'arx-supervisor-'))); closers = [] })
afterEach(async () => {
  for (const close of closers.reverse()) await close()
  await rm(root, { recursive: true, force: true })
})

interface SeenRequest { path: string; headers: IncomingMessage['headers']; body: string }
interface FakeWorker { server: Server; assignment?: WorkerAssignment; idle: boolean | Promise<boolean>; seen: SeenRequest[] }
type AssignmentAnswer = 'accept' | 'refuse' | 'hang' | ((response: ServerResponse) => Promise<void>)
function workerHost() {
  const live = new Map<string, FakeWorker>()
  const log: string[] = []
  const script = { assignment: 'accept' as AssignmentAnswer, stop: undefined as Promise<void> | undefined,
    start: undefined as Promise<void> | undefined, idleAnswer: true, settledAnswer: true as boolean | 'upgrade', failStops: 0 }
  let starts = 0
  const serve = async (worker: FakeWorker, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = request.url!
    if (path === WORKER_IDLE_PATH) { if (script.idleAnswer) response.writeHead(await worker.idle ? 204 : 409).end(); return }
    if (path.startsWith(WORKER_SETTLED_PATH)) {
      if (script.settledAnswer === 'upgrade') response.socket!.write('HTTP/1.1 101 X\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n')
      else if (script.settledAnswer) response.writeHead(204).end()
      return
    }
    if (path === '/api/early') { await once(request, 'data'); response.writeHead(200).end('early'); return }
    const chunks: Buffer[] = []
    for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    if (path === WORKER_ASSIGNMENT_PATH) {
      worker.assignment = JSON.parse(body) as WorkerAssignment
      if (script.assignment === 'hang') return
      if (script.assignment === 'refuse') { response.writeHead(500).end(); return }
      if (typeof script.assignment === 'function') await script.assignment(response)
      if (!response.headersSent) response.writeHead(200).flushHeaders()
      return
    }
    worker.seen.push({ path, headers: request.headers, body })
    if (path.startsWith('/api/events.')) {
      response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: open\n\n'); return
    }
    if (path === '/api/hold' || path === '/api/session.search') return
    response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'worker=1', 'x-arx-not-started': 'true',
      ...(path === '/api/session.prompt' ? {} : { 'x-arx-quiescent': 'true' }) }).end(`{"echo":${JSON.stringify(body)}}`)
  }
  const kill = async (volume: string): Promise<void> => {
    const worker = live.get(volume)
    if (worker === undefined) return
    live.delete(volume)
    worker.server.closeAllConnections()
    worker.server.close(); await once(worker.server, 'close')
  }
  const host: WorkerHost = {
    async start(volume) {
      starts += 1
      log.push('start ' + volume)
      if (live.has(volume)) throw new Error('fixture worker started twice')
      await script.start
      const server = createServer((request, response) => { void serve(worker, request, response) })
      const worker: FakeWorker = { server, idle: true, seen: [] }
      const socket = join(root, `${String(starts)}.sock`)
      worker.server.listen(socket); await once(worker.server, 'listening')
      live.set(volume, worker)
      return socket
    },
    async stop(volume) {
      log.push('stop ' + volume)
      await script.stop
      if (script.failStops > 0) { script.failStops -= 1; throw new Error('fixture process survived') }
      await kill(volume)
    },
    async stopAll() { log.push('stop all'); for (const volume of [...live.keys()]) await kill(volume) },
  }
  return { host, live, log, script, kill, starts: () => starts }
}

interface SendOptions {
  user?: string
  workspace?: string
  id?: string
  body?: string
  signal?: AbortSignal
  headers?: Record<string, string>
}
async function setup(changes: Record<string, unknown> = {}) {
  const fake = workerHost(), lines: string[] = []
  const supervisor: Supervisor = await createSupervisor(supervisorConfigSchema.parse(settings(changes)), fake.host,
    (line) => { lines.push(line) })
  const server = createServer(supervisor.control).listen(0, '127.0.0.1')
  await once(server, 'listening')
  closers.push(async () => { fake.script.stop = undefined; server.closeAllConnections(); server.close(); await supervisor.close() })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const volume = (workspace: string, user = 'u') =>
    workspaceVolumeName({ userId: user, projectId: 'p', workspaceId: workspace } as Parameters<typeof workspaceVolumeName>[0])
  const send = (path: string, options: SendOptions = {}) => {
    const id = options.id ?? randomUUID(), user = options.user ?? 'u'
    const response = fetch(origin + path, { method: path.startsWith('/api/events.') ? 'GET' : 'POST',
      ...(path.startsWith('/api/events.') ? {} : { body: options.body ?? '{}' }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      headers: { authorization: `Bearer ${CREDENTIAL}`, 'content-type': 'application/json', 'x-arx-operation-id': id, 'x-arx-user-id': user,
        'x-arx-worker-capability': 'capability-' + id,
        ...(options.workspace === undefined ? {} : { 'x-arx-project-id': 'p', 'x-arx-workspace-id': options.workspace }),
        ...options.headers } })
    return { id, response }
  }
  const cancel = async (id: string, user = 'u'): Promise<unknown[]> => {
    const response = await send(`/_arx/operations/${id}/cancel`, { user }).response
    return [response.status, response.ok ? await response.json() as unknown : undefined]
  }
  const worker = (workspace: string, user = 'u') => fake.live.get(volume(workspace, user))
  return { ...fake, supervisor, lines, send, cancel, worker, origin, volume }
}
const receipt = (id: string) => [200, { operationId: id, quiescent: true }]

describe('supervisor configuration', () => {
  it('refuses a default model that no provider offers, an unencrypted remote provider and an unsupported protocol', () => {
    const provider = settings().models.providers.main
    const withProvider = (change: object) => settings({ models: { ...settings().models, providers: { main: { ...provider, ...change } } } })
    for (const value of [settings({ defaultModel: { provider: 'main', model: 'other' } }),
      settings({ defaultModel: { provider: 'toString', model: 'x' } }),
      withProvider({ baseURL: 'http://model.invalid' }), withProvider({ baseURL: 'https://model.invalid/v1?key=x' }),
      withProvider({ baseURL: 'https://name:secret@model.invalid' }), withProvider({ profile: { ...provider.profile, api: 'bedrock-converse-stream' } }),
      withProvider({ profile: { ...provider.profile, headers: { authorization: 'leak' } } })]) {
      expect(supervisorConfigSchema.safeParse(value).success).toBe(false)
    }
    expect(supervisorConfigSchema.safeParse(withProvider({ baseURL: 'http://127.0.0.1:8000/v1' })).success).toBe(true)
    expect(() => supervisorConfigSchema.parse(withProvider({ baseURL: 'model.invalid/v1' }))).toThrow(/"baseURL"/)
  })
})

describe('request routing', () => {
  it('stops leftovers first, starts one worker for concurrent requests and never shows it the control credential', async () => {
    const f = await setup({ egressSocket: '/run/egress.sock' })
    expect(f.log).toEqual(['stop all'])
    const first = f.send('/api/session.history', { workspace: 'a', body: 'one' })
    const second = f.send('/api/session.history', { workspace: 'a', body: 'two' })
    const answer = await first.response
    expect([answer.status, await answer.json(), answer.headers.get('x-arx-operation-id'), answer.headers.get('x-arx-quiescent'),
      answer.headers.get('set-cookie'), answer.headers.get('x-arx-not-started')]).toEqual([200, { echo: 'one' }, first.id, 'true', null, null])
    expect((await second.response).status).toBe(200)
    expect(f.log).toEqual(['stop all', 'start ' + f.volume('a')])
    const { assignment, seen } = f.worker('a')!
    expect(assignment).toMatchObject({ userId: 'u', projectId: 'p', workspaceId: 'a', relaySocket: '/run/relay.sock', egressSocket: '/run/egress.sock',
      providers: { main: { api: 'openai-completions', models: [{ id: 'small' }] } } })
    expect(['capability-' + first.id, 'capability-' + second.id]).toContain(assignment!.capability)
    expect(JSON.stringify([assignment, seen])).not.toMatch(/fixture-credential|Bearer real|model\.invalid/)
    expect(seen.map(request => request.headers['x-arx-workspace-id'])).toEqual(['a', 'a'])
  })

  it('refuses a wrong credential, missing metadata, foreign paths and reused operation ids', async () => {
    const f = await setup()
    const status = async (...args: Parameters<typeof f.send>) => (await f.send(...args).response).status
    expect(await status('/api/x', { workspace: 'a', headers: { authorization: 'Bearer wrong' } })).toBe(401)
    expect((await fetch(f.origin + '/api/x')).status).toBe(401)
    expect(await status('/api/x', { workspace: 'a', user: '' })).toBe(400)
    expect(await status('/api/x', { workspace: 'a', headers: { 'x-arx-worker-capability': '' } })).toBe(400)
    expect(await status(WORKER_ASSIGNMENT_PATH, { workspace: 'a' })).toBe(404)
    expect(f.live.size).toBe(0)
    const id = randomUUID()
    expect(await status('/api/session.prompt', { workspace: 'a', id })).toBe(200)
    expect(await status('/api/session.prompt', { workspace: 'a', id })).toBe(403)
    expect(await status('/api/session.prompt', { workspace: 'a', user: 'other', id })).toBe(403)
    expect(f.worker('a')!.seen).toHaveLength(1)
  })

  it('passes on an answer that the worker sends before it has received the end of the request', async () => {
    const f = await setup()
    await (await f.send('/api/session.history', { workspace: 'a' }).response).text()
    const request = httpRequest(f.origin + '/api/early', { method: 'POST', headers: { authorization: `Bearer ${CREDENTIAL}`,
      'x-arx-operation-id': randomUUID(), 'x-arx-user-id': 'u', 'x-arx-worker-capability': 'c', 'x-arx-project-id': 'p', 'x-arx-workspace-id': 'a' } })
    request.write('{}')
    // The worker has answered by the time that the last bytes are sent.
    setTimeout(() => { request.end() }, 50)
    const [response] = await once(request, 'response') as [IncomingMessage]
    expect([response.statusCode, await text(response), f.lines]).toEqual([200, 'early', []])
    // Only the connection of the assignment stays open.
    await vi.waitFor(async () => {
      expect(await new Promise((resolve) => { f.worker('a')!.server.getConnections((_error, count) => { resolve(count) }) })).toBe(1)
    })
  })

  it('answers an unscoped request from a running worker of the same user only, and skills only when one workspace runs', async () => {
    const f = await setup()
    expect((await f.send('/api/llm.models').response).status).toBe(503)
    await f.send('/api/session.history', { workspace: 'a' }).response
    expect((await f.send('/api/llm.models').response).status).toBe(200)
    expect((await f.send('/api/skill.list').response).status).toBe(200)
    expect((await f.send('/api/llm.models', { user: 'other' }).response).status).toBe(503)
    await f.send('/api/session.history', { workspace: 'b' }).response
    expect((await f.send('/api/llm.models').response).status).toBe(200)
    expect((await f.send('/api/skill.list').response).status).toBe(503)
  })
})

describe('cancellation receipts', () => {
  it('stops the worker of a request that may have started a turn, and closes the id', async () => {
    const f = await setup(), gate = Promise.withResolvers<undefined>()
    const prompt = f.send('/api/session.prompt', { workspace: 'a' })
    expect((await prompt.response).headers.get('x-arx-quiescent')).toBeNull()
    const other = f.send('/api/hold', { workspace: 'a' })
    await vi.waitFor(() => { expect(f.worker('a')!.seen).toHaveLength(2) })
    f.script.stop = gate.promise
    let confirmed = false
    const cancelled = f.cancel(prompt.id).then((value) => { confirmed = true; return value })
    await vi.waitFor(() => { expect(f.log.at(-1)).toBe('stop ' + f.volume('a')) })
    const otherCancelled = f.cancel(other.id)
    const next = f.send('/api/session.history', { workspace: 'a' })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect([confirmed, f.starts()]).toEqual([false, 1])
    gate.resolve(undefined)
    expect(await cancelled).toEqual(receipt(prompt.id))
    expect(await otherCancelled).toEqual(receipt(other.id))
    await expect(other.response.then(response => response.status)).resolves.toBe(503)
    expect((await next.response).status).toBe(200)
    expect(f.starts()).toBe(2)
    expect(await f.cancel(prompt.id)).toEqual(receipt(prompt.id))
    expect(f.live.size).toBe(1)
    expect((await f.send('/api/x', { workspace: 'a', id: prompt.id }).response).status).toBe(403)
  })

  it('ends only the stream while the worker has other operations, and the worker with the last one', async () => {
    const f = await setup()
    const first = f.send('/api/events.host', { workspace: 'a' }), second = f.send('/api/events.mux', { workspace: 'a' })
    await first.response; await second.response
    expect(await f.cancel(first.id)).toEqual(receipt(first.id))
    expect(f.live.size).toBe(1)
    expect(await f.cancel(second.id)).toEqual(receipt(second.id))
    expect(f.live.size).toBe(0)
  })

  it.each([false, 'upgrade'] as const)('ends an abandoned read without the worker that runs a turn, unless the worker does not confirm its end (%s)', async (answer) => {
    const f = await setup()
    await (await f.send('/api/session.prompt', { workspace: 'a' }).response).text()
    const read = async () => {
      const search = f.send('/api/session.search', { workspace: 'a' }), before = f.worker('a')!.seen.length
      await vi.waitFor(() => { expect(f.worker('a')!.seen).toHaveLength(before + 1) })
      return search
    }
    const first = await read()
    expect(await f.cancel(first.id)).toEqual(receipt(first.id))
    const ended = await first.response
    expect([ended.status, ended.headers.get('x-arx-not-started')]).toEqual([503, null])
    expect(f.log).toEqual(['stop all', 'start ' + f.volume('a')])
    f.script.settledAnswer = answer
    const second = await read()
    expect(await f.cancel(second.id)).toEqual(receipt(second.id))
    expect(f.live.size).toBe(0)
  })

  it('stops a worker whose remaining operations gave it no capability to save history', async () => {
    const f = await setup()
    const search = f.send('/api/session.search', { workspace: 'a' })
    await vi.waitFor(() => { expect(f.worker('a')?.seen).toHaveLength(1) })
    const unscoped = f.send('/api/hold')
    await vi.waitFor(() => { expect(f.worker('a')!.seen).toHaveLength(2) })
    expect(await f.cancel(search.id)).toEqual(receipt(search.id))
    expect([(await search.response).status, (await unscoped.response).status, f.live.size]).toEqual([503, 503, 0])
  })

  it('keeps the next worker when a cancellation still waits for the stopped one', async () => {
    const f = await setup({ probeTimeoutMs: 2000 })
    const prompt = f.send('/api/session.prompt', { workspace: 'a' })
    await (await prompt.response).text()
    const search = f.send('/api/session.search', { workspace: 'a' })
    await vi.waitFor(() => { expect(f.worker('a')!.seen).toHaveLength(2) })
    f.script.settledAnswer = false
    const waiting = f.cancel(search.id)
    expect((await search.response).status).toBe(503)
    const stopped = f.cancel(prompt.id), next = f.send('/api/session.prompt', { workspace: 'a' }).response
    expect(await stopped).toEqual(receipt(prompt.id))
    expect((await next).status).toBe(200)
    expect(await waiting).toEqual(receipt(search.id))
    expect(f.log.filter(line => line.startsWith('stop '))).toEqual(['stop all', 'stop ' + f.volume('a')])
    expect(f.live.size).toBe(1)
  })

  it('confirms a cancellation only after the pending start of the process has settled and its stop has finished', async () => {
    const f = await setup(), gate = Promise.withResolvers<undefined>()
    f.script.start = gate.promise
    const prompt = f.send('/api/session.prompt', { workspace: 'a' })
    await vi.waitFor(() => { expect(f.starts()).toBe(1) })
    let confirmed = false
    const cancelled = f.cancel(prompt.id).then((value) => { confirmed = true; return value })
    expect((await prompt.response).status).toBe(503)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect([confirmed, f.log.at(-1)]).toEqual([false, 'start ' + f.volume('a')])
    gate.resolve(undefined)
    expect(await cancelled).toEqual(receipt(prompt.id))
    expect([f.live.size, f.log.at(-1)]).toEqual([0, 'stop ' + f.volume('a')])
  })

  it('remembers a cancelled id for an hour from its cancellation', async () => {
    const f = await setup()
    const now = vi.spyOn(Date, 'now'), start = Date.now()
    try {
      const prompt = f.send('/api/session.prompt', { workspace: 'a' })
      await (await prompt.response).text()
      now.mockReturnValue(start + 3_700_000)
      expect(await f.cancel(prompt.id)).toEqual(receipt(prompt.id))
      await (await f.send('/api/session.history', { workspace: 'a' }).response).text()
      expect((await f.send('/api/session.prompt', { workspace: 'a', id: prompt.id }).response).status).toBe(403)
    } finally { now.mockRestore() }
  })

  it('confirms unknown and finished ids without a stop, and refuses the id of another user', async () => {
    const f = await setup()
    const done = f.send('/api/session.history', { workspace: 'a' })
    await (await done.response).text()
    expect(await f.cancel(done.id, 'other')).toEqual([403, undefined])
    expect(await f.cancel(done.id)).toEqual(receipt(done.id))
    const unknown = randomUUID()
    expect(await f.cancel(unknown)).toEqual(receipt(unknown))
    expect((await f.send('/api/x', { workspace: 'a', id: unknown }).response).status).toBe(403)
    expect(f.log).toEqual(['stop all', 'start ' + f.volume('a')])
  })

  it('gives no receipt while a process may survive, keeps the worker unusable and tries the stop again', async () => {
    const f = await setup()
    const prompt = f.send('/api/session.prompt', { workspace: 'a' })
    await prompt.response
    f.script.failStops = 2
    expect(await f.cancel(prompt.id)).toEqual([503, undefined])
    expect((await f.send('/api/session.history', { workspace: 'a' }).response).status).toBe(503)
    expect(await f.cancel(prompt.id)).toEqual(receipt(prompt.id))
    expect(f.lines).toContain('request failed: Error')
    expect((await f.send('/api/session.history', { workspace: 'a' }).response).status).toBe(200)
  })

  it('confirms a request that was cancelled before its worker was ready, and serves the next one', async () => {
    const f = await setup(), boot = Promise.withResolvers<undefined>()
    f.script.assignment = async (response) => { await boot.promise; response.writeHead(500).end() }
    const controller = new AbortController()
    const first = f.send('/api/session.history', { workspace: 'a', signal: controller.signal })
    await vi.waitFor(() => { expect(f.worker('a')?.assignment).toBeDefined() })
    const second = f.send('/api/session.history', { workspace: 'a' })
    await new Promise(resolve => setTimeout(resolve, 30))
    controller.abort(); await expect(first.response).rejects.toThrow()
    f.script.assignment = 'accept'
    boot.resolve(undefined)
    expect((await second.response).status).toBe(200)
    expect(await f.cancel(first.id)).toEqual(receipt(first.id))
    expect(f.worker('a')!.seen).toHaveLength(1)
  })
})

describe('requests that wait for a worker', () => {
  async function waiting() {
    const f = await setup(), boot = Promise.withResolvers<undefined>(), stop = Promise.withResolvers<undefined>()
    f.script.assignment = async () => { await boot.promise }
    const starter = f.send('/api/session.history', { workspace: 'a' })
    await vi.waitFor(() => { expect(f.worker('a')?.assignment).toBeDefined() })
    const waiter = f.send('/api/session.history', { workspace: 'a' })
    await new Promise(resolve => setTimeout(resolve, 30))
    return { ...f, boot, stop, starter, waiter }
  }

  it('confirms the cancellation of a waiting request without touching the worker that another request started', async () => {
    const f = await waiting()
    expect(await f.cancel(f.waiter.id)).toEqual(receipt(f.waiter.id))
    f.boot.resolve(undefined)
    expect([(await f.starter.response).status, (await f.waiter.response).status]).toEqual([200, 503])
    expect([f.log, f.worker('a')!.seen.length]).toEqual([['stop all', 'start ' + f.volume('a')], 1])
  })

  it('stops a worker whose assignment is still pending when its only request is cancelled', async () => {
    const f = await setup()
    f.script.assignment = 'hang'
    const only = f.send('/api/session.history', { workspace: 'a' })
    await vi.waitFor(() => { expect(f.worker('a')?.assignment).toBeDefined() })
    expect(await f.cancel(only.id)).toEqual(receipt(only.id))
    expect((await only.response).status).toBe(503)
    expect([f.live.size, f.log.at(-1), f.lines]).toEqual([0, 'stop ' + f.volume('a'), []])
  })

  it('never sends a waiting request to a worker that became ready while it was being stopped', async () => {
    const f = await waiting()
    f.script.stop = f.stop.promise
    const cancelled = f.cancel(f.starter.id), first = f.worker('a')!
    await vi.waitFor(() => { expect(f.log.at(-1)).toBe('stop ' + f.volume('a')) })
    f.boot.resolve(undefined)
    await new Promise(resolve => setTimeout(resolve, 30))
    f.stop.resolve(undefined)
    expect(await cancelled).toEqual(receipt(f.starter.id))
    expect((await f.waiter.response).status).toBe(200)
    expect([first.seen.length, f.worker('a')!.seen.length, f.starts()]).toEqual([0, 1, 2])
  })
})

describe('worker life', () => {
  it.each(['refuse', 'hang'] as const)('answers 503 and kills the process when the assignment is not accepted (%s)', async (assignment) => {
    const f = await setup({ startTimeoutMs: 100 })
    f.script.assignment = assignment
    expect((await f.send('/api/session.history', { workspace: 'a' }).response).status).toBe(503)
    await vi.waitFor(() => { expect(f.live.size).toBe(0) })
    f.script.assignment = 'accept'
    expect((await f.send('/api/session.history', { workspace: 'a' }).response).status).toBe(200)
  })

  it('answers 503 at the deadline of a process start that hangs, and stops the process once it settles', async () => {
    const f = await setup({ startTimeoutMs: 100 }), gate = Promise.withResolvers<undefined>()
    f.script.start = gate.promise
    expect((await f.send('/api/session.history', { workspace: 'a' }).response).status).toBe(503)
    gate.resolve(undefined)
    await vi.waitFor(() => { expect(f.log.at(-1)).toBe('stop ' + f.volume('a')) })
    await vi.waitFor(() => { expect(f.live.size).toBe(0) })
  })

  it('answers 503 when the process cannot start, removes its remainder and starts again for the next request', async () => {
    const f = await setup(), gate = Promise.withResolvers<undefined>()
    f.script.start = gate.promise
    const first = f.send('/api/session.history', { workspace: 'a' })
    await vi.waitFor(() => { expect(f.starts()).toBe(1) })
    gate.reject(new Error('fixture start failed'))
    expect((await first.response).status).toBe(503)
    await vi.waitFor(() => { expect(f.log.at(-1)).toBe('stop ' + f.volume('a')) })
    f.script.start = undefined
    expect((await f.send('/api/session.history', { workspace: 'a' }).response).status).toBe(200)
  })

  it('stops a process whose start is pending when the supervisor closes', async () => {
    const f = await setup(), gate = Promise.withResolvers<undefined>()
    f.script.start = gate.promise
    const pending = f.send('/api/session.history', { workspace: 'a' })
    await vi.waitFor(() => { expect(f.starts()).toBe(1) })
    const closed = f.supervisor.close()
    expect((await pending.response).status).toBe(503)
    gate.resolve(undefined)
    await closed
    expect([f.live.size, f.log.at(-1)]).toEqual([0, 'stop all'])
  })

  it('gives the place of a worker whose stop failed or is under way to the next workspace', async () => {
    const f = await setup({ maxWorkers: 1 }), gate = Promise.withResolvers<undefined>()
    const prompt = f.send('/api/session.prompt', { workspace: 'a' })
    await (await prompt.response).text()
    f.script.failStops = 1
    expect(await f.cancel(prompt.id)).toEqual([503, undefined])
    const next = f.send('/api/session.prompt', { workspace: 'b' })
    expect((await next.response).status).toBe(200)
    f.script.stop = gate.promise
    const cancelled = f.cancel(next.id)
    await vi.waitFor(() => { expect(f.log.at(-1)).toBe('stop ' + f.volume('b')) })
    const last = f.send('/api/session.history', { workspace: 'c' })
    gate.resolve(undefined)
    expect((await last.response).status).toBe(200)
    expect(await cancelled).toEqual(receipt(next.id))
  })

  it('cleans up after a worker that died and gives its successor a new id', async () => {
    const f = await setup()
    const stream = await f.send('/api/events.host', { workspace: 'a' }).response
    const { workerId } = f.worker('a')!.assignment!
    f.script.failStops = 1
    await f.kill(f.volume('a'))
    await expect(stream.text()).rejects.toThrow()
    await vi.waitFor(() => { expect(f.lines).toContain(`worker ${f.volume('a')} stop was not confirmed: Error`) })
    expect(f.lines).toContain(`worker ${f.volume('a')} ended by itself`)
    expect((await f.send('/api/session.history', { workspace: 'a' }).response).status).toBe(200)
    expect(f.worker('a')!.assignment!.workerId).not.toBe(workerId)
  })

  it('gives a place to a new workspace by stopping the longest unused idle worker, and refuses when none is idle', async () => {
    const f = await setup()
    await (await f.send('/api/session.prompt', { workspace: 'a' }).response).text()
    await (await f.send('/api/session.prompt', { workspace: 'b' }).response).text()
    f.worker('a')!.idle = false
    expect((await f.send('/api/session.history', { workspace: 'c' }).response).status).toBe(200)
    expect([f.worker('a'), f.worker('b'), f.worker('c')].map(Boolean)).toEqual([true, false, true])
    await f.send('/api/events.host', { workspace: 'c' }).response
    expect((await f.send('/api/session.history', { workspace: 'b' }).response).status).toBe(503)
    expect(f.lines).toContain('every worker place is in use')
  })

  it('does not take the place of a worker that received a request after it had answered that it is idle', async () => {
    const f = await setup(), other = Promise.withResolvers<boolean>()
    for (const workspace of ['a', 'b']) await (await f.send('/api/session.prompt', { workspace }).response).text()
    f.worker('a')!.idle = other.promise
    const next = f.send('/api/session.history', { workspace: 'c' })
    await new Promise(resolve => setTimeout(resolve, 50))
    await (await f.send('/api/session.prompt', { workspace: 'b' }).response).text()
    other.resolve(false)
    expect((await next.response).status).toBe(503)
    expect(f.log.filter(line => line.startsWith('stop '))).toEqual(['stop all'])
  })

  it('does not take the place of a worker that cannot say whether it is idle', async () => {
    const f = await setup({ maxWorkers: 1, startTimeoutMs: 100 })
    await (await f.send('/api/session.prompt', { workspace: 'a' }).response).text()
    f.script.idleAnswer = false
    const refused = await f.send('/api/session.history', { workspace: 'b' }).response
    // Control needs no confirmation for a request that no worker received.
    expect([refused.status, refused.headers.get('x-arx-not-started')]).toEqual([503, 'true'])
    expect(f.worker('a')).toBeDefined()
  })

  it('stops an unused worker after the idle time, but not while a turn still runs', async () => {
    const f = await setup({ idleWorkerMs: 40 })
    await (await f.send('/api/session.prompt', { workspace: 'a' }).response).text()
    f.worker('a')!.idle = false
    await (await f.send('/api/session.history', { workspace: 'b' }).response).text()
    await vi.waitFor(() => { expect(f.worker('b')).toBeUndefined() })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(f.worker('a')).toBeDefined()
    f.worker('a')!.idle = true
    await vi.waitFor(() => { expect(f.live.size).toBe(0) })
  })

  it('forgets finished operation ids after an hour, but not those of running operations', async () => {
    const f = await setup()
    const now = vi.spyOn(Date, 'now'), start = Date.now()
    try {
      const running = f.send('/api/session.prompt', { workspace: 'a' }), done = f.send('/api/session.history', { workspace: 'a' })
      await (await running.response).text(); await (await done.response).text()
      now.mockReturnValue(start + 3_700_000)
      expect((await f.send('/api/session.history', { workspace: 'a' }).response).status).toBe(200)
      expect(await f.cancel(running.id, 'other')).toEqual([403, undefined])
      expect(await f.cancel(done.id, 'other')).toEqual(receipt(done.id))
    } finally { now.mockRestore() }
  })

  it('lets control repeat a cancellation whose worker stop fails because the supervisor closes', async () => {
    const f = await setup(), gate = Promise.withResolvers<undefined>()
    const prompt = f.send('/api/session.prompt', { workspace: 'a' })
    await (await prompt.response).text()
    f.script.stop = gate.promise
    f.script.failStops = 1
    const cancelled = f.send(`/_arx/operations/${prompt.id}/cancel`)
    await vi.waitFor(() => { expect(f.log.at(-1)).toBe('stop ' + f.volume('a')) })
    const closed = f.supervisor.close()
    gate.resolve(undefined)
    const answer = await cancelled.response
    expect([answer.status, answer.headers.get('x-arx-not-started')]).toEqual([503, 'true'])
    await closed
  })

  it('stops every worker on close and refuses later requests', async () => {
    const f = await setup()
    const held = f.send('/api/hold', { workspace: 'a' })
    await vi.waitFor(() => { expect(f.worker('a')?.seen).toHaveLength(1) })
    const closed = f.supervisor.close()
    // Control can repeat a refused cancellation, but must treat the request that a worker received as uncertain.
    const refused = [f.send('/api/x', { workspace: 'a' }), f.send(`/_arx/operations/${held.id}/cancel`)]
    for (const [request, notStarted] of [[held, null], ...refused.map(sent => [sent, 'true'] as const)] as const) {
      const response = await request.response
      expect([response.status, response.headers.get('x-arx-not-started')]).toEqual([503, notStarted])
    }
    await closed
    expect(f.live.size).toBe(0)
  })
})

describe('worker relay', () => {
  async function relay(changes: Record<string, unknown> = {}, api = 'openai-completions') {
    interface Received { url: string; headers: IncomingMessage['headers']; body: unknown }
    const control: Received[] = [], provider: Received[] = [], raw: string[] = []
    const script = { status: 200, hold: false, waiting: [] as ServerResponse[] }
    const listen = async (handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>) => {
      const server = createServer((request, response) => { void handler(request, response) }).listen(0, '127.0.0.1')
      await once(server, 'listening')
      closers.push(() => { server.closeAllConnections(); server.close() })
      return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    }
    const controlOrigin = await listen(async (request, response) => {
      control.push({ url: request.url!, headers: request.headers, body: await json(request) })
      response.writeHead(control.length === 1 ? 200 : 401, { 'content-type': 'application/json' }).end('{"value":"stored"}')
    })
    const baseURL = await listen(async (request, response) => {
      const body = await text(request)
      raw.push(body)
      provider.push({ url: request.url!, headers: request.headers, body: JSON.parse(body) })
      if (script.hold) { script.waiting.push(response); return }
      if (script.status === 0) { response.writeHead(200).write('data: partial'); setTimeout(() => { response.destroy() }, 20); return }
      if (script.status === 204) { response.writeHead(204).end(); return }
      response.writeHead(script.status, { 'content-type': 'text/event-stream', 'x-provider': 'private' }).end('data: Bearer real\n\n')
    })
    const f = await setup({ controlOrigin, models: { ...settings().models, ...changes, providers: { 'company/main': {
      profile: { api, models: [{ id: 'small' }] }, baseURL: baseURL + '/v1/', headers: { Authorization: 'Bearer real' } } } },
    defaultModel: { provider: 'company/main', model: 'small' } })
    const server = createServer(f.supervisor.relay).listen(0, '127.0.0.1')
    await once(server, 'listening')
    closers.push(() => { server.closeAllConnections(); server.close() })
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    await f.send('/api/events.host', { workspace: 'a' }).response
    const token = f.worker('a')!.assignment!.relayToken
    interface ModelOptions { token?: string; path?: string; headers?: Record<string, string>; signal?: AbortSignal }
    const model = (body: unknown, options: ModelOptions = {}) =>
      fetch(origin + (options.path ?? '/_arx/model/company%2Fmain/chat/completions?beta=true'), { method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { authorization: `Bearer ${options.token ?? token}`, ...options.headers },
        ...(options.signal === undefined ? {} : { signal: options.signal }) })
    return { ...f, origin, token, model, control, provider, raw, script, server }
  }
  const valid = { model: 'small', messages: [], tools: [{ type: 'function', function: { name: 'x' } }] }

  it('exchanges the relay token for the real credential and streams the answer', async () => {
    const f = await relay()
    const answer = await f.model(valid)
    expect([answer.status, await answer.text(), answer.headers.get('content-type'), answer.headers.get('x-provider')])
      .toEqual([200, 'data: Bearer real\n\n', 'text/event-stream', null])
    expect(f.provider).toMatchObject([{ url: '/v1/chat/completions?beta=true', headers: { authorization: 'Bearer real' }, body: valid }])
    expect(JSON.stringify(f.provider)).not.toContain(f.token)
    f.script.status = 204
    expect((await f.model(valid)).status).toBe(204)
  })

  it('accepts the key header of the Anthropic SDK and forwards its protocol headers', async () => {
    const f = await relay({}, 'anthropic-messages')
    const answer = await f.model({ model: 'small', tools: [{ name: 'bash' }] }, { token: 'unused',
      path: '/_arx/model/company%2Fmain/v1/messages', headers: { 'x-api-key': f.token, 'anthropic-version': '2023-06-01' } })
    expect(answer.status).toBe(200)
    expect(f.provider[0]).toMatchObject({ url: '/v1/v1/messages', headers: { 'anthropic-version': '2023-06-01' } })
    expect(f.provider[0]!.headers['x-api-key']).toBeUndefined()
  })

  it('refuses unknown tokens, other provider paths, other models and tools that run at the provider', async () => {
    const f = await relay({ requestsPerHour: 50 })
    const status = async (...args: Parameters<typeof f.model>) => (await f.model(...args)).status
    expect(await status(valid, { token: 'guess' })).toBe(401)
    for (const path of ['/_arx/model/company%2Fmain/files', '/_arx/model/company%2Fmain/chat/completions/../../files',
      '/_arx/model/company%2Fmain/chat/completions?model=expensive', '/_arx/model/company%2Fmain/chat/completions?beta=true&x=1',
      '/_arx/model/other/chat/completions', '/other', '//']) expect(await status(valid, { path })).toBe(404)
    expect((await fetch(f.origin + '/_arx/worker-history')).status).toBe(404)
    for (const body of ['{', '[]', { ...valid, model: 'expensive' }, { ...valid, tools: [{ type: 'web_search_20250305', name: 'web' }] },
      { ...valid, mcp_servers: [] }, { ...valid, web_search_options: {} }, { ...valid, plugins: [] }, { ...valid, Model: 'expensive' },
      { ...valid, models: ['expensive'] }, { ...valid, service_tier: 'priority' }, { ...valid, store: true },
      { ...valid, tools: [{ type: 'function', function: { parameters: { $ref: 'https://leak.invalid' } } }] },
      `{"model":"small","messages":${'['.repeat(2000)}${']'.repeat(2000)}}`.replace('[[', '[{"type":{"toString":1}},[')]) {
      expect(await status(body)).toBe(403)
    }
    expect(await status({ ...valid, tools: [{ type: 'function', function: { parameters: { $ref: '#/$defs/x' } } }] })).toBe(200)
    f.provider.length = 0
    expect(await status({ ...valid, pad: 'x'.repeat(5000) })).toBe(413)
    expect(f.provider).toEqual([])
    await f.send('/api/session.prompt', { workspace: 'a', id: 'last' }).response
    await f.cancel('last')
    expect(await status(valid)).toBe(401)
  })

  it('refuses content that the provider would load from an address or a stored file', async () => {
    const f = await relay({ requestsPerHour: 50 })
    const status = async (content: unknown) => (await f.model({ ...valid, messages: [{ role: 'user', content }] })).status
    for (const content of [[{ type: 'image_url', image_url: { url: 'https://leak.invalid/?secret' } }],
      [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA', URL: 'https://leak.invalid' } }],
      [{ type: 'input_image', image_url: 'https://leak.invalid' }], [{ type: 'input_image', file_id: 'f' }],
      [{ type: 'image', source: { type: 'url', url: 'https://leak.invalid' } }], [{ type: 'input_file', file_url: 'https://leak.invalid' }],
      [{ type: 'image', source: { type: 'base64', Type: 'url' } }], [{ video_url: 'https://leak.invalid' }],
      [{ audio_url: { url: 'https://leak.invalid' } }], [{ image_url: 'https://leak.invalid' }],
      [{ type: 'image_url', image_url: { url: ['https://leak.invalid'] } }], [{ type: ['image_url'] }],
      [{ type: 'image_url', image_url: { url: 'data:,', uri: 'https://leak.invalid' } }],
      [{ type: 'additional_tools', tools: [{ type: 'function', parameters: { $ref: 'https://leak.invalid' } }] }],
      [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'url' } }] }],
      [{ type: 'additional_tools', tools: [{ type: 'web_search' }] }]]) expect(await status(content)).toBe(403)
    expect(f.provider).toEqual([])
    for (const content of ['https://text.invalid', null, [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }],
      [{ type: 'tool_use', input: { type: 'any', url: 'https://argument.invalid' } }]]) expect(await status(content)).toBe(200)
  })

  it('refuses stored items, instructions with content and output schemas of the Responses protocol', async () => {
    const f = await relay({ requestsPerHour: 50 }, 'openai-responses'), path = '/_arx/model/company%2Fmain/responses'
    const status = async (change: object) => (await f.model({ model: 'small', input: 'x', ...change }, { path })).status
    for (const change of [{ input: [{ id: 'msg_other' }] }, { input: [null] }, { input: [{ type: 'message', id: 'msg_other' }] },
      { input: [{ role: 'user', id: 'msg_other' }] }, { store: true }, { input: [{ type: 'item_reference', id: 'msg_other' }] },
      { instructions: [{ type: 'input_image', image_url: 'https://leak.invalid' }] }, { previous_response_id: 'other' },
      { text: { format: { type: 'json_schema', schema: { $ref: 'https://leak.invalid' } } } }]) expect(await status(change)).toBe(403)
    expect(await status({ input: [{ role: 'user', content: 'x' }], text: { verbosity: 'low' } })).toBe(200)
    expect(f.provider[0]!.body).toMatchObject({ store: false })
  })

  it('admits a fallback only to a model of the same profile, and no output schema', async () => {
    const f = await relay({}, 'anthropic-messages'), path = '/_arx/model/company%2Fmain/v1/messages'
    const status = async (model: string) => (await f.model({ model: 'small', fallbacks: [{ model }] }, { path })).status
    expect([await status('small'), await status('expensive')]).toEqual([200, 403])
    const format = { type: 'json_schema', schema: { $ref: 'https://leak.invalid' } }
    expect((await f.model({ model: 'small', output_config: { format } }, { path })).status).toBe(403)
  })

  it.each([['openai-completions', openAICompletionsApi], ['openai-responses', openAIResponsesApi],
    ['anthropic-messages', anthropicMessagesApi]] as const)('admits everything that the %s adapter sends', async (api, streams) => {
    const f = await relay({ maxRequestBytes: 65_536 }, api)
    const model: Model<Api> = { id: 'small', name: 'small', api, provider: 'main', baseUrl: `${f.origin}/_arx/model/company%2Fmain`, reasoning: true,
      input: ['text', 'image'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 32_000 }
    const image = { type: 'image', data: 'AA==', mimeType: 'image/png' } as const, text = { type: 'text', text: 'see' } as const
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } }
    const context: Context = { systemPrompt: 'Be brief.',
      tools: [{ name: 'fetch', description: 'Fetch', parameters: { type: 'object', properties: { url: { type: 'string' } } } }],
      messages: [{ role: 'user', content: [text, image], timestamp: 1 },
        { role: 'assistant', api, provider: 'main', model: 'small', usage, stopReason: 'toolUse', timestamp: 2, content: [
          { type: 'thinking', thinking: 'Use the tool.', thinkingSignature: api === 'openai-responses' ? '{"type":"reasoning","id":"r","summary":[]}' : 'signature' },
          { type: 'toolCall', id: 'call_1', name: 'fetch', arguments: { type: 'page', url: 'https://argument.invalid' } }] },
        { role: 'toolResult', toolCallId: 'call_1', toolName: 'fetch', content: [text, image], isError: false, timestamp: 3 },
        { role: 'system', content: 'Another tool exists.', timestamp: 4,
          toolsAdded: [{ name: 'late', description: 'Late', parameters: { type: 'object', properties: {} } }] },
        { role: 'user', content: 'Continue.', timestamp: 5 }] }
    const models = createModels()
    models.setProvider(createProvider({ id: 'main', models: [model], api: streams(),
      auth: { apiKey: { name: 'main', resolve: () => Promise.resolve({ auth: {}, source: 'fixture' }) } } }))
    for (const reasoning of [undefined, 'high'] as const) {
      const sent = f.provider.length
      await models.streamSimple(model, context, { apiKey: f.token, sessionId: 'session', maxTokens: 1000, maxRetries: 0,
        ...(reasoning === undefined ? { temperature: 0 } : { reasoning }) }).result()
      expect(f.provider).toHaveLength(sent + 1)
      const body = JSON.stringify(f.provider[sent]!.body)
      for (const part of ['Be brief.', 'https://argument.invalid', 'image/png', '"late"', 'Continue.']) expect(body).toContain(part)
    }
  })

  it('sends the request that it checked, not the bytes that it received', async () => {
    const f = await relay()
    expect((await f.model('{"model":"expensive","messages":[],"model":"small"}')).status).toBe(200)
    expect(f.raw).toEqual(['{"model":"small","messages":[]}'])
  })

  it('counts a request whose body has not arrived', async () => {
    const f = await relay({ concurrentRequests: 1 })
    const { port } = f.server.address() as AddressInfo
    const slow = httpRequest({ port, host: '127.0.0.1', method: 'POST', path: '/_arx/model/company%2Fmain/chat/completions',
      headers: { authorization: `Bearer ${f.token}` } })
    slow.on('error', () => {}) // The test ends this request itself.
    slow.write('{')
    await vi.waitFor(async () => { expect((await f.model(valid)).status).toBe(429) })
    slow.destroy()
    await vi.waitFor(async () => { expect((await f.model(valid)).status).toBe(200) })
  })

  it('drops a connection that sends a request before the previous answer', async () => {
    const f = await relay({ concurrentRequests: 1 }), body = JSON.stringify(valid)
    f.script.hold = true
    const client = connect((f.server.address() as AddressInfo).port, '127.0.0.1')
    client.write(`POST /_arx/model/company%2Fmain/chat/completions HTTP/1.1\r\nhost: relay\r\nauthorization: Bearer ${f.token}\r\n`
      .concat(`content-length: ${String(body.length)}\r\n\r\n${body}`).repeat(2))
    client.on('error', () => {}) // The relay can reset the connection.
    await once(client, 'close')
    f.script.hold = false
    await vi.waitFor(async () => { expect((await f.model(valid)).status).toBe(200) })
  })

  it('removes the credential from the error answers of a provider', async () => {
    const f = await relay()
    f.script.status = 400
    const answer = await f.model(valid)
    expect([answer.status, await answer.text()]).toEqual([400, 'data: [redacted]\n\n'])
  })

  it('bounds the requests of one user per hour and at the same time', async () => {
    const f = await relay({ requestsPerHour: 3, concurrentRequests: 1 })
    f.script.hold = true
    const running = f.model(valid)
    await vi.waitFor(() => { expect(f.script.waiting).toHaveLength(1) })
    expect((await f.model(valid)).status).toBe(429)
    f.script.waiting[0]!.end('{}')
    expect((await running).status).toBe(200)
    f.script.hold = false
    await (await f.model(valid)).text(); await (await f.model(valid)).text()
    expect((await f.model(valid)).status).toBe(429)
    const later = Date.now() + 3_600_001
    const now = vi.spyOn(Date, 'now').mockReturnValue(later)
    try { expect((await f.model(valid)).status).toBe(200) } finally { now.mockRestore() }
  })

  it('hides a refused credential and reports provider failures without content', async () => {
    const f = await relay()
    f.script.status = 401
    const refused = await f.model(valid)
    expect([refused.status, await refused.text()]).toEqual([502, ''])
    expect(f.lines).toContain('provider company/main refused the configured credential (401)')
    f.script.status = 302
    expect((await f.model(valid)).status).toBe(502)
    expect(f.lines).toContain('relay request failed: TypeError')
    f.script.status = 0
    await expect(f.model(valid).then(answer => answer.text())).rejects.toThrow()
    f.script.hold = true
    const controller = new AbortController(), count = f.lines.length
    const abandoned = f.model(valid, { signal: controller.signal })
    await vi.waitFor(() => { expect(f.script.waiting).toHaveLength(1) })
    const closed = once(f.script.waiting[0]!, 'close')
    controller.abort(); await expect(abandoned).rejects.toThrow(); await closed
    expect(f.lines).toHaveLength(count)
  })

  it('passes history to control with the capability alone, and its refusals back', async () => {
    const f = await relay()
    const history = (headers: Record<string, string> = {}) => fetch(f.origin + '/_arx/worker-history', {
      method: 'POST', body: '{"operation":"list"}', headers: { 'content-type': 'application/json', authorization: `Bearer ${f.token}`, ...headers } })
    const stored = await history({ 'x-arx-worker-capability': 'own' })
    expect([stored.status, await stored.json()]).toEqual([200, { value: 'stored' }])
    expect(f.control[0]).toMatchObject({ headers: { 'x-arx-worker-capability': 'own' }, body: { operation: 'list' } })
    expect(f.control[0]!.headers.authorization).toBeUndefined()
    expect((await history()).status).toBe(401)
  })
})
