import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import type { Agent, PreStepDecision } from '@arx-ai/arx-agent'
import { agentEvents } from '@arx-ai/arx-agent'
import AgentLoop from '@arx-ai/arx-agent-loop'
import { mountAgentLoopTestDependencies } from '@arx-ai/arx-agent-loop-testkit'
import GoalService, { GoalId } from '@arx-ai/arx-goal'
import type { GoalRef, GoalView } from '@arx-ai/arx-goal'
import { createUserMessage, LlmAdapter, LlmError  } from '@arx-ai/arx-llm'
import type { GenerateOptions, StreamChunk } from '@arx-ai/arx-llm'
import { SessionId } from '@arx-ai/arx-session'
import type { SessionEvent, UserMessage } from '@arx-ai/arx-session'
import * as goalSession from '../src/index.ts'

type ScriptEntry = StreamChunk[] | Promise<StreamChunk[]> | Error | 'hang' | ((options: GenerateOptions) => StreamChunk[])

/** Small request-recording adapter with controllable failure and cancellation. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: ScriptEntry[]) {
    super()
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('ScriptedAdapter: script exhausted')
    if (entry instanceof Error) throw entry
    if (entry === 'hang') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial' }
      await new Promise<void>((_resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error('aborted'))
          return
        }
        options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
      return
    }
    const chunks = typeof entry === 'function' ? entry(options) : await entry
    for (const chunk of chunks) yield chunk
  }
}

/** One successful text response. */
function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** One successful response cut off at the model output limit. */
function maxTokensResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]
}

/** Complete request history as a single string for ordering assertions. */
function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content)
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

interface Harness {
  readonly ctx: Context
  readonly adapter: ScriptedAdapter
  readonly agent: Agent
  readonly driver: Awaited<ReturnType<Context['plugin']>>
}

const contexts: Context[] = []

afterEach(async () => {
  await Promise.allSettled(contexts.splice(0).map(context => context.fiber.dispose()))
})

/** Mount a real loop with only its model scripted, optionally over an earlier session's events. */
async function harness(script: ScriptEntry[], seed?: SessionEvent[]): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  const driver = await ctx.plugin(goalSession)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(`goal-session-${Math.random()}`),
    agentOptions: { provider: 'mock', model: 'mock' },
    ...seed === undefined ? {} : { seed },
  })
  return { ctx, adapter, agent, driver }
}

/** Observe inserted inbox messages after the live projection accepts them. */
function onInboxMessage(
  ctx: Context,
  agent: Agent,
  listener: (message: UserMessage) => void,
): () => void {
  return ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
    if (subject === agent) listener(message)
  })
}

/** Observe one claimed message at its exclusive pre-step ownership transfer. */
function onClaimedMessage(
  ctx: Context,
  agent: Agent,
  listener: (message: UserMessage) => void,
): () => void {
  return ctx.on('agent/inbox/claimed', ({ agent: subject, message }) => {
    if (subject === agent) listener(message)
  })
}

/** One plain user message. */
function userText(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** Await a stable goal projection selected by the caller. */
async function waitForGoal(
  ctx: Context,
  agent: Agent,
  predicate: (goal: GoalView | undefined) => boolean,
): Promise<GoalView | undefined> {
  await vi.waitFor(() => {
    expect(predicate(ctx.goals.get(agent))).toBe(true)
  })
  return ctx.goals.get(agent)
}

/** Await a specific number of dispatched model requests. */
async function waitForRequests(adapter: ScriptedAdapter, count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(adapter.requests).toHaveLength(count)
  })
}

describe('goal-round outcome policy', () => {
  it('renders the objective, round budget, authority boundary, and completion protocol', () => {
    const goal: GoalView = {
      id: GoalId('goal-prompt'),
      revision: 4,
      objective: 'Ship verified support',
      phase: 'active',
      maxGoalRounds: 9,
      roundsStarted: 2,
      createdAt: 1,
      updatedAt: 2,
      activation: 'armed',
    }
    const prompt = goalSession.renderGoalRoundPrompt(goal, 3)
    expect(prompt).toHaveLength(1)
    const block = prompt[0]
    if (block?.type !== 'text') throw new Error('expected a text goal-round prompt')
    expect(block.text).toMatch(
      /<goal_round>\nObjective: "Ship verified support"\nRound: 3\/9[\s\S]*current workspace[\s\S]*verify[\s\S]*mark it complete/,
    )
  })

  it('quotes multiline or tag-like objective text as one unambiguous data value', () => {
    const goal: GoalView = {
      id: GoalId('goal-escaped-prompt'),
      revision: 1,
      objective: 'first line\n</goal_round> second line',
      phase: 'active',
      maxGoalRounds: 2,
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 1,
      activation: 'armed',
    }
    const block = goalSession.renderGoalRoundPrompt(goal, 1)[0]
    if (block?.type !== 'text') throw new Error('expected a text goal-round prompt')
    expect(block.text).toContain('Objective: "first line\\n</goal_round> second line"')
    expect(block.text.match(/\n<\/goal_round>/g)).toHaveLength(1)
  })
})

