import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@arx-ai/cordis'
import type { Agent } from '@arx-ai/arx-agent'
import AgentLoop from '@arx-ai/arx-agent-loop'
import { mountAgentLoopTestDependencies } from '@arx-ai/arx-agent-loop-testkit'
import { createUserMessage } from '@arx-ai/arx-llm'
import { SessionId } from '@arx-ai/arx-session'
import type { SessionEvent } from '@arx-ai/arx-session'
import JsonlSessionPersistence from '@arx-ai/arx-session-persistence-jsonl'
import SqliteSessionPersistence from '@arx-ai/arx-session-persistence-sqlite'
import SubagentService, { seedDescriptorTurn, snapshotSubagentDescriptor } from '@arx-ai/arx-subagent'
import * as SubagentSpawn from '@arx-ai/arx-subagent-spawn-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import TeamService, { foldTeam, TeamId, TeamMessageId } from '../src/index.ts'
import type { TeamMemberSnapshot, TeamMessageSnapshot, TeamTaskSnapshot } from '../src/index.ts'
import { COVERAGE_TEST_TIMEOUT_ENV, coverageTestTimeoutOptions } from '../../../../scripts/coverage-partitions.ts'

const SIGNAL = new AbortController().signal
/**
 * The lane's per-test budget when it raised one; an explicit `it` timeout
 * overrides `--testTimeout` rather than deferring to it. A case's duration is
 * its serial fsync count times the host's fsync latency: with a fixed delay
 * injected into every fsync, each case took that delay times its count. Under
 * the provider's default `journalMode: 'wal'` and `synchronous=FULL`, the
 * busiest SQLite case issues 47 fsyncs on Linux and the others at most 38. The
 * slowest Windows runner observed spent about 0.6 s per fsync, which projects
 * about 28 s for the busiest case. The floor is about twice that projection. An
 * idle host settles every case in under a second. An invalid
 * `ARX_COVERAGE_TEST_TIMEOUT_MS` makes `coverageTestTimeoutOptions` throw, so
 * the spec fails on import instead of falling back to the floor.
 */
const LANE_TIMEOUT_MS = coverageTestTimeoutOptions(process.env[COVERAGE_TEST_TIMEOUT_ENV]).testTimeout
const PERSISTENCE_TEST_TIMEOUT_MS = Math.max(LANE_TIMEOUT_MS ?? 0, 60_000)
/** Time kept before the case budget ends so a failing `settled` reports its assertion diff. */
const ASSERTION_REPORT_MARGIN_MS = PERSISTENCE_TEST_TIMEOUT_MS / 10
const roots: string[] = []
const contexts = new Set<Context>()
let caseStartedAt = 0

beforeEach(() => { caseStartedAt = Date.now() })

/** Detached durable Team read: the service exposes views, so assertions fold the Lead log. */
function durable(agent: Agent): {
  members: TeamMemberSnapshot[]
  tasks: TeamTaskSnapshot[]
  pendingMessages: TeamMessageSnapshot[]
} {
  const state = foldTeam(agent.id, agent.session.events)
  return {
    members: [...state.members.values()],
    tasks: [...state.tasks.values()],
    pendingMessages: [...state.messages.values()].filter(message => !state.delivered.has(message.id)),
  }
}

/**
 * Poll an assertion until the case budget, counted from the case start, has
 * only {@link ASSERTION_REPORT_MARGIN_MS} left. Each awaited state follows
 * durable writes, such as a delivery receipt that flushes the target and then
 * the Lead, so its wait scales with fsync latency as the case does; ending
 * before the case timeout keeps the assertion diff in the failure report
 * however much of the budget earlier steps used.
 * @param assertion - throws until the awaited durable state holds.
 */
async function settled(assertion: () => void): Promise<void> {
  const remaining = caseStartedAt + PERSISTENCE_TEST_TIMEOUT_MS - ASSERTION_REPORT_MARGIN_MS - Date.now()
  await vi.waitFor(assertion, { timeout: Math.max(remaining, 1) })
}

async function disposeContext(ctx: Context): Promise<void> {
  try {
    await ctx.fiber.dispose()
  } finally {
    contexts.delete(ctx)
  }
}

