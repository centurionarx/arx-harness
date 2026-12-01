import { afterEach, beforeEach, describe, expect, it, vi, afterAll, beforeAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { writeFile, cp, mkdtemp, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installLlmReplay } from '@arx-ai/arx-llm-replay'
import { defineContentToolFixture } from '@arx-ai/arx-tools'
import { toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { RpcId } from '@arx-ai/arx-host-apiproxy/api'
import type { ClientRequest } from '@arx-ai/arx-host-apiproxy/api'
import { SessionId, SESSION_FORMAT_VERSION } from '@arx-ai/arx-session'
import { HARNESS_SETUP_TIMEOUT_MS, storageHarness } from '../../../identity/project-storage/tests/harness.ts'
import { oneTurnLog } from '../../../session/session-persistence/tests/contract.ts'
import * as BrokerHttp from '../src/broker-http.ts'
import { downlinkRegistered } from './downlinks.ts'
import { nativeSupervisorFixture } from './native-supervisor.ts'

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

let supervisor: Awaited<ReturnType<typeof nativeSupervisorFixture>>
let harness: Awaited<ReturnType<typeof storageHarness>>
const controllers: AbortController[] = []
const request = (method: string, payload: unknown = {}): ClientRequest =>
  ({ type: 'client-request', method, payload, rpcId: RpcId(randomUUID()) })
async function owned(user: number, name: string, mount = true) {
  const authority = harness.users[user]!.authority
  const project = await harness.ctx.projectStorage.createProject(authority, 'Cancel owner ' + name)
  const workspace = await harness.ctx.projectStorage.createWorkspace(authority, project.projectId, 'Cancel workspace ' + name)
  const provision = await harness.ctx.projectStorage.provision(authority, workspace.workspaceId)
  supervisor.assign({ controlOrigin: harness.url!, scope: provision.scope, volumePath: provision.volumePath })
  const meta = await harness.ctx.projectStorage.register(authority, workspace.workspaceId,
    { id: SessionId(randomUUID()), version: SESSION_FORMAT_VERSION, createdAt: 1 })
  await harness.ctx.projectStorage.append(authority, meta.id, oneTurnLog())
  if (mount) expect(await harness.ctx.isolatedProjectRuntime.invoke(authority, undefined,
    request('session.create', { sessionId: meta.id }))).toMatchObject({ ok: true, value: { sessionId: meta.id } })
  return { authority, workspace, meta, volumePath: provision.volumePath }
}
function cancelAs(operationId: string, userId: string) {
  return fetch(new URL('/_arx/operations/' + operationId + '/cancel', supervisor.endpoint), { method: 'POST',
    headers: { authorization: 'Bearer disposable-supervisor-fixture', 'x-arx-user-id': userId, 'x-arx-operation-id': operationId } })
}
function openMux(authority: Awaited<ReturnType<typeof owned>>['authority']) {
  const controller = new AbortController(); controllers.push(controller)
  return { controller, stream: harness.ctx.isolatedProjectRuntime.streamMux(authority, controller.signal)[Symbol.asyncIterator]() }
}

beforeEach(async () => {
  supervisor = await nativeSupervisorFixture()
  harness = await seededHarness({ endpoint: supervisor.endpoint, http: true,
    extraPlugins: [{ name: '@arx-ai/arx-isolated-project-runtime/broker-http', plugin: BrokerHttp }] })
}, HARNESS_SETUP_TIMEOUT_MS)
afterEach(async () => {
  vi.restoreAllMocks()
  for (const controller of controllers.splice(0)) controller.abort()
  await harness.close(); await supervisor.close()
})
function idleDeadline(authority: Awaited<ReturnType<typeof owned>>['authority']) {
  const database = new DatabaseSync(harness.paths.database)
  try {
    const row = database.prepare('SELECT idle_expires_at FROM web_sessions WHERE id=?').get(authority.authSessionId)
    if (row === undefined) throw new Error('issued session deadline unavailable')
    return Number(row.idle_expires_at)
  } finally { database.close() }
}
function captureOperationIds(path: string) {
  const ids: string[] = []
  const originalFetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation((...args) => {
    const input = args[0]
    if (input instanceof URL && input.pathname === path) ids.push(new Headers(args[1]?.headers).get('x-arx-operation-id')!)
    return originalFetch(...args)
  })
  return ids
}
/** Attach the owned workspace to every open downlink through a scoped request and await each first frame. */
async function attachAll(own: Awaited<ReturnType<typeof owned>>, ...streams: ReturnType<typeof openMux>['stream'][]) {
  // Each registration is awaited before the next stream starts: downlinkRegistered observes one registration at a time.
  // A stream that rejects before registering settles the race with its own error.
  const first: ReturnType<typeof streams[number]['next']>[] = []
  for (const stream of streams) {
    const registered = downlinkRegistered(harness.ctx.isolatedProjectRuntime)
    const frame = stream.next()
    first.push(frame)
    await Promise.race([registered, frame])
  }
  expect(await harness.ctx.isolatedProjectRuntime.invoke(own.authority, undefined,
    request('session.history', { sessionId: own.meta.id }))).toMatchObject({ ok: true })
  for (const frame of first) expect((await frame).done).toBe(false)
}
async function questionFrame(stream: ReturnType<typeof openMux>['stream'], own: Awaited<ReturnType<typeof owned>>, id: string) {
  const ctx = supervisor.ctxOf(own.workspace.workspaceId)
  const agent = ctx?.agents.get(own.meta.id)
  if (ctx === undefined || agent === undefined) throw new Error('worker stopped')
  ctx.userQuestions.ask({ agent, questions: [{ id, question: 'Is the stream open?', options: [{ label: 'Yes' }] }] })
    .catch(() => {})
  let frame = await stream.next()
  while (!frame.done && frame.value.payload.type !== 'question/requested') frame = await stream.next()
  if (frame.done === true) throw new Error('the stream ended')
  return frame.value.payload
}

describe('native supervisor cancellation by operation id', () => {
  it('never dispatches a cancelled prompt that waited for mounting beside an open stream', async () => {
    const own = await owned(0, 'A', false)
    const receipts: { promptSeen: boolean }[] = []
    const originalFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
      const response = await originalFetch(...args)
      const input = args[0]
      if (input instanceof URL && input.pathname.endsWith('/cancel')
        && new Headers(args[1]?.headers).get('x-arx-workspace-id') === own.workspace.workspaceId) {
        receipts.push({ promptSeen: supervisor.seen.includes('session.prompt') })
      }
      return response
    })
    let releaseMount!: () => void
    supervisor.holdMount(new Promise<void>((resolve) => { releaseMount = resolve }))
    try {
      const { stream } = openMux(own.authority)
      const streamOutcome = stream.next().then(() => 'settled', () => 'settled')
      const caller = new AbortController()
      const prompt = harness.ctx.isolatedProjectRuntime.invoke(own.authority, undefined, request('session.prompt',
        { sessionId: own.meta.id, mode: 'queue', content: [{ type: 'text', text: 'Never dispatch' }] }), caller.signal)
      const promptOutcome = prompt.then(() => 'dispatched', () => 'refused')
      // The stream opens first, so its request starts the mount and the prompt waits in the runtime for that attach.
      await vi.waitFor(() => { expect(supervisor.awaitingMount(own.workspace.workspaceId)).toEqual(['/api/events.mux']) })
      // A Context is never handed to `expect`: printing one throws and the failure would skip this file's cleanup.
      expect(supervisor.ctxOf(own.workspace.workspaceId) === undefined).toBe(true)
      caller.abort()
      expect(await promptOutcome).toBe('refused')
      expect(receipts).toEqual([{ promptSeen: false }])
      releaseMount()
      for (const controller of controllers) controller.abort()
      await streamOutcome
      await sleep(500)
      expect(supervisor.seen).not.toContain('session.prompt')
    } finally { releaseMount() }
  })

  it('replaces the worker context before the receipt when a cancelled prompt hangs inside the carrier beside an open stream', async () => {
    const own = await owned(0, 'A')
    const { stream } = openMux(own.authority)
    await attachAll(own, stream)
    const ctx = supervisor.ctxOf(own.workspace.workspaceId)
    const carrier = supervisor.carrierOf(own.workspace.workspaceId)
    if (ctx === undefined || carrier === undefined) throw new Error('native worker unavailable')
    const accept = carrier.fetch.bind(carrier)
    let accepted!: () => void
    const promptAccepted = new Promise<void>((resolve) => { accepted = resolve })
    vi.spyOn(carrier, 'fetch').mockImplementation(async (input: Request) => {
      if (!(await input.clone().text()).includes('"session.prompt"')) return accept(input)
      await accept(input)
      accepted()
      // The carrier keeps handling the accepted prompt until it observes the abort.
      await new Promise<void>((resolve) => {
        input.signal.addEventListener('abort', () => { resolve() }, { once: true })
        if (input.signal.aborted) resolve()
      })
      await sleep(300)
      throw input.signal.reason
    })
    const atReceipt: boolean[] = []
    const originalFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
      const response = await originalFetch(...args)
      const input = args[0]
      if (input instanceof URL && input.pathname.endsWith('/cancel')
        && new Headers(args[1]?.headers).get('x-arx-workspace-id') === own.workspace.workspaceId) {
        atReceipt.push(supervisor.ctxOf(own.workspace.workspaceId) !== ctx)
      }
      return response
    })
    const caller = new AbortController()
    const prompt = harness.ctx.isolatedProjectRuntime.invoke(own.authority, undefined, request('session.prompt',
      { sessionId: own.meta.id, mode: 'queue', content: [{ type: 'text', text: 'Hang after acceptance' }] }), caller.signal)
    const promptOutcome = prompt.then(() => 'resolved', () => 'refused')
    await promptAccepted
    caller.abort()
    await promptOutcome
    expect(atReceipt).toEqual([true])
  })

  it('stops a finished background turn before confirming its SID expiry while another login streams from the worker', async () => {
    const own = await owned(0, 'A')
    const account = harness.users[0]!
    const login = await harness.ctx.webIdentity.login(account.username, account.password, 'user')
    const other = await harness.ctx.webIdentity.authenticate(login.token, 'user')
    const ctx = supervisor.ctxOf(own.workspace.workspaceId)
    const agent = ctx?.agents.get(own.meta.id)
    if (ctx === undefined || agent === undefined) throw new Error('native worker unavailable')
    const replayPath = join(own.volumePath, 'background-turn-fixture.jsonl')
    await writeFile(replayPath, [{ type: 'session', id: 'background-turn-recording', createdAt: 1 },
      ...toolCallResponse('background-call', 'background_wait', {}).map(chunk =>
        ({ type: 'assistant/chunk', data: { turn: 1, step: 1, chunk } }))].map(row => JSON.stringify(row)).join('\n') + '\n')
    installLlmReplay(ctx, { file: replayPath, providers: [{ id: 'background-replay', models: [{ id: 'background-model' }] }] })
    let entered!: () => void
    const toolEntered = new Promise<void>((resolve) => { entered = resolve })
    let toolSignal: AbortSignal | undefined
    ctx.tools.register(defineContentToolFixture({ name: 'background_wait', description: 'Background turn', parameters: {},
      async execute(_args, execution) {
        toolSignal = execution.signal
        entered()
        await new Promise<void>((resolve) => { execution.signal.addEventListener('abort', () => { resolve() }) })
        return [{ type: 'text', text: 'stopped' }]
      } }))
    expect(await harness.ctx.isolatedProjectRuntime.invoke(own.authority, undefined, request('session.selectModel',
      { sessionId: own.meta.id, provider: 'background-replay', model: 'background-model' }))).toMatchObject({ ok: true })
    expect(await harness.ctx.isolatedProjectRuntime.invoke(own.authority, undefined, request('session.prompt',
      { sessionId: own.meta.id, mode: 'queue', content: [{ type: 'text', text: 'Run in the background' }] })))
      .toMatchObject({ ok: true, value: { accepted: true } })
    await toolEntered
    const { stream } = openMux(other)
    expect((await stream.next()).done).toBe(false)
    const atReceipt: { workerStopped: boolean; turnAborted: boolean }[] = []
    let confirmed!: () => void
    const receipt = new Promise<void>((resolve) => { confirmed = resolve })
    const originalFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
      const response = await originalFetch(...args)
      const input = args[0]
      if (input instanceof URL && input.pathname.endsWith('/cancel')
        && new Headers(args[1]?.headers).get('x-arx-workspace-id') === own.workspace.workspaceId) {
        atReceipt.push({ workerStopped: supervisor.ctxOf(own.workspace.workspaceId) !== ctx, turnAborted: toolSignal?.aborted === true })
        confirmed()
      }
      return response
    })
    await harness.ctx.webIdentity.revalidate(other, { activity: true })
    // The clock stays 250 ms before A's idle deadline until the steps below finish, then moves to the deadline.
    const deadline = idleDeadline(own.authority)
    let now = deadline - 250
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    await harness.ctx.webIdentity.revalidate(other, { activity: true })
    // Passive admission reschedules the real expiry timer under the shifted clock.
    await harness.ctx.webIdentity.authenticate(account.token, 'user')
    now = deadline
    await receipt
    expect(atReceipt).toEqual([{ workerStopped: true, turnAborted: true }])
  })

  it('refuses a later request that carries an operation id confirmed while unseen', async () => {
    const own = await owned(0, 'A')
    const unseen = randomUUID()
    expect((await cancelAs(unseen, own.authority.principal.userId)).status).toBe(200)
    const late = await fetch(new URL('/api/host.describe', supervisor.endpoint), { method: 'POST',
      headers: { authorization: 'Bearer disposable-supervisor-fixture', 'content-type': 'application/json',
        'x-arx-user-id': own.authority.principal.userId, 'x-arx-operation-id': unseen },
      body: JSON.stringify(request('host.describe')) })
    expect(late.status).toBe(403)
  })

  it('refuses another USER a finished operation and keeps the owner stream delivering', async () => {
    const a = await owned(0, 'A')
    const b = await owned(1, 'B')
    const finished = captureOperationIds('/api/session.history')
    const { stream } = openMux(a.authority)
    await attachAll(a, stream)
    expect((await cancelAs(finished[0]!, b.authority.principal.userId)).status).toBe(403)
    expect(await questionFrame(stream, a, 'after-foreign-cancel')).toMatchObject({ type: 'question/requested', sessionId: a.meta.id })
  })

  it('confirms an unscoped cancel for a USER with two workers and keeps later scoped work available', async () => {
    const own = await owned(0, 'A1')
    await owned(0, 'A2')
    const receipts: { status: number; receipt: unknown }[] = []
    const originalFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
      const response = await originalFetch(...args)
      const input = args[0]
      if (input instanceof URL && input.pathname.endsWith('/cancel')) {
        receipts.push({ status: response.status, receipt: response.ok ? await response.clone().json() as unknown : undefined })
      }
      return response
    })
    // The fixture keeps its one-worker routing for unscoped user-level work.
    await expect(harness.ctx.isolatedProjectRuntime.invoke(own.authority, undefined, request('llm.providers')))
      .rejects.toMatchObject({ status: 502 })
    expect(receipts).toMatchObject([{ status: 200, receipt: { quiescent: true } }])
    expect(await harness.ctx.isolatedProjectRuntime.invoke(own.authority, undefined,
      request('session.history', { sessionId: own.meta.id }))).toMatchObject({ ok: true })
  })

  it('confirms an unknown operation only to its caller USER and refuses another USER a known operation', async () => {
    const a = await owned(0, 'A')
    const b = await owned(1, 'B1')
    await owned(1, 'B2')
    let streamOperation: string | undefined
    const originalFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation((...args) => {
      const input = args[0]
      if (input instanceof URL && input.pathname === '/api/events.mux') {
        streamOperation = new Headers(args[1]?.headers).get('x-arx-operation-id') ?? undefined
      }
      return originalFetch(...args)
    })
    const { stream } = openMux(a.authority)
    await attachAll(a, stream)
    const unknown = randomUUID()
    const confirmed = await cancelAs(unknown, b.authority.principal.userId)
    expect(confirmed.status).toBe(200)
    expect(await confirmed.json()).toEqual({ operationId: unknown, quiescent: true })
    if (streamOperation === undefined) throw new Error('native stream operation id unavailable')
    const foreign = await cancelAs(streamOperation, b.authority.principal.userId)
    expect(foreign.status).toBe(403)
    expect(supervisor.ctxOf(a.workspace.workspaceId) !== undefined).toBe(true)
  })

  it('closing one stream leaves the USER\'s other stream on the same worker delivering frames', async () => {
    const own = await owned(0, 'A')
    const first = openMux(own.authority), second = openMux(own.authority)
    await attachAll(own, first.stream, second.stream)
    first.controller.abort()
    await first.stream.return?.()
    await sleep(100)
    const ctx = supervisor.ctxOf(own.workspace.workspaceId)
    const agent = ctx?.agents.get(own.meta.id)
    if (ctx === undefined || agent === undefined) throw new Error('worker stopped with the closed stream')
    const asked = ctx.userQuestions.ask({ agent, questions: [{ id: 'still-open', question: 'Is the other stream open?',
      options: [{ label: 'Yes' }] }] })
    asked.catch(() => {})
    let frame = await second.stream.next()
    while (!frame.done && frame.value.payload.type !== 'question/requested') frame = await second.stream.next()
    if (frame.done === true) throw new Error('the other stream ended')
    expect(frame.value.payload).toMatchObject({ type: 'question/requested', sessionId: own.meta.id })
  })
})