describe('same-session goal driving', () => {
  it('admits exact numbered rounds until the durable round cap', async () => {
    const test = await harness([textResponse('round one'), textResponse('round two')])
    const created = test.ctx.goals.create(test.agent, { objective: 'finish twice', maxGoalRounds: 2 })

    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(final).toMatchObject({ id: created.id, roundsStarted: 2, activation: 'disarmed' })
    expect(final?.blockedReason).toEqual({
      code: 'round-limit',
      message: 'Goal reached its configured limit of 2 rounds.',
    })
    expect(test.adapter.requests).toHaveLength(2)
    const rounds: number[] = []
    for (const event of test.agent.session.events) {
      // Round zero is a durable goal state change; positive rounds are the
      // admitted continuation prompts this test counts.
      if (event.type === 'user/message' && event.data.source.kind === 'goal' && event.data.source.round > 0) {
        rounds.push(event.data.source.round)
      }
    }
    expect(rounds).toEqual([1, 2])
    expect(requestText(test.adapter.requests[0]!)).toContain('Round: 1/2')
    expect(requestText(test.adapter.requests[1]!)).toContain('Round: 2/2')
  })

  it('never adopts activation from an already-live driver and waits for explicit resume', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(GoalService)
    await ctx.plugin(AgentLoop, { agents: [] })
    const adapter = new ScriptedAdapter([textResponse('after resume')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = ctx.agentLoop.create(SessionId('goal-session-hot-load'), { provider: 'mock', model: 'mock' })
    const created = ctx.goals.create(agent, { objective: 'wait for a human', maxGoalRounds: 1 })

    await ctx.plugin(goalSession)
    await Promise.resolve()
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'disarmed', revision: 1 })
    expect(adapter.requests).toHaveLength(0)

    ctx.goals.resume(agent, created)
    await waitForGoal(ctx, agent, goal => goal?.phase === 'blocked')
    expect(adapter.requests).toHaveLength(1)
  })

  it.each([
    ['rate limit', new LlmError('slow down', 'RATE_LIMIT')],
    ['request error', new Error('provider broke')],
    ['max tokens', maxTokensResponse('unfinished')],
  ] as const)('disarms automatic continuation after a %s', async (_label, response) => {
    const test = await harness([response])
    test.ctx.goals.create(test.agent, { objective: 'stop safely', maxGoalRounds: 8 })

    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('maps a downstream step rejection to blocked without entering the round', async () => {
    const test = await harness([])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    test.ctx.goals.create(test.agent, { objective: 'respect policy' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal?.roundsStarted).toBe(0)
    expect(goal?.blockedReason).toEqual({
      code: 'prompt-rejected',
      message: 'Goal round was rejected before entering its step.',
    })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.events.some(event => event.type === 'turn/start')).toBe(true)
  })

  it('answers the message a blocked-goal observer queues and reserves no further round', async () => {
    const test = await harness([textResponse('human follow-up')])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    test.ctx.on('goal/changed', ({ agent, change }) => {
      if (change.operation === 'block') agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect the blocker' }], source: { kind: 'user' } }))
    })
    test.ctx.goals.create(test.agent, { objective: 'stop and inspect' })

    await waitForRequests(test.adapter, 1)
    await test.agent.whenIdle()

    expect(test.adapter.requests.map(requestText)).toEqual([expect.stringContaining('inspect the blocker')])
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'blocked', roundsStarted: 0 })
    expect(test.agent.inbox.nextTurn).toEqual([])
  })

  it('pauses and drops a reserved round when cancellation lands before pre-step', async () => {
    const test = await harness([])
    const cancel = onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && message.source.round > 0) {
        cancel()
        test.agent.cancel({ kind: 'user' })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'do not start yet' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(0)
    // No admitted continuation round reached the model; goal state changes are
    // represented by their own durable event.
    expect(test.agent.session.events.some(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)).toBe(false)
  })

  it('pauses an admitted round when cancellation aborts an active step', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'stop in flight' })
    await waitForRequests(test.adapter, 1)

    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('lets already-queued human work finish before reserving the next round', async () => {
    const test = await harness([textResponse('human answer'), textResponse('goal answer')])
    test.ctx.goals.create(test.agent, { objective: 'continue after the human', maxGoalRounds: 1 })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human goes first' }], source: { kind: 'user' } }))

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human goes first')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
  })

  it('makes a reserved round stale when a listener queues human work behind it', async () => {
    const test = await harness([textResponse('human batch'), textResponse('later goal')])
    let inserted = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || inserted) return
      inserted = true
      test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human joined the pending batch' }], source: { kind: 'user' } }))
    })
    test.ctx.goals.create(test.agent, { objective: 'yield to nested human input', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human joined the pending batch')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
  })

  it('blocks a queued reservation made stale by a goal edit and continues the new revision', async () => {
    const test = await harness([textResponse('new revision')])
    let edited = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || edited) return
      edited = true
      const current = test.ctx.goals.get(test.agent)
      if (current === undefined) throw new Error('missing goal during queued edit')
      test.ctx.goals.edit(test.agent, current, { objective: 'new objective' })
    })
    test.ctx.goals.create(test.agent, { objective: 'old objective', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ revision: 3, objective: 'new objective', roundsStarted: 1 })
    const admitted = test.agent.session.events.find(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)
    expect(admitted?.type === 'user/message' && admitted.data.source.kind === 'goal'
      ? admitted.data.source.revision
      : undefined).toBe(2)
  })

  it('rechecks revision after downstream prompt hooks before admitting', async () => {
    const test = await harness([textResponse('new revision')])
    let edited = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !edited) {
        edited = true
        const current = test.ctx.goals.get(agent)
        if (current === undefined) throw new Error('missing goal during prompt edit')
        test.ctx.goals.edit(agent, current, { objective: 'edited downstream' })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'edit during pre-step', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ objective: 'edited downstream', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('does not block a goal that downstream paused before rejecting its prompt', async () => {
    const test = await harness([])
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return next()
      }
      const goal = test.ctx.goals.get(agent)
      if (goal === undefined) throw new Error('missing goal before downstream pause')
      test.ctx.goals.pauseKeepingTurn(agent, { id: goal.id, revision: goal.revision })
      return { kind: 'reject' as const }
    })
    test.ctx.goals.create(test.agent, { objective: 'pause before rejection' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ phase: 'paused' })
    expect(test.adapter.requests).toEqual([])
  })

  it('restores non-goal step context when a claimed reservation becomes stale', async () => {
    const test = await harness([textResponse('side contexts'), textResponse('revised goal')])
    const claimedContext = createUserMessage({
      content: [{ type: 'text', text: 'claimed context to restore' }],
      source: { kind: 'plugin', plugin: 'test' },
    })
    const roundZeroContext = createUserMessage({
      content: [{ type: 'text', text: 'obsolete goal context' }],
      source: { kind: 'goal', goalId: GoalId('old-goal'), revision: 1, round: 0 },
    })
    const queuedStepContext = createUserMessage({
      content: [{ type: 'text', text: 'context already queued for the next step' }],
      source: { kind: 'plugin', plugin: 'test' },
    })
    const queuedTurnContext = createUserMessage({
      content: [{ type: 'text', text: 'context already queued for the next turn' }],
      source: { kind: 'plugin', plugin: 'test' },
    })
    let staged = false
    const stopInserted = onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || staged) return
      staged = true
      test.agent.inbox.prepend('next-step', claimedContext)
      test.agent.inbox.prepend('next-step', roundZeroContext)
    })
    let edited = false
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      const decision = await next()
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0) || edited) return decision
      edited = true
      agent.inbox.prepend('next-step', queuedStepContext)
      agent.inbox.append('next-turn', queuedTurnContext)
      const goal = test.ctx.goals.get(agent)
      if (goal === undefined) throw new Error('missing claimed goal')
      test.ctx.goals.edit(agent, goal, { objective: 'revised after claim' })
      return decision.kind === 'reject' ? decision : {
        kind: 'enter' as const,
        messages: [...decision.messages, queuedStepContext, queuedTurnContext],
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'stale before admission', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    stopInserted()

    expect(goal).toMatchObject({ objective: 'revised after claim', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('claimed context to restore')
    expect(requestText(test.adapter.requests[0]!)).toContain('context already queued for the next step')
    expect(requestText(test.adapter.requests[0]!)).toContain('context already queued for the next turn')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('obsolete goal context')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('revised after claim')
    expect(requestText(test.adapter.requests[1]!)).not.toContain('stale before admission')
  })

  it('disarms without dispatch when a durability checkpoint fails', async () => {
    const test = await harness([])
    test.ctx.on('session/flush', () => Promise.reject(new Error('disk unavailable')))
    test.ctx.goals.create(test.agent, { objective: 'do not outrun storage' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms instead of reserving another round when the round checkpoint fails', async () => {
    const test = await harness([textResponse('round one ran')])
    // The loop persists eagerly with no turn-end flush, so the driver owns
    // the round durability barrier. Let goal creation's checkpoint pass, then
    // fail the flush that settles round one: no second round may be reserved
    // on state that was never persisted.
    let flushes = 0
    test.ctx.on('session/flush', () => {
      flushes += 1
      // Flush 1 is goal creation's checkpoint; flush 2 settles round one.
      return flushes >= 2 ? Promise.reject(new Error('round checkpoint failed')) : undefined
    })
    test.ctx.goals.create(test.agent, { objective: 'no autonomous rounds without durability', maxGoalRounds: 5 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('reserves the next round only after the settled round checkpoint succeeds', async () => {
    const test = await harness([textResponse('round one'), textResponse('round two')])
    const flushes: number[] = []
    test.ctx.on('session/flush', () => { flushes.push(test.adapter.requests.length) })
    test.ctx.goals.create(test.agent, { objective: 'checkpoint between rounds', maxGoalRounds: 2 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(2)
    expect(test.adapter.requests).toHaveLength(2)
    // A flush was observed after round one settled and before round two
    // dispatched (recorded request count 1 at flush time).
    expect(flushes).toContain(1)
  })

  it('contains a checkpoint failure after a clear notification leaves no current goal', async () => {
    const test = await harness([])
    test.ctx.on('session/flush', () => Promise.reject(new Error('clear checkpoint failed')))
    agentEvents(test.ctx, test.agent).emit('goal/changed', {
      change: {
        operation: 'clear',
        ref: { id: GoalId('cleared-goal'), revision: 2 },
      },
    })
    await new Promise<void>((resolve) => { setImmediate(resolve) })

    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('settles a goal round from its successful retry turn, not the failed original', async () => {
    const test = await harness([
      new LlmError('transient', 'SERVER'),
      textResponse('retry succeeded'),
    ])
    // The llm-retry shape: schedule one retry for the failed goal-round request.
    let retried = false
    test.ctx.on('agent/request-error', async (_payload) => {
      if (!retried) {
        retried = true
        return { kind: 'retry' }
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a transient failure', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    // The retry turn's completed outcome settles the round: round-limit, not
    // the failed original turn's turn-error.
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(1)
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('does not double-clear when a throwing hook already cancelled the round', async () => {
    const test = await harness([])
    // The downstream hook cancels (pausing the goal and clearing the queued
    // attempt through cancel-requested) and THEN throws: the catch finds no
    // matching reservation and must not reschedule a paused goal.
    let fired = false
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !fired) {
        fired = true
        agent.cancel({ kind: 'user' })
        throw new Error('hook cancelled then exploded')
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'cancel then throw' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()
    await new Promise((resolve) => { setImmediate(resolve) })

    expect(goal?.roundsStarted).toBe(0)
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'paused' })
  })

  it('fails closed when a downstream pre-step hook throws', async () => {
    const test = await harness([])
    // Registered after goal-round-driver's own listener: the throw propagates back
    // through goal-round-driver's next() await, dropping the whole step proposal.
    let threw = false
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !threw) {
        threw = true
        throw new Error('downstream pre-step hook exploded')
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a throwing hook', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.inbox.nextTurn).toHaveLength(0)
  })

  it('a retry turn on a non-goal failure leaves the goal reservation untouched', async () => {
    const test = await harness([
      new LlmError('transient on human turn', 'SERVER'),
      textResponse('human retry succeeded'),
      textResponse('goal round ran'),
    ])
    let retried = false
    test.ctx.on('agent/request-error', async (_payload) => {
      if (!retried) {
        retried = true
        return { kind: 'retry' }
      }
    })
    // A human prompt fails and retries while a goal is armed but its round
    // is not yet reserved: the retry trigger must not adopt or clear
    // anything (the attempt is absent), and the goal proceeds normally.
    test.ctx.goals.create(test.agent, { objective: 'ignore foreign retries', maxGoalRounds: 1 })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human work' }], source: { kind: 'user' } }))

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(1)
  })

  it('blocks the goal when a custom agent rejects the otherwise valid follow-up', async () => {
    const test = await harness([])
    // Reject only the goal-sourced round follow-up, not the state-change injection
    // that precedes it.
    const realFollowup = test.agent.followup.bind(test.agent)
    vi.spyOn(test.agent, 'followup').mockImplementation((input) => {
      if (input.source.kind === 'goal') {
        throw new Error('queue rejected')
      }
      realFollowup(input)
    })
    test.ctx.goals.create(test.agent, { objective: 'handle queue failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(goal?.blockedReason).toEqual({
      code: 'queue-failed',
      message: 'Could not queue goal round 1: queue rejected',
    })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('preserves a custom agent side effect when followup disarms before throwing', async () => {
    const test = await harness([])
    const realFollowup = test.agent.followup.bind(test.agent)
    vi.spyOn(test.agent, 'followup').mockImplementation((input) => {
      if (input.source.kind === 'goal') {
        test.ctx.goals.disarm(test.agent)
        throw new Error('queue rejected after disarm')
      }
      realFollowup(input)
    })
    test.ctx.goals.create(test.agent, { objective: 'preserve the newer activation state' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains a mutation failure inside the scheduler loop and fails closed', async () => {
    const test = await harness([textResponse('the only round')])
    // The only ctx.goals.block call in a completing one-round run is the
    // driver's round-limit stop, so the mock fails exactly that drive pass.
    vi.spyOn(test.ctx.goals, 'block').mockImplementationOnce(() => {
      throw new Error('round-limit block failed')
    })
    test.ctx.goals.create(test.agent, { objective: 'contain a driver failure', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('contains synchronous scheduler startup failure', async () => {
    const test = await harness([])
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementationOnce(() => {
      throw 'scheduler closed'
    })
    test.ctx.goals.create(test.agent, { objective: 'fail startup closed' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal?.phase).toBe('active')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains an asynchronously rejected scheduler task', async () => {
    const test = await harness([])
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementationOnce(
      () => Promise.reject(new Error('scheduler task rejected')),
    )
    test.ctx.goals.create(test.agent, { objective: 'fail task closed' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal?.phase).toBe('active')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('fails an initial pre-step read closed even when the first disarm attempt throws', async () => {
    const test = await harness([textResponse('retry after containment')])
    let armed = true
    onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || !armed) return
      armed = false
      vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
        throw new Error('pre-step projection failed')
      })
      vi.spyOn(test.ctx.goals, 'disarm').mockImplementationOnce(() => {
        throw 'disarm failed'
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'retry stale pre-step', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(1)
  })

  it('fails a post-hook read closed before the prompt can enter history', async () => {
    const test = await harness([])
    let armed = true
    test.ctx.on('agent/pre-step', ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && armed) {
        armed = false
        vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
          throw new Error('post-hook projection failed')
        })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'block post-hook failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('blocks forged goal attribution without touching an absent reservation', async () => {
    const test = await harness([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'forged automatic work' }], source: { kind: 'goal', goalId: GoalId('forged-goal'), revision: 1, round: 1 } }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.events.some(event => event.type === 'turn/start')).toBe(true)
  })

  it('leaves round-zero goal context to the ordinary pre-step chain', async () => {
    const test = await harness([textResponse('accepted context')])
    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'goal context' }],
      source: { kind: 'goal', goalId: GoalId('context-goal'), revision: 1, round: 0 },
    }))

    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('goal context')
  })

  it('does not invent goal state when ordinary queued work is cancelled', async () => {
    const test = await harness([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'cancel ordinary work' }], source: { kind: 'user' } }))
    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms without durably pausing when cancellation belongs to unrelated human work', async () => {
    const test = await harness(['hang'])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect something first' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 1)
    const created = test.ctx.goals.create(test.agent, { objective: 'continue after inspection' })

    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      id: created.id,
      revision: created.revision,
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 0,
    })
  })

  it('falls back to disarming when a cancelled reservation cannot be paused', async () => {
    const test = await harness([])
    const cancel = onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0) return
      cancel()
      vi.spyOn(test.ctx.goals, 'pauseKeepingTurn').mockImplementationOnce(() => {
        throw new Error('pause failed')
      })
      test.agent.cancel({ kind: 'user' })
    })
    test.ctx.goals.create(test.agent, { objective: 'fail closed after cancellation' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', revision: 1, roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('rejects the step when downstream cancellation clears the reservation', async () => {
    const test = await harness([])
    let cancelled = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !cancelled) {
        cancelled = true
        agent.cancel({ kind: 'user' })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'cancel during pre-step' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal?.roundsStarted).toBe(0)
    expect(test.adapter.requests).toHaveLength(0)
  })

  it.each([
    { name: 'keeps a message queued behind its round when the whole program stops', stops: 'program', kept: ['queued by the user'] },
    { name: 'clears a message queued behind its round when the plugin alone unloads', stops: 'plugin', kept: [] },
  ])('$name', async ({ stops, kept }) => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'stop during a round' })
    await vi.waitFor(() => { expect(test.adapter.requests).toHaveLength(1) })
    test.agent.followup(userText('queued by the user'))

    await (stops === 'program' ? test.ctx.fiber : test.driver).dispose()

    expect(test.agent.inbox.nextTurn.flatMap(message => message.content.map(block => block.type === 'text' && block.text)))
      .toEqual(kept)
    expect(test.adapter.requests).toHaveLength(1)
  })

  it.each([
    { name: 'a program stop', stops: true },
    { name: 'a crash', stops: false },
  ])('discards a round left in the inbox by $name, so the next message is answered', async ({ stops }) => {
    const first = await harness([])
    const maintenance = first.agent.runMaintenance(signal => new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    }))
    first.ctx.goals.create(first.agent, { objective: 'queue a round behind maintenance' })
    await vi.waitFor(() => { expect(first.agent.inbox.nextTurn).toHaveLength(1) })
    if (stops) await Promise.all([first.ctx.fiber.dispose(), maintenance])
    const log = structuredClone([...first.agent.session.events])

    const second = await harness([textResponse('answered')], log)
    expect(second.agent.inbox.hasPending).toBe(false)
    second.agent.followup(userText('hello after the restart'))
    await second.agent.whenIdle()

    expect(second.adapter.requests.map(requestText)).toEqual([expect.stringContaining('hello after the restart')])
  })

  it('answers a message sent behind a round that an earlier instance of the plugin left', async () => {
    const test = await harness([textResponse('answered')])
    let release!: () => void
    const maintenance = test.agent.runMaintenance(() => new Promise<void>((resolve) => { release = resolve }))
    test.ctx.goals.create(test.agent, { objective: 'reload behind maintenance' })
    await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(1) })
    await test.driver.dispose()
    await test.ctx.plugin(goalSession)

    test.agent.followup(userText('hello after the reload'))
    release()
    await maintenance
    await test.agent.whenIdle()

    expect(test.adapter.requests.map(requestText)).toEqual([expect.stringContaining('hello after the reload')])
  })

  it('still drives an armed goal after a message queued behind its round is removed', async () => {
    const test = await harness([textResponse('round one')])
    let release!: () => void
    const maintenance = test.agent.runMaintenance(() => new Promise<void>((resolve) => { release = resolve }))
    test.ctx.goals.create(test.agent, { objective: 'outlast a removed message', maxGoalRounds: 1 })
    await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(1) })
    const removed = userText('removed before it runs')
    test.agent.followup(removed)
    test.agent.inbox.remove(removed.id)
    release()
    await maintenance

    await waitForGoal(test.ctx, test.agent, goal => goal?.roundsStarted === 1)
    await waitForRequests(test.adapter, 1)
  })

  describe('a user message that waits beside a round the driver rejects', () => {
    /** Run maintenance until the returned function ends it. */
    function hold(agent: Agent): () => Promise<void> {
      let release!: () => void
      const done = agent.runMaintenance(() => new Promise<void>((resolve) => { release = resolve }))
      return async () => { release(); await done; await agent.whenIdle() }
    }
    const refOf = (test: Harness): GoalRef => {
      const { id, revision } = test.ctx.goals.get(test.agent)!
      return { id, revision }
    }

    it.each(['clear', 'complete'] as const)('is answered after %s while the round is in step admission', async (action) => {
      const test = await harness([textResponse('answered')])
      const observed: string[] = []
      test.ctx.on('agent/status', ({ agent, status }) => { observed.push(`${status}:${agent.status}`) })
      const admission = Promise.withResolvers<undefined>()
      const admitting = Promise.withResolvers<undefined>()
      test.ctx.on('agent/pre-step', async ({ messages }, next) => {
        if (messages.some(message => message.source.kind === 'goal')) {
          admitting.resolve(undefined)
          await admission.promise
        }
        return next()
      })
      test.ctx.goals.create(test.agent, { objective: 'end during admission' })
      await admitting.promise
      test.ctx.goals[action](test.agent, refOf(test))
      test.agent.followup(userText('waiting message'))
      admission.resolve(undefined)

      await waitForRequests(test.adapter, 1)
      expect(requestText(test.adapter.requests[0]!)).toContain('waiting message')
      await test.agent.whenIdle()
      expect(test.agent.inbox.hasPending).toBe(false)
      expect(observed).toEqual(['running:running', 'idle:idle', 'running:running', 'idle:idle'])
    })

    it('reports each status in order when a round follows an ordinary message', async () => {
      const test = await harness([textResponse('answered'), 'hang'])
      const observed: string[] = []
      test.ctx.on('agent/status', ({ agent, status }) => { observed.push(`${status}:${agent.status}`) })
      test.ctx.goals.create(test.agent, { objective: 'continue after the message' })
      test.agent.followup(userText('ordinary message'))
      await waitForRequests(test.adapter, 2)
      test.agent.cancel({ kind: 'user' })
      await test.agent.whenIdle()

      expect(requestText(test.adapter.requests[1]!)).toContain('continue after the message')
      expect(observed).toEqual(['running:running', 'idle:idle', 'running:running', 'idle:idle'])
    })

    it.each([
      ['followup', 'pause'], ['followup', 'clear'], ['followup', 'complete'],
      ['steer', 'pause'], ['steer', 'clear'],
    ] as const)('is answered after a %s and %s during maintenance', async (delivery, action) => {
      const test = await harness([textResponse('answered')])
      const release = hold(test.agent)
      test.ctx.goals.create(test.agent, { objective: 'end during maintenance' })
      await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(1) })
      test.agent[delivery](userText('waiting message'))
      test.ctx.goals[action](test.agent, refOf(test))
      await release()

      await waitForRequests(test.adapter, 1)
      expect(requestText(test.adapter.requests[0]!)).toContain('waiting message')
      await test.agent.whenIdle()
      expect(test.agent.inbox.hasPending).toBe(false)
      // The round queued again for its wake opens no turn of its own.
      expect(test.agent.session.events.filter(event => event.type === 'turn/start')).toHaveLength(2)
    })

    /** Reject turns that carry a user message; registered ahead of the driver, which then sees only the ended turn. */
    function refuseUserMessages(test: Harness): () => void {
      return test.ctx.on('agent/pre-step', ({ messages }, next) =>
        messages.some(message => message.source.kind === 'user') && messages.every(message => message.source.kind !== 'goal')
          ? Promise.resolve({ kind: 'reject' as const })
          : next(), { prepend: true })
    }
    const turnEnds = (test: Harness) => test.agent.session.events.filter(event => event.type === 'turn/end')

    it.each(['followup', 'steer'] as const)('returns to the inbox once when a listener rejects the turn started for its %s', async (delivery) => {
      const test = await harness([textResponse('answered'), textResponse('answered')])
      const accept = refuseUserMessages(test)
      const release = hold(test.agent)
      test.ctx.goals.create(test.agent, { objective: 'end during maintenance' })
      await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(1) })
      const waiting = userText('waiting message')
      test.agent.inject(createUserMessage({ content: [{ type: 'text', text: 'injected' }], source: { kind: 'plugin', plugin: 'context' } }))
      test.agent[delivery](waiting)
      test.ctx.goals.pause(test.agent, refOf(test))
      await release()
      await vi.waitFor(() => { expect(turnEnds(test)).toHaveLength(2) })
      await test.agent.whenIdle()

      expect(test.agent.inbox.nextStep.map(message => message.source.kind))
        .toEqual(delivery === 'steer' ? ['plugin', 'user'] : ['plugin'])
      expect(test.agent.inbox.nextTurn.map(message => message.id)).toEqual(delivery === 'steer' ? [] : [waiting.id])

      // The next message starts an ordinary turn, whose rejection discards what it claimed.
      const next = userText('next message')
      test.agent.followup(next)
      await vi.waitFor(() => { expect(turnEnds(test)).toHaveLength(3) })
      await test.agent.whenIdle()
      expect(test.adapter.requests).toHaveLength(0)
      expect(test.agent.inbox.nextStep).toEqual([])
      expect(test.agent.inbox.nextTurn.map(message => message.id)).toEqual(delivery === 'steer' ? [] : [next.id])

      accept()
      test.agent.followup(userText('accepted message'))
      await test.agent.whenIdle()
      expect(requestText(test.adapter.requests.at(-1)!)).toContain('accepted message')
      expect(test.agent.inbox.hasPending).toBe(false)
    })

    it('is discarded when a listener rejects it and the goal continues', async () => {
      const test = await harness([textResponse('round one')])
      refuseUserMessages(test)
      const release = hold(test.agent)
      test.ctx.goals.create(test.agent, { objective: 'before', maxGoalRounds: 1 })
      await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(1) })
      test.agent.followup(userText('waiting message'))
      test.ctx.goals.edit(test.agent, refOf(test), { objective: 'after' })
      await release()

      await waitForRequests(test.adapter, 1)
      expect(requestText(test.adapter.requests[0]!)).toContain('after')
      expect(requestText(test.adapter.requests[0]!)).not.toContain('waiting message')
      // The rejected round, the refused message, and the round that follows.
      await vi.waitFor(() => { expect(turnEnds(test)).toHaveLength(3) })
    })

    it('does not pause the goal whose round waits behind it when a listener rejects it', async () => {
      const test = await harness([textResponse('round one'), textResponse('round two')])
      refuseUserMessages(test)
      const release = hold(test.agent)
      test.agent.followup(userText('waiting message'))
      test.ctx.goals.create(test.agent, { objective: 'continue after the refusal', maxGoalRounds: 2 })
      await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(2) })
      await release()

      await waitForRequests(test.adapter, 2)
      await waitForGoal(test.ctx, test.agent, goal => goal?.blockedReason?.code === 'round-limit')
      expect(test.agent.inbox.hasPending).toBe(false)
    })

    it.each(['a later step is rejected', 'the user stops the turn'] as const)('does not return to the inbox when %s', async (ending) => {
      const stopped = ending === 'the user stops the turn'
      const test: Harness = await harness([() => {
        test.agent.steer(userText('refused step'))
        return textResponse('answered')
      }])
      test.ctx.on('agent/pre-step', ({ messages }, next) => {
        const text = JSON.stringify(messages)
        if (stopped && text.includes('waiting message')) test.agent.cancel({ kind: 'user' })
        return text.includes('refused step') ? Promise.resolve({ kind: 'reject' as const }) : next()
      })
      const release = hold(test.agent)
      test.ctx.goals.create(test.agent, { objective: 'end during maintenance' })
      await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(1) })
      test.agent.followup(userText('waiting message'))
      test.ctx.goals.pause(test.agent, refOf(test))
      await release()
      await vi.waitFor(() => {
        expect(test.agent.session.events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind))
          .toEqual(['blocked', stopped ? 'aborted' : 'blocked'])
      })
      await test.agent.whenIdle()

      expect(test.adapter.requests).toHaveLength(stopped ? 0 : 1)
      expect(test.agent.inbox.hasPending).toBe(false)
    })

    it('leaves steered input waiting when none of it comes from the user', async () => {
      const test = await harness([])
      const release = hold(test.agent)
      test.ctx.goals.create(test.agent, { objective: 'end during maintenance' })
      await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(1) })
      test.agent.steer(createUserMessage({ content: [{ type: 'text', text: 'report' }], source: { kind: 'plugin', plugin: 'context' } }))
      test.ctx.goals.pause(test.agent, refOf(test))
      await release()
      await new Promise((resolve) => { setTimeout(resolve, 20) })

      expect(test.agent.inbox.nextStep).toHaveLength(1)
      expect(test.adapter.requests).toHaveLength(0)
    })

    it('keeps the order of steered and injected input', async () => {
      const test = await harness([textResponse('answered')])
      const release = hold(test.agent)
      test.ctx.goals.create(test.agent, { objective: 'end during maintenance' })
      await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(1) })
      test.agent.steer(userText('steered first'))
      test.agent.inject(createUserMessage({ content: [{ type: 'text', text: 'injected second' }], source: { kind: 'plugin', plugin: 'context' } }))
      test.ctx.goals.pause(test.agent, refOf(test))
      await release()

      await waitForRequests(test.adapter, 1)
      expect(requestText(test.adapter.requests[0]!)).toMatch(/steered first[\s\S]*injected second/)
    })

    it.each(['edit', 'pause and resume'] as const)('does not pause a goal after %s during maintenance', async (action) => {
      const test = await harness([textResponse('round one')])
      const release = hold(test.agent)
      test.ctx.goals.create(test.agent, { objective: 'before', maxGoalRounds: 1 })
      await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(1) })
      if (action === 'edit') test.ctx.goals.edit(test.agent, refOf(test), { objective: 'after' })
      else {
        test.ctx.goals.pause(test.agent, refOf(test))
        test.ctx.goals.resume(test.agent, refOf(test))
      }
      await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(2) })
      await release()

      await waitForRequests(test.adapter, 1)
      expect(requestText(test.adapter.requests[0]!)).toContain(action === 'edit' ? 'after' : 'before')
      // The round that waited behind the rejected one opens no turn of its own.
      expect(test.agent.session.events.filter(event => event.type === 'turn/start')).toHaveLength(2)
    })

    it('is answered after a stop of the message its round waited behind during maintenance', async () => {
      const test = await harness(['hang', textResponse('answered')])
      const release = hold(test.agent)
      test.agent.followup(userText('first message'))
      test.ctx.goals.create(test.agent, { objective: 'wait behind the first message' })
      await vi.waitFor(() => { expect(test.agent.inbox.nextTurn).toHaveLength(2) })
      const released = release()
      await waitForRequests(test.adapter, 1)
      test.agent.cancel({ kind: 'user' }, { keepInbox: true })
      await released
      expect(test.agent.inbox.nextTurn).toEqual([])
      test.agent.followup(userText('waiting message'))

      await waitForRequests(test.adapter, 2)
      expect(requestText(test.adapter.requests[1]!)).toContain('waiting message')
    })

    it('stays queued when a user stop overtakes the rejection', async () => {
      const test = await harness([])
      const rejected = Promise.withResolvers<undefined>()
      const admission = Promise.withResolvers<undefined>()
      // A listener ahead of the driver still holds the step after the driver rejected its round.
      test.ctx.on('agent/pre-step', async (_payload, next) => {
        const decision = await next()
        if (decision.kind === 'reject') rejected.resolve(undefined)
        await admission.promise
        return decision
      }, { prepend: true })
      const claimed = onClaimedMessage(test.ctx, test.agent, () => {
        claimed()
        test.ctx.goals.complete(test.agent, refOf(test))
      })
      test.ctx.goals.create(test.agent, { objective: 'stop during admission' })
      await rejected.promise
      test.agent.followup(userText('waiting message'))
      test.agent.cancel({ kind: 'user' }, { keepInbox: true })
      admission.resolve(undefined)
      await test.agent.whenIdle()

      expect(test.agent.inbox.nextTurn).toHaveLength(1)
      expect(test.adapter.requests).toHaveLength(0)
    })

    it('starts with a goal created after the idle agent had it edited', async () => {
      const test = await harness(['hang', textResponse('edited answer'), textResponse('round one')])
      test.agent.followup(userText('running'))
      await waitForRequests(test.adapter, 1)
      const queued = userText('queued')
      test.agent.followup(queued)
      test.agent.cancel({ kind: 'user' }, { keepInbox: true })
      await test.agent.whenIdle()
      test.agent.inbox.replace(queued.id, userText('edited'))
      test.ctx.goals.create(test.agent, { objective: 'run after the edited message', maxGoalRounds: 1 })

      await waitForRequests(test.adapter, 3)
      expect(test.adapter.requests.slice(1).map(requestText)).toEqual([
        expect.stringContaining('edited'), expect.stringContaining('run after the edited message'),
      ])
    })
  })

  it.each(['stop', 'pause', 'clear', 'complete', 'pause and resume'] as const)(
    'queues no round behind a restored message, so %s during its turn strands nothing',
    async (action) => {
      const first = await harness(['hang'])
      first.agent.followup(userText('running'))
      await waitForRequests(first.adapter, 1)
      first.agent.followup(userText('restored'))
      await first.ctx.fiber.dispose()

      const gate = Promise.withResolvers<StreamChunk[]>()
      const second = await harness(
        [action === 'complete' ? gate.promise : 'hang', textResponse('next')],
        structuredClone([...first.agent.session.events]),
      )
      second.ctx.goals.create(second.agent, { objective: 'finish the release', maxGoalRounds: 1 })
      await waitForRequests(second.adapter, 1)
      expect(requestText(second.adapter.requests[0]!)).toContain('restored')
      expect(second.agent.inbox.hasPending).toBe(false)

      const ref = (): GoalRef => {
        const { id, revision } = second.ctx.goals.get(second.agent)!
        return { id, revision }
      }
      if (action === 'complete') {
        second.agent.followup(userText('next message'))
        second.ctx.goals.complete(second.agent, ref())
        gate.resolve(textResponse('restored answer'))
      } else {
        if (action === 'stop') second.agent.cancel({ kind: 'user' }, { keepInbox: true })
        else if (action === 'clear') second.ctx.goals.clear(second.agent, ref())
        else second.ctx.goals.pause(second.agent, ref())
        if (action === 'pause and resume') second.ctx.goals.resume(second.agent, ref())
        await second.agent.whenIdle()
        if (action !== 'pause and resume') second.agent.followup(userText('next message'))
      }

      await waitForRequests(second.adapter, 2)
      expect(requestText(second.adapter.requests[1]!)).toContain(
        action === 'pause and resume' ? 'finish the release' : 'next message',
      )
    },
  )

  it('disarms and cancels an admitted round before driver teardown completes', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'survive plugin unload' })
    await waitForRequests(test.adapter, 1)

    await test.driver.dispose()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 1,
    })
    expect(test.agent.status).toBe('idle')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('cancels an accepted queued round and awaits its driver task during teardown', async () => {
    const test = await harness([])
    let unloading: Promise<void> | undefined
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && unloading === undefined) {
        unloading = Promise.resolve(test.driver.dispose())
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'unload while queued' })
    await vi.waitFor(() => { expect(unloading).toBeDefined() })
    await unloading

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 0,
    })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('resets process-local scheduling state at a session-start edge', async () => {
    const test = await harness([textResponse('after explicit resume')])
    const created = test.ctx.goals.create(test.agent, { objective: 'restart safely', maxGoalRounds: 1 })
    agentEvents(test.ctx, test.agent).emit('agent/session-start', { source: 'resume' })
    await Promise.resolve()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ activation: 'disarmed', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)

    test.ctx.goals.resume(test.agent, created)
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('disarms when a round turn/end cannot commit', async () => {
    const test = await harness([textResponse('round ran')])
    test.ctx.on('internal/dispatch', (_mode, name, args) => {
      if (name !== 'session/event') return
      const event = args[1] as { type: string }
      if (event.type === 'turn/end') throw new Error('turn close permanently rejected')
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a lost turn end' })
    await waitForRequests(test.adapter, 1)
    await test.agent.whenIdle()
    await new Promise((resolve) => { setImmediate(resolve) })

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
    })
  })

  it('disarms instead of continuing when a plugin reports a post-turn persistence failure', async () => {
    const test = await harness([textResponse('round one')])
    test.ctx.on('session/event', (session, event) => {
      if (session === test.agent.session && event.type === 'turn/end') {
        agentEvents(test.ctx, test.agent).emit('agent/error', { turn: event.data.turn, step: 1, error: new Error('post-turn flush failed') })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'stop when durability is lost', maxGoalRounds: 8 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('ignores a post-turn failure reported for a retired agent', async () => {
    const test = await harness([textResponse('ordinary work')])
    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-retired'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'one ordinary turn' }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    const closed = handle.agent.session.events.findLast(event => event.type === 'turn/end')
    if (closed?.type !== 'turn/end') throw new Error('expected a closed turn')
    await handle.dispose()
    const warn = vi.spyOn(test.ctx.logger, 'warn')

    agentEvents(test.ctx, handle.agent).emit('agent/error', { turn: closed.data.turn, step: 1, error: new Error('late flush failure') })

    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('goal-round-driver'))
  })

  it('keeps terminal agent failure disarmed and defers queued human work until another wakeup', async () => {
    const test = await harness([new Error('round one broke'), textResponse('human answer')])
    let queued = false
    test.ctx.on('session/event', (session, event) => {
      if (session !== test.agent.session || queued) return
      if (event.type === 'user/message' && event.data.source.kind === 'goal') {
        queued = true
        queueMicrotask(() => {
          test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human interleaved' }], source: { kind: 'user' } }))
        })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a stale failure', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.agent.inbox.nextTurn).toHaveLength(1)

    test.agent.steer(createUserMessage({ content: [{ type: 'text', text: 'resume after failure' }], source: { kind: 'user' } }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[1]!)).toContain('human interleaved')
    expect(requestText(test.adapter.requests[1]!)).toContain('resume after failure')
  })

  it('waits for work queued by a pause observer before considering the next round', async () => {
    const test = await harness(['hang', textResponse('inspection answer')])
    test.ctx.on('goal/changed', ({ agent, change }) => {
      if (agent === test.agent && change.operation === 'pause') {
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect the pause' }], source: { kind: 'user' } }))
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'pause then inspect' })
    await waitForRequests(test.adapter, 1)

    test.agent.cancel({ kind: 'user' })
    await waitForRequests(test.adapter, 2)
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'paused',
      roundsStarted: 1,
      activation: 'disarmed',
    })
    expect(requestText(test.adapter.requests[1]!)).toContain('inspect the pause')
  })

  it('does not re-block a goal the downstream veto already saw cancelled', async () => {
    const test = await harness([])
    let vetoed = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !vetoed) {
        vetoed = true
        agent.cancel({ kind: 'user' })
        return Promise.resolve<PreStepDecision>({
          kind: 'reject',
        })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'veto after cancellation' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    // Cancellation already cleared the reservation and paused the goal, so the
    // veto neither touches an absent attempt nor blocks the paused goal.
    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('awaits a claimed reservation stuck in pre-step during teardown without cancelling', async () => {
    const test = await harness([])
    let release: (() => void) | undefined
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && release === undefined) {
        await new Promise<void>((resolve) => { release = resolve })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'unload during pre-step' })
    await vi.waitFor(() => { expect(release).toBeDefined() })

    const disposal = Promise.resolve(test.driver.dispose())
    await waitForGoal(test.ctx, test.agent, goal => goal?.activation === 'disarmed')
    release?.()
    await disposal

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.events.some(event => event.type === 'turn/start')).toBe(true)
  })

  it('ignores session events without an exact owning agent and retires disposed agent state', async () => {
    const test = await harness([])
    const orphan = test.ctx.sessions.create(SessionId('goal-session-orphan'))
    orphan.append('turn/start', {
      turn: 1,
    })
    orphan.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-disposed'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await handle.dispose()

    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
  })
})