afterEach(async () => {
  const failures: unknown[] = []
  for (const ctx of [...contexts].reverse()) {
    try {
      await disposeContext(ctx)
    } catch (error: unknown) {
      failures.push(error)
    }
  }
  for (const root of roots.splice(0)) {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch (error: unknown) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Agent Teams persistence test cleanup failed')
})

interface PersistenceMount {
  readonly name: string
  mount(ctx: Context, root: string): Promise<{ dispose(): Promise<void> }>
}

const backends: PersistenceMount[] = [
  {
    name: 'JSONL',
    mount: async (ctx, root) => await ctx.plugin(JsonlSessionPersistence, {
      root: join(root, 'jsonl'),
      compression: 'none',
    }),
  },
  {
    name: 'SQLite',
    mount: async (ctx, root) => await ctx.plugin(SqliteSessionPersistence, {
      path: join(root, 'sessions.sqlite'),
      journalMode: 'wal',
    }),
  },
]

async function stack(
  backend: PersistenceMount,
  root: string,
  script: ConstructorParameters<typeof MockAdapter>[0],
) {
  const ctx = new Context()
  contexts.add(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await backend.mount(ctx, root)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentService)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(TeamService)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  return {
    ctx,
    adapter,
    dispose: async () => { await disposeContext(ctx) },
  }
}

function provisioning(childId: SessionId, name: string): TeamMemberSnapshot {
  return {
    id: childId,
    name,
    description: `${name} recovery`,
    provider: 'spawn',
    context: 'fresh',
    phase: 'provisioning',
  }
}

function persistedChild(
  ctx: Context,
  rootId: SessionId,
  childId: SessionId,
  message: ReturnType<typeof createUserMessage>,
) {
  const seed = seedDescriptorTurn(childId, undefined, snapshotSubagentDescriptor({
    mode: 'continuable',
    provider: 'spawn',
    label: 'persisted child fixture',
    agentProvider: 'mock',
    agentModel: 'mock',
  }))
  const child = ctx.sessions.create(childId, {
    seed,
    meta: { parentSession: rootId, seedLength: 0, origin: 'subagent' },
  })
  child.append('agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [message],
  })
  return child
}

interface FlushGate {
  /** Let the held flush proceed. */
  readonly release: () => void
  /** Settles once the held flush has completed. */
  readonly flushed: Promise<void>
}

interface HeldFlush {
  readonly sessionId: SessionId
  readonly holds: (event: SessionEvent) => boolean
  readonly opened: Promise<void>
  readonly done: () => void
  used: boolean
}

/**
 * Let a test hold chosen Session flushes: each gate holds the first flush of
 * its Session whose newest event matches, until the test releases it.
 */
function gateFlushes(ctx: Context): { hold(sessionId: SessionId, holds: (event: SessionEvent) => boolean): FlushGate } {
  const gates: HeldFlush[] = []
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  vi.spyOn(ctx.sessions, 'flush').mockImplementation(async (session) => {
    const newest = session.events.at(-1)
    const gate = gates.find(candidate => !candidate.used && candidate.sessionId === session.id
      && newest !== undefined && candidate.holds(newest))
    if (gate === undefined) return await flush(session)
    gate.used = true
    await gate.opened
    const flushed = await flush(session)
    gate.done()
    return flushed
  })
  return {
    hold(sessionId, holds) {
      let release!: () => void
      let done!: () => void
      const opened = new Promise<void>((resolve) => { release = resolve })
      const flushed = new Promise<void>((resolve) => { done = resolve })
      gates.push({ sessionId, holds, opened, done, used: false })
      return { release, flushed }
    },
  }
}

