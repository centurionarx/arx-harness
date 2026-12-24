import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdtemp, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RpcId, serverResponseSchema } from '@arx-ai/arx-host-apiproxy/api'
import type { ClientRequest } from '@arx-ai/arx-host-apiproxy/api'
import { SessionId, SESSION_FORMAT_VERSION } from '@arx-ai/arx-session'
import { credentialRef } from '@arx-ai/arx-credentials'
import { HARNESS_SETUP_TIMEOUT_MS, storageHarness, FIXTURE_CREDENTIAL } from '../../../identity/project-storage/tests/harness.ts'
import { supervisorFixture } from './supervisor.ts'

const resources: { close(): Promise<void> }[] = []
afterEach(async () => { for (const item of resources.splice(0).reverse()) await item.close() })
// Identity bootstrap hashes several passwords, so it runs once; every test opens its own copy of that root.
const seed = { root: '', users: [] as Awaited<ReturnType<typeof storageHarness>>['users'], master: '',
  passwords: {} as Awaited<ReturnType<typeof storageHarness>>['passwords'] }
beforeAll(async () => {
  const harness = await storageHarness({ readyUsers: 2 })
  try {
    seed.root = harness.paths.root
    seed.users = harness.users
    seed.passwords = harness.passwords
    seed.master = (await harness.ctx.webIdentity.login('arxadmin', harness.passwords.master, 'admin')).token
  } finally { await harness.close(false) }
}, HARNESS_SETUP_TIMEOUT_MS)
afterAll(() => rm(seed.root, { recursive: true, force: true }))
async function seededHarness(options: Omit<Parameters<typeof storageHarness>[0] & object, 'root' | 'readyUsers' | 'initialize'> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'arx-project-fixture-')))
  const remove = () => rm(root, { recursive: true, force: true })
  const harness = await cp(seed.root, root, { recursive: true }).then(() => storageHarness({ ...options, root }))
    .catch(async (error: unknown) => { await remove(); throw error })
  try {
    const users = await Promise.all(seed.users.map(async user => ({ ...user,
      authority: await harness.ctx.webIdentity.authenticate(user.token, 'user') })))
    return { ...harness, users, passwords: seed.passwords,
      master: await harness.ctx.webIdentity.authenticate(seed.master, 'admin'),
      async close() { await harness.close(false); await remove() } }
  } catch (error) { await harness.close(false); await remove(); throw error }
}
async function setup(runtimeConfig: { cancellationTimeoutMs?: number } = {}) {
  const supervisor = await supervisorFixture(); resources.push(supervisor)
  const harness = await seededHarness({ endpoint: supervisor.endpoint, runtimeConfig }); resources.push(harness)
  const authority = harness.users[0]!.authority
  const project = await harness.ctx.projectStorage.createProject(authority, 'USER_A')
  const workspace = await harness.ctx.projectStorage.createWorkspace(authority, project.projectId, 'Workspace A')
  const header = await harness.ctx.projectStorage.register(authority, workspace.workspaceId,
    { id: SessionId(randomUUID()), version: SESSION_FORMAT_VERSION, createdAt: 1000 })
  const request = (method: string, payload: unknown = {}): ClientRequest => ({ type: 'client-request', method,
    payload, rpcId: RpcId(randomUUID()) })
  return { supervisor, harness, authority, project, workspace, header, request, runtime: harness.ctx.isolatedProjectRuntime }
}

