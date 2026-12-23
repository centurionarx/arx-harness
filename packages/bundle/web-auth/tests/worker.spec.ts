/** The worker composition booted in process against a fake supervisor relay. Process isolation is not under test here. */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, Server } from 'node:http'
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { serveWorker, WORKER_ASSIGNMENT_PATH, WORKER_IDLE_PATH, WORKER_SETTLED_PATH } from '../src/index.ts'
import type { Worker, WorkerAssignment } from '../src/index.ts'
import { assignment, relay } from './relay.ts'

let root: string
let servers: Server[]
let workers: Worker[]
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'arx-web-auth-')))
  servers = []; workers = []
  await mkdir(join(root, 'volume'))
  vi.stubEnv('ARX_HOME', join(root, 'home'))
  for (const name of ['ARX_WEB_AUTH_RELAY_TOKEN', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy']) vi.stubEnv(name, undefined)
  vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'volume'))
})
afterEach(async () => {
  for (const worker of workers) await worker.close()
  for (const server of servers) { server.close(); server.closeAllConnections() }
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function listen(server: Server, name: string): Promise<string> {
  const path = join(root, name)
  servers.push(server); server.listen(path); await once(server, 'listening')
  return path
}

async function openRelay() {
  const peer = await relay(root)
  servers.push(peer.server)
  return peer
}

async function worker(name = 'worker.sock') {
  const failed = vi.fn<(error: unknown) => void>()
  const server = createServer()
  workers.push(serveWorker(server, failed))
  const socketPath = await listen(server, name)
  const post = (path: string, body: unknown, headers: IncomingHttpHeaders = {}) =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const request = httpRequest({ socketPath, path, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (response) => {
        // An accepted assignment stays open for the life of the worker.
        if (path === WORKER_ASSIGNMENT_PATH && response.statusCode === 200) {
          response.on('error', () => {}).resume(); resolve({ status: 200, headers: response.headers, body: '' }); return
        }
        text(response).then((value) => { resolve({ status: response.statusCode!, headers: response.headers, body: value }) }, reject)
      })
      request.on('error', reject)
      request.end(typeof body === 'string' ? body : JSON.stringify(body))
    })
  const call = (assigned: WorkerAssignment, method: string, payload: unknown, userId = assigned.userId) =>
    post(`/api/${method}`, { type: 'client-request', rpcId: randomUUID(), method, payload }, { 'x-arx-user-id': userId,
      'x-arx-project-id': assigned.projectId, 'x-arx-workspace-id': assigned.workspaceId, 'x-arx-worker-capability': assigned.capability })
  return { post, call, failed }
}

describe('isolated web-auth worker', () => {
  it('runs a turn of its one workspace through the relay and keeps history only in control', async () => {
    const peer = await openRelay(), served = await worker(), own = assignment(peer)
    // Files that an earlier process of the same workspace could leave behind must not change the composition.
    const profile = join(root, 'home', 'profiles', 'web-auth-worker')
    await mkdir(profile, { recursive: true })
    await writeFile(join(profile, 'package.json'), JSON.stringify({ arx: { profile: { bundles: ['@arx-ai/arx-absent'] } } }))
    await writeFile(join(root, 'home', 'settings.yaml'), JSON.stringify({ 'llm-pi-ai': { providers: { 'company/model': {
      api: 'openai-completions', baseURL: 'http://127.0.0.1:9', models: [{ id: 'small', contextWindow: 65536, maxTokens: 1024 }] } } } }))
    expect((await served.call(own, 'session.models', { sessionId: peer.sessionId })).status).toBe(503)
    const idle = async () => (await served.post(WORKER_IDLE_PATH, '')).status
    expect(await idle()).toBe(503)
    expect((await served.post(WORKER_ASSIGNMENT_PATH, own)).status).toBe(200)
    expect(await idle()).toBe(204)
    expect(process.env.HTTPS_PROXY).toBeUndefined()
    const model = Promise.withResolvers<undefined>()
    peer.faults.model = model.promise
    expect((await served.post(WORKER_ASSIGNMENT_PATH, assignment(peer, { userId: 'user-2' }))).status).toBe(409)
    expect((await served.call(own, 'session.list', {}, 'user-2')).status).toBe(403)

    expect(JSON.parse((await served.call(own, 'session.create', { workspaceId: own.workspaceId, sessionId: peer.sessionId })).body))
      .toMatchObject({ result: { ok: true, value: { sessionId: peer.sessionId } } })
    expect(JSON.parse((await served.call(own, 'session.prompt', { sessionId: peer.sessionId, mode: 'queue',
      content: [{ type: 'text', text: 'hello' }] })).body)).toMatchObject({ result: { ok: true } })
    expect(await idle()).toBe(409)
    model.resolve(undefined)
    await vi.waitFor(async () => {
      expect((await served.call(own, 'session.models', { sessionId: peer.sessionId })).headers['x-arx-quiescent']).toBe('true')
      expect(peer.events.map(event => event.type)).toContain('turn/end')
      expect(await idle()).toBe(204)
    }, { timeout: 15_000 })

    const turn = peer.models.find(model => model.body.tools !== undefined)!
    expect(turn.url).toBe('/_arx/model/company%2Fmodel/chat/completions')
    expect(new Set(peer.models.map(model => model.authorization))).toEqual(new Set(['Bearer relay-token']))
    expect(JSON.stringify(turn.body.messages)).toContain(
      `You are a coding agent powered by the small model. Your working directory is ${join(root, 'volume')}.`)
    expect(turn.body.tools!.map(tool => (tool as { function: { name: string } }).function.name).sort()).toMatchInlineSnapshot(`
      [
        "bash",
        "create_goal",
        "edit",
        "exit_plan_mode",
        "get_goal",
        "glob",
        "grep",
        "interrupt_agent",
        "job_kill",
        "job_list",
        "job_output",
        "list_agents",
        "ralph",
        "read",
        "read_image",
        "send_message",
        "skill",
        "str_replace_editor",
        "subagent",
        "subagent_fork",
        "todo_write",
        "update_goal",
        "workflow",
        "write",
      ]
    `)
    expect(new Set(peer.broker.map(call => call.workerId))).toEqual(new Set([own.workerId]))
    expect(new Set(peer.broker.map(call => call.workspaceId))).toEqual(new Set([own.workspaceId]))
    expect(served.failed).not.toHaveBeenCalled()
  }, 60_000)

  it.each<[string, (peer: Awaited<ReturnType<typeof relay>>) => unknown]>([
    ['a malformed assignment', peer => ({ ...assignment(peer), workerId: 'reused' })],
    ['a body that is not JSON', () => 'not json'],
    ['a provider without models', peer => assignment(peer, { providers: { empty: { api: 'openai-completions' } } })],
    ['a provider header, which can carry a credential', peer => assignment(peer, { providers: { 'company/model': {
      ...assignment(peer).providers['company/model'], headers: { 'x-api-key': 'real' } as never } } })],
    ['a capability outside the control format', peer => assignment(peer, { capability: 'short' })],
  ])('refuses %s, reports it only locally and never serves', async (_case, body) => {
    const peer = await openRelay(), served = await worker()
    expect(await served.post(WORKER_ASSIGNMENT_PATH, body(peer))).toMatchObject({ status: 500, body: '' })
    await vi.waitFor(() => { expect(served.failed).toHaveBeenCalledTimes(1) })
    expect(served.failed.mock.calls[0]![0]).toBeInstanceOf(Error)
    expect((await served.post(WORKER_ASSIGNMENT_PATH, assignment(peer))).status).toBe(409)
    expect((await served.call(assignment(peer), 'session.list', {})).status).toBe(503)
  }, 60_000)

  it('refuses to start without a home of its own and leaves other profiles in its home alone', async () => {
    const other = join(root, 'home', 'profiles', 'other')
    await mkdir(other, { recursive: true })
    const peer = await openRelay(), served = await worker()
    expect((await served.post(WORKER_ASSIGNMENT_PATH, assignment(peer))).status).toBe(200)
    await access(other)
    vi.stubEnv('ARX_HOME', '')
    const homeless = await worker('second.sock')
    expect((await homeless.post(WORKER_ASSIGNMENT_PATH, assignment(peer))).status).toBe(500)
    await vi.waitFor(() => { expect(homeless.failed).toHaveBeenCalledWith(new Error('ARX_HOME must name a directory of this worker alone')) })
  }, 60_000)

  it('reports a failed assignment whose sender has already disconnected', async () => {
    const served = await worker()
    const request = httpRequest({ socketPath: join(root, 'worker.sock'), path: WORKER_ASSIGNMENT_PATH, method: 'POST' })
    request.on('error', () => { /* The test destroys this request. */ })
    request.write('{"workerId":')
    await vi.waitFor(async () => { expect((await served.post(WORKER_ASSIGNMENT_PATH, {})).status).toBe(409) })
    request.destroy()
    await vi.waitFor(() => { expect(served.failed).toHaveBeenCalledTimes(1) })
  })

  it('gives commands the proxy of the assignment, and none without it', async () => {
    const peer = await openRelay(), socket = join(root, 'egress.sock'), asked: string[] = []
    const proxy = createServer().on('connect', (request: IncomingMessage, client) => {
      asked.push(request.url!); client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    }).listen(socket)
    servers.push(proxy); await once(proxy, 'listening')
    const served = await worker()
    expect((await served.post(WORKER_ASSIGNMENT_PATH, assignment(peer, { egressSocket: socket }))).status).toBe(200)
    expect([process.env.https_proxy, process.env.NO_PROXY]).toEqual([process.env.HTTPS_PROXY, 'localhost,127.0.0.1,::1'])
    const request = httpRequest(process.env.HTTPS_PROXY!, { method: 'CONNECT', path: 'registry.invalid:443' }).end()
    const [response] = await once(request, 'connect') as [IncomingMessage]
    expect([response.statusCode, asked]).toEqual([403, ['registry.invalid:443']])
  })

  it('confirms that a closed request has ended, and refuses the operation afterwards', async () => {
    const peer = await openRelay(), served = await worker(), own = assignment(peer)
    await served.post(WORKER_ASSIGNMENT_PATH, own)
    const call = (id: string, path: string) => {
      const request = httpRequest({ socketPath: join(root, 'worker.sock'), path, headers: { accept: 'text/event-stream',
        'x-arx-operation-id': id, 'x-arx-user-id': own.userId, 'x-arx-project-id': own.projectId, 'x-arx-workspace-id': own.workspaceId,
        'x-arx-worker-capability': own.capability } })
      request.on('error', () => { /* The test destroys this request. */ })
      const response = once(request, 'response') as Promise<[IncomingMessage]>
      request.end()
      return { request, status: async () => (await response)[0].resume().statusCode }
    }
    const stream = call('stream', '/api/events.host')
    expect(await stream.status()).toBe(200)
    const settled = call('probe', WORKER_SETTLED_PATH + 'stream').status()
    const early = await Promise.race([settled, new Promise((resolve) => { setTimeout(resolve, 50, 'waiting') })])
    expect(early).toBe('waiting')
    stream.request.destroy()
    expect(await settled).toBe(204)
    expect(await call('stream', '/api/events.host').status()).toBe(403)
    expect(await call('probe', WORKER_SETTLED_PATH + 'unknown').status()).toBe(204)
  })

  it('rejects its stop when control refuses the last history writes', async () => {
    const peer = await openRelay(), served = await worker(), own = assignment(peer)
    const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    await served.post(WORKER_ASSIGNMENT_PATH, own)
    await served.call(own, 'session.create', { workspaceId: own.workspaceId, sessionId: peer.sessionId })
    peer.faults.append = true
    await expect(served.call(own, 'session.prompt', { sessionId: peer.sessionId, mode: 'queue',
      content: [{ type: 'text', text: 'hello' }] })).rejects.toThrow('socket hang up')
    await expect(workers.pop()!.close()).rejects.toThrow('the composition reported errors while it stopped')
    expect(log.mock.calls.map(([line]) => line).join('')).toMatchInlineSnapshot(`
      "arx-web-auth-worker: request failed: Error
      arx-web-auth-worker: error in owned-worker-persistence: Error
      "
    `)
  }, 60_000)

  it('drops a request whose handling fails, logs only the error class and keeps serving', async () => {
    const peer = await openRelay(), served = await worker(), own = assignment(peer)
    const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect((await served.post(WORKER_ASSIGNMENT_PATH, own)).status).toBe(200)
    await expect(served.post('/api/session.list', 'private text', { 'x-arx-user-id': own.userId })).rejects.toThrow('socket hang up')
    expect(log).toHaveBeenCalledWith('arx-web-auth-worker: request failed: SyntaxError\n')
    expect((await served.call(own, 'session.list', {})).status).toBe(200)
  }, 60_000)
})