for (const backend of backends) {
  describe(`${backend.name} Agent Teams recovery`, () => {
    it('reconciles a persisted child to active and a missing child to durable failed', {
      timeout: PERSISTENCE_TEST_TIMEOUT_MS,
    }, async () => {
      const storageRoot = mkdtempSync(join(tmpdir(), `arx-team-${backend.name.toLowerCase()}-`))
      roots.push(storageRoot)
      const first = await stack(backend, storageRoot, [textResponse('initial child answer')])
      const activeRootId = SessionId(`${backend.name.toLowerCase()}-active-root`)
      const failedRootId = SessionId(`${backend.name.toLowerCase()}-failed-root`)
      const childId = SessionId(`${backend.name.toLowerCase()}-child`)
      const activeRoot = first.ctx.agentLoop.create(activeRootId, { provider: 'mock', model: 'mock' })
      const failedRoot = first.ctx.agentLoop.create(failedRootId, { provider: 'mock', model: 'mock' })
      // Let each root's startup recovery observe the empty initial log before
      // simulating the crash-only provisioning prefix.
      await Promise.resolve()
      await Promise.resolve()

      activeRoot.session.append('team/member', {
        version: 1,
        teamId: TeamId(activeRoot.id),
        member: provisioning(childId, 'recoverable'),
      })
      failedRoot.session.append('team/member', {
        version: 1,
        teamId: TeamId(failedRoot.id),
        member: provisioning(SessionId(`${backend.name}-missing`), 'missing'),
      })
      await Promise.all([
        first.ctx.sessions.flush(activeRoot.session),
        first.ctx.sessions.flush(failedRoot.session),
      ])
      await first.ctx.subagents.startContinuable({
        childId,
        provider: 'spawn',
        label: 'recoverable recovery',
        request: {
          prompt: [{ type: 'text', text: 'persist before active edge' }],
          parent: activeRoot,
        },
        signal: SIGNAL,
      })
      await settled(() => { expect(first.ctx.agents.get(childId)).toBeUndefined() })
      expect((await first.ctx.sessionPersistence.inspect(childId)).events
        .some(event => event.type === 'user/message')).toBe(true)
      await first.dispose()

      const second = await stack(backend, storageRoot, [textResponse('cold resumed answer')])
      const activeHandle = await second.ctx.agents.resume({
        resumeSessionId: activeRootId,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      const failedHandle = await second.ctx.agents.resume({
        resumeSessionId: failedRootId,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      await settled(() => {
        expect(durable(activeHandle.agent).members[0]?.phase).toBe('active')
        const failedMember = durable(failedHandle.agent).members[0]
        expect(failedMember?.phase).toBe('failed')
        expect(failedMember?.error).toContain('child Session recovery failed')
      })

      const receipt = await second.ctx.agentTeams.sendMessage(activeHandle.agent, {
        target: 'recoverable',
        content: [{ type: 'text', text: 'resume after reconciliation' }],
        delivery: 'wakeup',
        signal: SIGNAL,
      })
      expect(receipt.status).toBe('accepted')
      await settled(() => { expect(second.ctx.agents.get(childId)).toBeUndefined() })
      await settled(() => { expect(durable(activeHandle.agent).pendingMessages).toEqual([]) })

      await activeHandle.dispose()
      await failedHandle.dispose()
      await second.dispose()
    })

    it('reports a message that Lead recovery dispatches before its sender as accepted', {
      timeout: PERSISTENCE_TEST_TIMEOUT_MS,
    }, async () => {
      const storageRoot = mkdtempSync(join(tmpdir(), `arx-team-claim-${backend.name.toLowerCase()}-`))
      roots.push(storageRoot)
      const rootId = SessionId(`${backend.name.toLowerCase()}-claim-root`)
      const childId = SessionId(`${backend.name.toLowerCase()}-claim-child`)
      const first = await stack(backend, storageRoot, [textResponse('initial child answer')])
      const root = first.ctx.agentLoop.create(rootId, { provider: 'mock', model: 'mock' })
      await Promise.resolve()
      await Promise.resolve()
      root.session.append('team/member', {
        version: 1,
        teamId: TeamId(root.id),
        member: provisioning(childId, 'recoverable'),
      })
      await first.ctx.sessions.flush(root.session)
      await first.ctx.subagents.startContinuable({
        childId,
        provider: 'spawn',
        label: 'claimed recovery',
        request: {
          prompt: [{ type: 'text', text: 'persist before active edge' }],
          parent: root,
        },
        signal: SIGNAL,
      })
      await settled(() => { expect(first.ctx.agents.get(childId)).toBeUndefined() })
      await first.dispose()

      const second = await stack(backend, storageRoot, [textResponse('cold resumed answer')])
      const flushes = gateFlushes(second.ctx)
      const reconcile = flushes.hold(rootId, event => event.type === 'team/member' && event.data.member.phase === 'active')
      const queued = flushes.hold(rootId, event => event.type === 'team/message/queued')
      const deliver = second.ctx.subagents.followup.bind(second.ctx.subagents)
      let releaseDelivery!: () => void
      const deliveryHeld = new Promise<void>((resolve) => { releaseDelivery = resolve })
      const followup = vi.spyOn(second.ctx.subagents, 'followup').mockImplementation(async (...args) => {
        await deliveryHeld
        return await deliver(...args)
      })
      const handle = await second.ctx.agents.resume({
        resumeSessionId: rootId,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      await settled(() => { expect(durable(handle.agent).members[0]?.phase).toBe('active') })

      // The send waits behind the held active-edge commit. Once that commit
      // lands, the send's queued edge is held while the Lead's startup
      // recovery finds the message pending and starts delivering it.
      const receipt = second.ctx.agentTeams.sendMessage(handle.agent, {
        target: 'recoverable',
        content: [{ type: 'text', text: 'claimed by recovery' }],
        delivery: 'wakeup',
        signal: SIGNAL,
      })
      let earlyStatus: string | undefined
      void receipt.then((result) => { earlyStatus = result.status })
      reconcile.release()
      await settled(() => { expect(followup).toHaveBeenCalledTimes(1) })
      // The send's own dispatch attempt follows its flush within the same
      // microtask chain, so one macrotask later it has joined the delivery
      // in progress rather than settling on its own.
      queued.release()
      await queued.flushed
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      expect(earlyStatus).toBeUndefined()
      releaseDelivery()
      expect((await receipt).status).toBe('accepted')
      expect(followup).toHaveBeenCalledTimes(1)
      await settled(() => { expect(durable(handle.agent).pendingMessages).toEqual([]) })
      await settled(() => { expect(second.ctx.agents.get(childId)).toBeUndefined() })

      await handle.dispose()
      await second.dispose()
    })

    it('reconciles a provisioning child whose initial prompt is durably pending', {
      timeout: PERSISTENCE_TEST_TIMEOUT_MS,
    }, async () => {
      const storageRoot = mkdtempSync(join(tmpdir(), `arx-team-pending-${backend.name.toLowerCase()}-`))
      roots.push(storageRoot)
      const rootId = SessionId(`${backend.name.toLowerCase()}-pending-root`)
      const childId = SessionId(`${backend.name.toLowerCase()}-pending-child`)
      const first = await stack(backend, storageRoot, [])
      const root = first.ctx.agentLoop.create(rootId, { provider: 'mock', model: 'mock' })
      await Promise.resolve()
      await Promise.resolve()
      root.session.append('team/member', {
        version: 1,
        teamId: TeamId(root.id),
        member: provisioning(childId, 'pending-worker'),
      })
      const initial = createUserMessage({
        content: [{ type: 'text', text: 'durably pending initial task' }],
        source: { kind: 'user' },
      })
      const child = persistedChild(first.ctx, rootId, childId, initial)
      await Promise.all([
        first.ctx.sessions.flush(root.session),
        first.ctx.sessions.flush(child),
      ])
      await first.dispose()

      const second = await stack(backend, storageRoot, [])
      const rootHandle = await second.ctx.agents.resume({
        resumeSessionId: rootId,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      await settled(() => {
        expect(durable(rootHandle.agent).members[0]?.phase).toBe('active')
      })
      expect(second.adapter.requests).toEqual([])
      const stored = await second.ctx.sessionPersistence.inspect(childId)
      expect(stored.events.some(event => event.type === 'agent/inbox/spliced'
        && event.data.inserted.some(message => message.id === initial.id))).toBe(true)

      await rootHandle.dispose()
      await second.dispose()
    })

    it('replays queued-minus-delivered mail in FIFO order without waking for quiet mail', {
      timeout: PERSISTENCE_TEST_TIMEOUT_MS,
    }, async () => {
      const storageRoot = mkdtempSync(join(tmpdir(), `arx-team-mail-${backend.name.toLowerCase()}-`))
      roots.push(storageRoot)
      const rootId = SessionId(`${backend.name.toLowerCase()}-mail-root`)

      const first = await stack(backend, storageRoot, [textResponse('initial teammate answer')])
      const firstLead = first.ctx.agentLoop.create(rootId, { provider: 'mock', model: 'mock' })
      const started = await first.ctx.agentTeams.spawnTeammate(firstLead, {
        name: 'mail-worker',
        description: 'mail recovery worker',
        prompt: [{ type: 'text', text: 'finish before restart' }],
        context: 'fresh',
        provider: 'spawn',
        signal: SIGNAL,
      })
      await settled(() => { expect(first.ctx.agents.get(started.member.id)).toBeUndefined() })
      const quiet = await first.ctx.agentTeams.sendMessage(firstLead, {
        target: 'mail-worker',
        content: [{ type: 'text', text: 'durable quiet context' }],
        delivery: 'quiet',
        signal: SIGNAL,
      })
      expect(quiet.status).toBe('queued')
      expect(durable(firstLead).pendingMessages.map(message => message.id)).toEqual([quiet.messageId])
      await first.dispose()

      const second = await stack(backend, storageRoot, [textResponse('resumed teammate answer')])
      const rootHandle = await second.ctx.agents.resume({
        resumeSessionId: rootId,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      await settled(() => {
        expect(durable(rootHandle.agent).pendingMessages.map(message => message.id))
          .toEqual([quiet.messageId])
      })
      expect(second.ctx.agents.get(started.member.id)).toBeUndefined()

      const waking = await second.ctx.agentTeams.sendMessage(rootHandle.agent, {
        target: 'mail-worker',
        content: [{ type: 'text', text: 'resume after restart' }],
        delivery: 'wakeup',
        signal: SIGNAL,
      })
      expect(waking.status).toBe('accepted')
      await settled(() => { expect(second.ctx.agents.get(started.member.id)).toBeUndefined() })
      await settled(() => { expect(durable(rootHandle.agent).pendingMessages).toEqual([]) })

      const child = await second.ctx.sessionPersistence.inspect(started.member.id)
      const peerIds = child.events.flatMap(event => event.type === 'user/message'
        && event.data.source.kind === 'team-message'
        ? [event.data.source.messageId]
        : [])
      expect(peerIds).toEqual([quiet.messageId, waking.messageId])

      await rootHandle.dispose()
      await second.dispose()
    })

    it('acknowledges target-recorded mail after restart without delivering it twice', {
      timeout: PERSISTENCE_TEST_TIMEOUT_MS,
    }, async () => {
      const storageRoot = mkdtempSync(join(tmpdir(), `arx-team-dedup-${backend.name.toLowerCase()}-`))
      roots.push(storageRoot)
      const rootId = SessionId(`${backend.name.toLowerCase()}-dedup-root`)
      const messageId = TeamMessageId(`${backend.name.toLowerCase()}-recorded-message`)

      const first = await stack(backend, storageRoot, [textResponse('initial teammate answer')])
      const firstLead = first.ctx.agentLoop.create(rootId, { provider: 'mock', model: 'mock' })
      const started = await first.ctx.agentTeams.spawnTeammate(firstLead, {
        name: 'dedup-worker',
        description: 'mail deduplication worker',
        prompt: [{ type: 'text', text: 'finish before the crash window' }],
        context: 'fresh',
        provider: 'spawn',
        signal: SIGNAL,
      })
      await settled(() => { expect(first.ctx.agents.get(started.member.id)).toBeUndefined() })

      const targetHandle = await first.ctx.agents.resume({
        resumeSessionId: started.member.id,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      targetHandle.agent.session.append('user/message', createUserMessage({
        content: [
          { type: 'text', text: `Team message ${messageId} from lead:` },
          { type: 'text', text: 'already recorded before acknowledgement' },
        ],
        source: {
          kind: 'team-message',
          teamId: TeamId(rootId),
          messageId,
          senderId: rootId,
          senderName: 'lead',
        },
      }), { surfaceOp: 'append' })
      await first.ctx.sessions.flush(targetHandle.agent.session)
      // Let the pre-queue acknowledgement observer prove there is no mailbox
      // row yet before authoring the simulated crash prefix below.
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      await targetHandle.dispose()

      const queued: TeamMessageSnapshot = {
        id: messageId,
        senderId: rootId,
        senderName: 'lead',
        targetId: started.member.id,
        delivery: 'wakeup',
        content: [{ type: 'text', text: 'already recorded before acknowledgement' }],
      }
      firstLead.session.append('team/message/queued', {
        version: 1,
        teamId: TeamId(rootId),
        message: queued,
      })
      await first.ctx.sessions.flush(firstLead.session)
      expect(durable(firstLead).pendingMessages.map(message => message.id)).toEqual([messageId])
      await first.dispose()

      const second = await stack(backend, storageRoot, [])
      const rootHandle = await second.ctx.agents.resume({
        resumeSessionId: rootId,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      await settled(() => { expect(durable(rootHandle.agent).pendingMessages).toEqual([]) })
      expect(second.ctx.agents.get(started.member.id)).toBeUndefined()
      expect(second.adapter.requests).toEqual([])

      const child = await second.ctx.sessionPersistence.inspect(started.member.id)
      const occurrences = child.events.filter(event => event.type === 'user/message'
        && event.data.source.kind === 'team-message'
        && event.data.source.messageId === messageId)
      expect(occurrences).toHaveLength(1)

      await rootHandle.dispose()
      await second.dispose()
    })

    it('acknowledges durably pending target mail without cold-resume duplication', {
      timeout: PERSISTENCE_TEST_TIMEOUT_MS,
    }, async () => {
      const storageRoot = mkdtempSync(join(tmpdir(), `arx-team-inbox-${backend.name.toLowerCase()}-`))
      roots.push(storageRoot)
      const rootId = SessionId(`${backend.name.toLowerCase()}-inbox-root`)
      const childId = SessionId(`${backend.name.toLowerCase()}-inbox-child`)
      const messageId = TeamMessageId(`${backend.name.toLowerCase()}-pending-team-message`)
      const first = await stack(backend, storageRoot, [])
      const root = first.ctx.agentLoop.create(rootId, { provider: 'mock', model: 'mock' })
      await Promise.resolve()
      await Promise.resolve()
      const provisioned = provisioning(childId, 'pending-mail-worker')
      const active: TeamMemberSnapshot = {
        ...provisioned,
        phase: 'active',
      }
      const queued: TeamMessageSnapshot = {
        id: messageId,
        senderId: rootId,
        senderName: 'lead',
        targetId: childId,
        delivery: 'wakeup',
        content: [{ type: 'text', text: 'already durable in target inbox' }],
      }
      root.session.append('team/member', {
        version: 1,
        teamId: TeamId(root.id),
        member: provisioned,
      })
      root.session.append('team/member', {
        version: 1,
        teamId: TeamId(root.id),
        member: active,
      })
      root.session.append('team/message/queued', {
        version: 1,
        teamId: TeamId(root.id),
        message: queued,
      })
      const pending = createUserMessage({
        content: [{ type: 'text', text: 'already durable in target inbox' }],
        source: {
          kind: 'team-message',
          teamId: TeamId(rootId),
          messageId,
          senderId: rootId,
          senderName: 'lead',
        },
      })
      const child = persistedChild(first.ctx, rootId, childId, pending)
      await Promise.all([
        first.ctx.sessions.flush(root.session),
        first.ctx.sessions.flush(child),
      ])
      await first.dispose()

      const second = await stack(backend, storageRoot, [])
      const rootHandle = await second.ctx.agents.resume({
        resumeSessionId: rootId,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      await settled(() => {
        expect(durable(rootHandle.agent).pendingMessages).toEqual([])
      })
      expect(second.adapter.requests).toEqual([])
      expect(second.ctx.agents.get(childId)).toBeUndefined()
      const stored = await second.ctx.sessionPersistence.inspect(childId)
      const pendingCopies = stored.events.flatMap(event => event.type === 'agent/inbox/spliced'
        ? event.data.inserted.filter(message => message.source.kind === 'team-message'
          && message.source.messageId === messageId)
        : [])
      expect(pendingCopies).toHaveLength(1)

      await rootHandle.dispose()
      await second.dispose()
    })
  })
}