describe('isolated project runtime through Loader and HTTP', () => {
  it('denies an unconfigured endpoint without reaching a local host', async () => {
    const unconfigured = await seededHarness(); resources.push(unconfigured)
    await expect(unconfigured.ctx.isolatedProjectRuntime.fetch(unconfigured.users[0]!.authority,
      new Request('http://fixture/api/llm.providers', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'fixture', method: 'llm.providers', payload: {} }) })))
      .rejects.toMatchObject({ status: 503 })
  })
  it('denies unknown/operator methods, copied authority and cross-owner resources before dispatch', async () => {
    const f = await setup()
    for (const method of ['credentials.describe', 'settings.replace', 'host.openPath', 'host.exit', 'agentPreset.copy', 'unknown.call']) {
      await expect(f.runtime.invoke(f.authority, undefined, f.request(method))).rejects.toMatchObject({ status: 403 })
    }
    await expect(f.runtime.invoke({ ...f.authority }, undefined, f.request('llm.providers'))).rejects.toMatchObject({ status: 401 })
    for (const denied of [f.harness.users[1]!.authority, f.harness.master]) {
      await expect(f.runtime.invoke(denied, undefined, f.request('session.history',
        { sessionId: f.header.id }))).rejects.toMatchObject({ status: 403 })
    }
    expect(f.supervisor.accepted).toEqual([])
  })
  it('validates HTTP envelopes and generated session ownership while stripping every browser credential from worker headers', async () => {
    const f = await setup()
    f.supervisor.result({ accepted: true })
    const result = await f.runtime.invoke(f.authority, undefined, f.request('session.prompt',
      { sessionId: f.header.id, mode: 'queue', content: [] }))
    expect(result).toEqual({ ok: true, value: { accepted: true } })
    await expect(f.runtime.invoke(f.authority, undefined, f.request('session.create',
      { cwd: '/etc' }))).rejects.toMatchObject({ status: 403 })
    await expect(f.runtime.invoke(f.authority, undefined, f.request('session.create',
      { workspaceId: f.workspace.workspaceId, sessionId: 'browser-supplied' }))).rejects.toMatchObject({ status: 403 })
    const response = await f.runtime.fetch(f.authority, new Request('http://fixture/api/llm.providers', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: 'never-forward',
        authorization: 'never-forward', origin: 'http://untrusted' },
      body: JSON.stringify(f.request('llm.providers')),
    }))
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(serverResponseSchema.parse(await response.json()).result).toEqual({ ok: true, value: { accepted: true } })
    await expect(f.runtime.fetch(f.authority, new Request('http://fixture/api/host.describe', {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}',
    }))).rejects.toMatchObject({ status: 415 })
    await expect(f.runtime.fetch(f.authority, new Request('http://fixture/api/session.history', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(f.request('host.describe')),
    }))).rejects.toMatchObject({ status: 400 })
  })
  it('rejects invalid method payloads before any worker allocation and accepts only a control-generated creation receipt', async () => {
    const f = await setup()
    expect(await f.runtime.invoke(f.authority, undefined, f.request('session.prompt', { sessionId: f.header.id })))
      .toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(await f.runtime.invoke(f.authority, undefined, f.request('host.describe', { hiddenPath: '/etc' })))
      .toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(f.supervisor.accepted).toEqual([])
    const result = await f.runtime.invoke(f.authority, undefined, f.request('session.create', { workspaceId: f.workspace.workspaceId }))
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('fixture allocation denied')
    const id = SessionId((result.value as { sessionId: string }).sessionId)
    expect(id).not.toBe(f.header.id)
    expect((f.supervisor.accepted[0]!.payload as { sessionId: string }).sessionId).toBe(id)
    expect(await f.harness.ctx.webIdentity.authorizeOwner(f.authority, { kind: 'session', sessionId: id }))
      .toMatchObject({ userId: f.authority.principal.userId, projectId: f.project.projectId, workspaceId: f.workspace.workspaceId })
    f.supervisor.result({ sessionId: f.header.id })
    await expect(f.runtime.invoke(f.authority, undefined, f.request('session.create', { workspaceId: f.workspace.workspaceId })))
      .rejects.toMatchObject({ status: 502, code: 'RUNTIME_PROTOCOL' })
  })
  it('quiesces a deleted resource before ACK while preserving its user cookie and denying late results', async () => {
    const f = await setup()
    f.supervisor.hold(true)
    const accepted = f.supervisor.acceptedSignal()
    const action = f.runtime.invoke(f.authority, undefined, f.request('session.prompt', { sessionId: f.header.id,
      mode: 'queue', content: [] }))
    const outcome = action.then(() => 'unexpected-success', () => 'denied')
    await accepted
    const operation = [...f.supervisor.operations.values()][0]!
    expect(operation.child?.pid).toBeTypeOf('number')
    const exited = once(operation.child!, 'close')
    await f.harness.ctx.projectStorage.deleteSession(f.authority, f.header.id)
    await exited
    expect(operation.child!.exitCode !== null || operation.child!.signalCode !== null).toBe(true)
    expect(f.supervisor.operations.size).toBe(0)
    expect(await outcome).toBe('denied')
    const resumed = await f.harness.ctx.webIdentity.authenticate(f.harness.users[0]!.token, 'user')
    expect(resumed.revision).toBe(f.authority.revision)
    await expect(f.harness.ctx.webIdentity.authorizeOwner(resumed, { kind: 'session',
      sessionId: f.header.id })).rejects.toMatchObject({ status: 403 })
    f.supervisor.hold(false)
    expect(await f.runtime.invoke(resumed, undefined, f.request('llm.providers'))).toEqual({ ok: true, value: {} })
  })
  it('filters all-session metadata with sidecar ownership and rejects malicious foreign direct results', async () => {
    const f = await setup()
    const other = f.harness.users[1]!.authority
    const project = await f.harness.ctx.projectStorage.createProject(other, 'USER_B')
    const workspace = await f.harness.ctx.projectStorage.createWorkspace(other, project.projectId, 'Workspace B')
    const header = await f.harness.ctx.projectStorage.register(other, workspace.workspaceId,
      { id: SessionId(randomUUID()), version: SESSION_FORMAT_VERSION, createdAt: 1000 })
    f.supervisor.result({ items: [{ sessionId: f.header.id, title: 'A' }, { sessionId: header.id, title: 'SECRET_B' }] })
    const result = await f.runtime.invoke(f.authority, undefined, f.request('session.list'))
    expect(result).toEqual({ ok: true, value: { items: [{ sessionId: f.header.id, title: 'A' }] } })
    f.supervisor.result({ sessionId: header.id, title: 'SECRET_B' })
    await expect(f.runtime.invoke(f.authority, undefined, f.request('session.history',
      { sessionId: f.header.id }))).rejects.toMatchObject({ status: 403 })
  })
  it('blocks late results and waits for real child termination before revocation ACK', async () => {
    const f = await setup()
    f.supervisor.hold(true)
    const accepted = f.supervisor.acceptedSignal()
    const action = f.runtime.invoke(f.authority, undefined, f.request('session.prompt', { sessionId: f.header.id,
      mode: 'queue', content: [] }))
    const outcome = action.then(() => 'unexpected-success', () => 'denied')
    await accepted
    const operation = [...f.supervisor.operations.values()][0]!
    expect(operation.child?.pid).toBeTypeOf('number')
    const exited = once(operation.child!, 'close')
    await f.harness.ctx.webIdentity.setStatus(f.harness.master, f.authority.principal.userId, 'BLOCKED')
    await exited
    expect(operation.child!.exitCode !== null || operation.child!.signalCode !== null).toBe(true)
    expect(f.supervisor.operations.size).toBe(0)
    expect(await outcome).toBe('denied')
    await expect(f.runtime.invoke(f.authority, undefined, f.request('llm.providers'))).rejects.toMatchObject({ status: 401 })
  })
  it('closes an unsafe supervisor after an invalid quiescence receipt without reviving auth', async () => {
    const f = await setup()
    f.supervisor.hold(true); f.supervisor.invalidQuiescence(true)
    const accepted = f.supervisor.acceptedSignal()
    const action = f.runtime.invoke(f.authority, undefined, f.request('session.prompt', { sessionId: f.header.id,
      mode: 'queue', content: [] }))
      .then(() => 'unexpected-success', () => 'denied')
    await accepted
    await expect(f.harness.ctx.webIdentity.setStatus(f.harness.master, f.authority.principal.userId,
      'BLOCKED')).rejects.toMatchObject({ status: 503 })
    expect(await action).toBe('denied')
    await expect(f.harness.ctx.webIdentity.authenticate(f.harness.users[0]!.token, 'user')).rejects.toMatchObject({ status: 401 })
    await expect(f.runtime.invoke(f.harness.users[1]!.authority, undefined,
      f.request('llm.providers'))).rejects.toMatchObject({ status: 503 })
    expect(f.harness.ctx.logger.buffer.filter(message => message.type === 'error').map((message): unknown[] => message.args))
      .toEqual([['isolated runtime adapter closed: operation %s has no quiescent receipt (trigger: %s, cause: %s, code: %s)',
        f.supervisor.cancelled[0], 'authority-invalidated', 'WebIdentityError', 'RUNTIME_QUIESCENCE']])
    await f.runtime.closed
  })
  it('rejects mismatched operation receipts, and a missing operator credential never falls back to the host', async () => {
    const f = await setup()
    f.supervisor.corruptEcho(true)
    await expect(f.runtime.invoke(f.authority, undefined, f.request('llm.providers'))).rejects.toMatchObject({ status: 502 })
    f.supervisor.corruptEcho(false)
    await f.harness.ctx.credentials.unset(credentialRef(FIXTURE_CREDENTIAL))
    await expect(f.runtime.invoke(f.authority, undefined, f.request('llm.providers'))).rejects.toMatchObject({ status: 503 })
  })
  it('stays open after requests that a restarting supervisor refused, and serves the next ones', async () => {
    const f = await setup()
    const listenAgain = await f.supervisor.refuseConnections()
    const page = f.runtime.streamMux(f.authority, new AbortController().signal)[Symbol.asyncIterator]().next()
      .catch((error: unknown) => error)
    const prompt = f.request('session.prompt', { sessionId: f.header.id, mode: 'queue', content: [] })
    await expect(f.runtime.invoke(f.authority, undefined, prompt)).rejects.toMatchObject({ status: 503, code: 'RUNTIME_UNAVAILABLE' })
    expect(await page).toMatchObject({ status: 503, code: 'RUNTIME_UNAVAILABLE' })
    // Without a lease there is nothing to cancel at the supervisor that is not there.
    await f.runtime.quiesce()
    const refusals = () => f.harness.ctx.logger.buffer.filter(message => message.type === 'error').map((message): unknown[] => message.args)
    expect(refusals()).toEqual([['isolated runtime: the supervisor refused the connection']])
    await listenAgain()
    // Without a kept connection, the next request is refused instead of lost on its way.
    f.supervisor.rawReply(JSON.stringify({ type: 'server-response', rpcId: prompt.rpcId, result: { ok: true, value: {} } }), { connection: 'close' })
    await expect(f.runtime.invoke(f.authority, undefined, prompt)).resolves.toMatchObject({ ok: true })
    expect(f.supervisor.cancelled).toEqual([])
    resources.push({ close: await f.supervisor.refuseConnections() })
    await expect(f.runtime.invoke(f.authority, undefined, prompt)).rejects.toMatchObject({ status: 503 })
    expect(refusals()).toEqual([['isolated runtime: the supervisor refused the connection'], ['isolated runtime: the supervisor refused the connection']])
  })
  it('ends a request that was cancelled before it was sent only after the receipt of that cancellation', async () => {
    const f = await setup()
    const resolving = Promise.withResolvers<undefined>(), resolved = Promise.withResolvers<undefined>()
    const confirm = Promise.withResolvers<undefined>()
    const { credentials } = f.harness.ctx, resolve = credentials.resolve.bind(credentials)
    const gate = vi.spyOn(credentials, 'resolve').mockImplementationOnce(async (...args) => {
      resolving.resolve(undefined)
      await resolved.promise
      return resolve(...args)
    })
    try {
      let ended = false
      const request = f.runtime.invoke(f.authority, undefined, f.request('session.prompt', { sessionId: f.header.id, mode: 'queue', content: [] }))
        .catch((error: unknown) => error).finally(() => { ended = true })
      await resolving.promise
      f.supervisor.cancellationGate(confirm.promise)
      const cancelled = f.supervisor.cancelledSignal(), quiescence = f.runtime.quiesce()
      await cancelled
      resolved.resolve(undefined)
      await new Promise(done => setTimeout(done, 50))
      expect(ended).toBe(false)
      confirm.resolve(undefined)
      await quiescence
      expect(await request).toMatchObject({ status: 503, code: 'RUNTIME_UNAVAILABLE' })
      expect([f.supervisor.accepted, f.supervisor.cancelled.length]).toEqual([[], 1])
    } finally { gate.mockRestore(); resolved.resolve(undefined); confirm.resolve(undefined) }
  })
  /** A running operation whose supervisor has gone away. */
  async function orphaned(runtimeConfig?: { cancellationTimeoutMs?: number }) {
    const f = await setup(runtimeConfig)
    f.supervisor.hold(true)
    const accepted = f.supervisor.acceptedSignal(), page = new AbortController()
    const running = f.runtime.invoke(f.authority, undefined, f.request('session.prompt', { sessionId: f.header.id, mode: 'queue', content: [] }), page.signal)
      .catch((error: unknown) => error)
    await accepted
    const listenAgain = await f.supervisor.refuseConnections()
    const errors = () => f.harness.ctx.logger.buffer.filter(message => message.type === 'error').map((message): unknown[] => message.args)
    return { ...f, page, running, listenAgain, errors }
  }
  it('repeats a cancellation while the supervisor restarts, and serves the next request', async () => {
    const f = await orphaned()
    f.page.abort()
    let ended = false
    void f.running.finally(() => { ended = true })
    await new Promise(done => setTimeout(done, 250))
    expect([ended, f.supervisor.cancelled]).toEqual([false, []])
    await f.listenAgain()
    expect(await f.running).toBeInstanceOf(Error)
    expect([f.supervisor.cancelled.length, f.errors()]).toEqual([1, []])
    f.supervisor.hold(false)
    await expect(f.runtime.invoke(f.authority, undefined, f.request('llm.providers'))).resolves.toMatchObject({ ok: true })
  })
  it.each(['stopping', 'broken'] as const)('repeats a cancellation that a %s supervisor did not confirm', async (state) => {
    const f = await setup()
    f.supervisor.hold(true)
    f.supervisor.unconfirming(state)
    const accepted = f.supervisor.acceptedSignal(), page = new AbortController()
    let ended = false
    const running = f.runtime.invoke(f.authority, undefined, f.request('session.prompt', { sessionId: f.header.id, mode: 'queue', content: [] }), page.signal)
      .catch((error: unknown) => error).finally(() => { ended = true })
    await accepted
    page.abort()
    await new Promise(done => setTimeout(done, 250))
    expect(ended).toBe(false)
    f.supervisor.unconfirming(undefined)
    expect(await running).toBeInstanceOf(Error)
    expect([f.supervisor.cancelled.length, f.harness.ctx.logger.buffer.filter(message => message.type === 'error')]).toEqual([1, []])
  })
  it('closes when the supervisor stays away for the whole cancellation deadline', async () => {
    const f = await orphaned({ cancellationTimeoutMs: 300 })
    f.page.abort()
    expect(await f.running).toMatchObject({ code: 'RUNTIME_QUIESCENCE' })
    expect(f.errors()).toEqual([[expect.stringContaining('isolated runtime adapter closed'), expect.any(String), 'request-failed', expect.any(String)]])
    await f.runtime.closed
    await f.listenAgain()
  })
  it('does not wait for an absent supervisor while control stops', async () => {
    // Waiting for this deadline would exceed the time of the test.
    const f = await orphaned({ cancellationTimeoutMs: 600_000 })
    await f.harness.ctx.fiber.dispose()
    expect(await f.running).toBeInstanceOf(Error)
    await f.listenAgain()
  })
  it('lists no session after a creation that no worker received, and keeps one whose creation is uncertain', async () => {
    const f = await setup()
    const create = (signal?: AbortSignal) => f.runtime.invoke(f.authority, undefined,
      f.request('session.create', { workspaceId: f.workspace.workspaceId }), signal)
    const listed = async () => (await f.harness.ctx.projectStorage.list(f.authority,
      { kind: 'workspace', workspaceId: f.workspace.workspaceId })).sessions.length
    f.supervisor.rawReply('', { 'x-arx-not-started': 'true' }, 503)
    await expect(create()).rejects.toMatchObject({ status: 503, code: 'RUNTIME_UNAVAILABLE' })
    f.supervisor.resetReply()
    const listenAgain = await f.supervisor.refuseConnections()
    await expect(create()).rejects.toMatchObject({ status: 503 })
    await listenAgain()
    expect([await listed(), f.supervisor.cancelled]).toEqual([1, []])

    // The worker answered with an error, or has the request and does not answer.
    f.supervisor.rawReply('', {}, 503)
    await expect(create()).rejects.toMatchObject({ status: 502 })
    expect(await listed()).toBe(2)
    f.supervisor.resetReply()
    f.supervisor.hold(true)
    const accepted = f.supervisor.acceptedSignal(), page = new AbortController()
    const pending = create(page.signal).catch((error: unknown) => error)
    await accepted
    page.abort()
    expect(await pending).toBeInstanceOf(Error)
    expect([await listed(), f.supervisor.cancelled.length]).toEqual([3, 2])
  })
  it('removes the row of a registration that failed late, and reports the first error when the removal fails', async () => {
    const f = await setup()
    const { projectStorage, logger } = f.harness.ctx
    const create = () => f.runtime.invoke(f.authority, undefined, f.request('session.create', { workspaceId: f.workspace.workspaceId }))
    const listed = async () => (await projectStorage.list(f.authority,
      { kind: 'workspace', workspaceId: f.workspace.workspaceId })).sessions.length
    const register = projectStorage.register.bind(projectStorage)
    vi.spyOn(projectStorage, 'register').mockImplementationOnce(async (...args) => {
      await register(...args)
      throw new Error('fixture revocation')
    })
    await expect(create()).rejects.toThrow('fixture revocation')
    expect(await listed()).toBe(1)
    vi.spyOn(projectStorage, 'discard').mockRejectedValueOnce(new TypeError('fixture storage'))
    f.supervisor.rawReply('', { 'x-arx-not-started': 'true' }, 503)
    await expect(create()).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' })
    expect(await listed()).toBe(2)
    expect(logger.buffer.filter(message => message.type === 'error').map((message): unknown[] => message.args))
      .toEqual([['isolated runtime: a session that never started stays listed (cause: %s)', 'TypeError']])
  })
  it('stays open without the operator credential while nothing runs, and closes when a running operation cannot be cancelled', async () => {
    const f = await setup()
    const errors = () => f.harness.ctx.logger.buffer.filter(message => message.type === 'error').map((message): unknown[] => message.args)
    const missing = ['isolated runtime: the supervisor credential did not resolve']
    f.supervisor.hold(true)
    const accepted = f.supervisor.acceptedSignal()
    const running = f.runtime.invoke(f.authority, undefined, f.request('session.prompt', { sessionId: f.header.id,
      mode: 'queue', content: [] })).catch((error: unknown) => error)
    await accepted
    await f.harness.ctx.credentials.unset(credentialRef(FIXTURE_CREDENTIAL))
    await expect(f.runtime.invoke(f.authority, undefined, f.request('llm.providers'))).rejects.toMatchObject({ status: 503 })
    expect(errors()).toEqual([missing])
    await expect(f.runtime.quiesce()).rejects.toMatchObject({ status: 503 })
    expect(await running).toMatchObject({ status: 503 })
    expect(errors()).toEqual([missing, missing, ['isolated runtime adapter closed: operation %s has no quiescent receipt (trigger: %s, cause: %s, code: %s)',
      [...f.supervisor.operations.keys()][0], 'quiesce-call', 'WebIdentityError', 'RUNTIME_UNAVAILABLE']])
  })
  it('reuses mux frames, blocks remote host control events and closes suspended streams on revocation', async () => {
    const f = await setup()
    f.supervisor.frame({ type: 'server-request', rpcId: 'frame-1', method: 'events.mux',
      payload: { type: 'session/subscribed', sessionId: f.header.id, lastSeq: 0 } })
    const controller = new AbortController()
    const stream = f.runtime.streamMux(f.authority, controller.signal)[Symbol.asyncIterator]()
    const next = stream.next()
    await f.runtime.invoke(f.authority, { kind: 'workspace', workspaceId: f.workspace.workspaceId }, f.request('llm.providers'))
    const frame = await next
    if (frame.done) throw new Error('expected a native mux frame')
    expect(frame.value.payload).toEqual({ type: 'session/subscribed', sessionId: f.header.id, lastSeq: 0 })
    await f.harness.ctx.webIdentity.setStatus(f.harness.master, f.authority.principal.userId, 'BLOCKED')
    await stream.return?.()
    expect(f.supervisor.operations.size).toBe(0)
  })
})
