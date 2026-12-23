import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import type { Agent } from '@arx-ai/arx-agent'
import AgentLoop from '@arx-ai/arx-agent-loop'
import { mountAgentLoopTestDependencies } from '@arx-ai/arx-agent-loop-testkit'
import * as commandGoal from '@arx-ai/arx-command-goal'
import CommandRuntime from '@arx-ai/arx-commands'
import GoalService from '@arx-ai/arx-goal'
import type { GoalRef } from '@arx-ai/arx-goal'
import * as goalRoundDriver from '../src/index.ts'
import { CallId, createUserMessage, LlmAdapter } from '@arx-ai/arx-llm'
import type { GenerateOptions, StreamChunk } from '@arx-ai/arx-llm'
import { SessionId } from '@arx-ai/arx-session'
import type { SessionEvent } from '@arx-ai/arx-session'
import { remoteMethods } from '@arx-ai/arx-typert-protocol'
import * as toolGoal from '@arx-ai/arx-tool-goal'

type ScriptEntry = StreamChunk[] | ((options: GenerateOptions) => StreamChunk[] | Promise<StreamChunk[]>)

/** Request-recording adapter whose entries may wait on a test-owned gate. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: ScriptEntry[]) {
    super()
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('ScriptedAdapter: script exhausted')
    const chunks = typeof entry === 'function' ? await entry(options) : entry
    for (const chunk of chunks) yield chunk
  }
}

/** Reject when the request signal aborts. */
function abortOf(options: GenerateOptions): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
  })
}

/** One successful text response. */
function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** One successful response carrying a single tool call. */
function toolCallResponse(id: string, name: string, args: unknown): StreamChunk[] {
  const json = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: CallId(id), name, argumentsDelta: json },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: CallId(id), name, arguments: json } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/** A response that stays in flight until the test releases it or the request aborts. */
function gated(response: StreamChunk[]): { entry: ScriptEntry; release: () => void } {
  let open: () => void = () => {}
  const gate = new Promise<void>((resolve) => { open = resolve })
  return {
    entry: async (options) => {
      await Promise.race([gate, abortOf(options)])
      return response
    },
    release: () => { open() },
  }
}

/** A request that stays open and, once aborted, takes `unwindMs` to end its turn. */
function slowToAbort(unwindMs: number): ScriptEntry {
  return async (options) => {
    await abortOf(options).catch(() => new Promise(resolve => setTimeout(resolve, unwindMs)))
    throw new Error('aborted')
  }
}

const readGoal = toolCallResponse('read', 'get_goal', {})

/** Ask for one lifecycle action on the exact revision returned by the preceding `get_goal` call. */
function updateGoalJustRead(action: 'pause' | 'resume'): (options: GenerateOptions) => StreamChunk[] {
  return (options) => {
    const block = options.messages
      .flatMap(message => message.content)
      .filter(candidate => candidate.type === 'tool-result')
      .at(-1)?.content[0]
    if (block?.type !== 'text') throw new Error('expected a text tool result')
    const { goal } = JSON.parse(block.text) as { goal: { id: string; revision: number } }
    return toolCallResponse(action, 'update_goal', { goal_id: goal.id, revision: goal.revision, action })
  }
}

interface Harness {
  readonly ctx: Context
  readonly adapter: ScriptedAdapter
  readonly agent: Agent
}

const contexts: Context[] = []

afterEach(async () => {
  await Promise.allSettled(contexts.splice(0).map(context => context.fiber.dispose()))
})

/** Mount the real loop, goal domain, goal tools, `/goal`, and round driver with only the model scripted. */
async function harness(script: ScriptEntry[]): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(GoalService)
  await ctx.plugin(toolGoal, {})
  await ctx.plugin(commandGoal)
  await ctx.plugin(goalRoundDriver)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = ctx.agentLoop.create(SessionId(`goal-user-pause-${Math.random()}`), {
    provider: 'mock',
    model: 'mock',
  })
  return { ctx, adapter, agent }
}

/** Invoke one goal endpoint the Web goal bar reaches through the Remote gateway. */
function callGoalRemote({ ctx, agent }: Harness, exportName: 'pause' | 'resume' | 'clear'): void {
  const marker = remoteMethods(ctx.goals).find(entry => (entry.exportName ?? entry.method) === exportName)
  if (marker === undefined) throw new Error(`goal service exports no Remote ${exportName} endpoint`)
  const current = ctx.goals.get(agent)
  if (current === undefined) throw new Error('expected a current goal')
  const endpoint = (ctx.goals as unknown as Record<string, (agent: Agent, ref: GoalRef) => GoalRef>)[marker.method]
  if (endpoint === undefined) throw new Error(`goal service lacks Remote method "${marker.method}"`)
  endpoint.call(ctx.goals, agent, { id: current.id, revision: current.revision })
}

/** The pause endpoint the Web goal bar invokes through the Remote gateway. */
function pauseThroughRemote(test: Harness): Promise<void> {
  callGoalRemote(test, 'pause')
  return Promise.resolve()
}

/** The clear endpoint the Web goal bar invokes through the Remote gateway. */
function clearThroughRemote(test: Harness): Promise<void> {
  callGoalRemote(test, 'clear')
  return Promise.resolve()
}

/** Execute one `/goal` host command as a command adapter does. */
async function runGoalCommand({ ctx, agent }: Harness, input: string): Promise<void> {
  const execution = await ctx.commands.execute(agent, `/goal ${input}`, [], new AbortController().signal)
  expect(execution?.result.kind).toBe('success')
}

const humanPauseControls = [
  ['the goal Remote pause endpoint', pauseThroughRemote],
  ['the /goal pause command', (test: Harness) => runGoalCommand(test, 'pause')],
] as const

const humanClearControls = [
  ['the goal Remote clear endpoint', clearThroughRemote],
  ['the /goal clear command', (test: Harness) => runGoalCommand(test, 'clear')],
] as const

/** Durable events of one type, in log order. */
function eventsOf<T extends SessionEvent['type']>(agent: Agent, type: T): Extract<SessionEvent, { type: T }>[] {
  return agent.session.events.filter((event): event is Extract<SessionEvent, { type: T }> => event.type === type)
}

/** Submit one direct human prompt. */
function humanPrompt(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/** Wait until the log holds `count` closed turns and the agent is idle. */
async function turnsClosed(agent: Agent, count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(eventsOf(agent, 'turn/end')).toHaveLength(count)
    expect(agent.status).toBe('idle')
  })
}

describe('a human pause control used while a turn is running', () => {
  it.each(humanPauseControls)('%s stops the human turn before the model can resume the goal', async (_label, pause) => {
    const inFlight = gated(readGoal)
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      inFlight.entry,
      updateGoalJustRead('resume'),
      textResponse('Resumed the goal and kept working.'),
      // Round 1 of a goal the model rearmed.
      textResponse('Round one finished.'),
      textResponse('Round two finished.'),
    ])
    const { ctx, adapter, agent } = test

    humanPrompt(agent, 'Refactor the parser as a long-running goal.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'armed' })

    await pause(test)
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'paused', activation: 'disarmed' })
    inFlight.release()
    await turnsClosed(agent, 1)
    // A rearmed goal would start its first automatic round here.
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(eventsOf(agent, 'turn/end').map(event => event.data.reason))
      .toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])
    expect(adapter.requests).toHaveLength(2)
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'paused', activation: 'disarmed' })
    expect(eventsOf(agent, 'goal/change').map(event => event.data.operation)).toEqual(['create', 'pause'])
    expect(eventsOf(agent, 'user/message').filter(event => event.data.source.kind === 'goal')).toHaveLength(0)
  })

  it.each(humanPauseControls)('%s stops an automatic goal round and schedules no further round', async (_label, pause) => {
    const inFlight = gated(textResponse('Round one finished.'))
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      textResponse('Goal created.'),
      inFlight.entry,
      textResponse('Round two finished.'),
    ])
    const { ctx, adapter, agent } = test

    humanPrompt(agent, 'Refactor the parser as a long-running goal.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(3) })
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'armed', roundsStarted: 1 })

    await pause(test)
    inFlight.release()
    await turnsClosed(agent, 2)
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(eventsOf(agent, 'turn/end').map(event => event.data.reason))
      .toEqual([{ kind: 'completed' }, { kind: 'aborted', reason: { kind: 'user' } }])
    expect(adapter.requests).toHaveLength(3)
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'paused', activation: 'disarmed', roundsStarted: 1 })
    expect(eventsOf(agent, 'goal/change').map(event => event.data.operation)).toEqual(['create', 'pause'])
  })

  it('keeps a human follow-up queued behind the turn that a human pause cancels', async () => {
    const inFlight = gated(textResponse('Never delivered.'))
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      inFlight.entry,
      textResponse('Answered the queued follow-up.'),
      textResponse('Continuing.'),
    ])
    const { ctx, adapter, agent } = test

    humanPrompt(agent, 'Refactor the parser as a long-running goal.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    humanPrompt(agent, 'Also list the parser entry points.')
    expect(agent.inbox.nextTurn).toHaveLength(1)

    await pauseThroughRemote(test)
    // The cancel kept the inbox, so the follow-up is still queued once the pause returns.
    expect(agent.inbox.nextTurn).toHaveLength(1)
    inFlight.release()
    await turnsClosed(agent, 1)

    expect(eventsOf(agent, 'turn/end').map(event => event.data.reason))
      .toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])
    expect(agent.inbox.nextTurn).toHaveLength(1)
    expect(adapter.requests).toHaveLength(2)

    // The queued follow-up becomes the next human turn instead of being discarded by the cancel.
    humanPrompt(agent, 'Continue.')
    await turnsClosed(agent, 3)
    const texts = adapter.requests[2]!.messages
      .flatMap(message => message.content)
      .flatMap(block => (block.type === 'text' ? [block.text] : []))
    expect(texts).toContain('Also list the parser entry points.')
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'paused', activation: 'disarmed' })
  })

  it('keeps the turn running when the model pauses the goal at the human request of that turn', async () => {
    const { ctx, adapter, agent } = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      readGoal,
      updateGoalJustRead('pause'),
      textResponse('Created the goal and paused it as you asked.'),
    ])

    humanPrompt(agent, 'Create a goal to refactor the parser, then pause it.')
    await turnsClosed(agent, 1)

    expect(eventsOf(agent, 'turn/end').map(event => event.data.reason)).toEqual([{ kind: 'completed' }])
    expect(adapter.requests).toHaveLength(4)
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'paused', activation: 'disarmed' })
  })

  it('keeps a human resume issued while the cancelled goal round is still ending', async () => {
    const nextRound = gated(textResponse('Round two finished.'))
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      textResponse('Goal created.'),
      slowToAbort(100),
      nextRound.entry,
    ])
    const { ctx, adapter, agent } = test

    humanPrompt(agent, 'Refactor the parser as a long-running goal.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(3) })
    callGoalRemote(test, 'pause')
    callGoalRemote(test, 'resume')
    expect(agent.status).toBe('running')

    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(4) })
    expect(eventsOf(agent, 'turn/end').map(event => event.data.reason))
      .toEqual([{ kind: 'completed' }, { kind: 'aborted', reason: { kind: 'user' } }])
    expect(eventsOf(agent, 'goal/change').map(event => event.data.operation)).toEqual(['create', 'pause', 'resume'])
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'armed', roundsStarted: 2 })
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
  })

  it('keeps a human resume issued while the cancelled human turn is still ending', async () => {
    const firstRound = gated(textResponse('Round one finished.'))
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      slowToAbort(100),
      firstRound.entry,
    ])
    const { ctx, adapter, agent } = test

    humanPrompt(agent, 'Refactor the parser as a long-running goal.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    callGoalRemote(test, 'pause')
    callGoalRemote(test, 'resume')
    expect(agent.status).toBe('running')

    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(3) })
    expect(eventsOf(agent, 'turn/end').map(event => event.data.reason))
      .toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])
    expect(eventsOf(agent, 'goal/change').map(event => event.data.operation)).toEqual(['create', 'pause', 'resume'])
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'armed', roundsStarted: 1 })
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
  })

  it('keeps a paused goal resumable by the model in a later direct human turn', async () => {
    const inFlight = gated(textResponse('Round one finished.'))
    const afterResume = gated(textResponse('Round two finished.'))
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      textResponse('Goal created.'),
      inFlight.entry,
      readGoal,
      updateGoalJustRead('resume'),
      textResponse('Resumed at your request.'),
      afterResume.entry,
    ])
    const { ctx, adapter, agent } = test

    humanPrompt(agent, 'Refactor the parser as a long-running goal.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(3) })
    await pauseThroughRemote(test)
    await turnsClosed(agent, 2)

    humanPrompt(agent, 'Continue the refactor.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(7) })

    expect(eventsOf(agent, 'goal/change').map(event => event.data.operation)).toEqual(['create', 'pause', 'resume'])
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'armed', roundsStarted: 2 })
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
  })
})

describe('a human clear control used while a turn is running', () => {
  it.each(humanClearControls)('%s stops the human turn before the model can create the goal again', async (_label, clear) => {
    const inFlight = gated(readGoal)
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      inFlight.entry,
      toolCallResponse('recreate', 'create_goal', { objective: 'Refactor the parser' }),
      textResponse('Created the goal again and kept working.'),
      // Round 1 of a goal the model created again.
      textResponse('Round one finished.'),
      textResponse('Round two finished.'),
    ])
    const { ctx, adapter, agent } = test

    humanPrompt(agent, 'Refactor the parser as a long-running goal.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'armed' })

    await clear(test)
    expect(ctx.goals.get(agent)).toBeUndefined()
    inFlight.release()
    await turnsClosed(agent, 1)
    // A goal created again would start its first automatic round here.
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(eventsOf(agent, 'turn/end').map(event => event.data.reason))
      .toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])
    expect(adapter.requests).toHaveLength(2)
    expect(ctx.goals.get(agent)).toBeUndefined()
    expect(eventsOf(agent, 'goal/change').map(event => event.data.operation)).toEqual(['create', 'clear'])
    expect(eventsOf(agent, 'user/message').filter(event => event.data.source.kind === 'goal')).toHaveLength(0)
  })

  it.each(humanClearControls)('%s stops an automatic goal round and schedules no further round', async (_label, clear) => {
    const inFlight = gated(readGoal)
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      textResponse('Goal created.'),
      inFlight.entry,
      textResponse('Kept working on the cleared goal.'),
    ])
    const { ctx, adapter, agent } = test

    humanPrompt(agent, 'Refactor the parser as a long-running goal.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(3) })
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'armed', roundsStarted: 1 })

    await clear(test)
    inFlight.release()
    await turnsClosed(agent, 2)
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(eventsOf(agent, 'turn/end').map(event => event.data.reason))
      .toEqual([{ kind: 'completed' }, { kind: 'aborted', reason: { kind: 'user' } }])
    expect(adapter.requests).toHaveLength(3)
    expect(ctx.goals.get(agent)).toBeUndefined()
    expect(eventsOf(agent, 'goal/change').map(event => event.data.operation)).toEqual(['create', 'clear'])
  })

  it('refuses to create the goal again in the turn whose model-paused goal the human clears', async () => {
    const inFlight = gated(toolCallResponse('recreate', 'create_goal', { objective: 'Refactor the parser' }))
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      readGoal,
      updateGoalJustRead('pause'),
      inFlight.entry,
      textResponse('The goal stays cleared.'),
    ])
    const { ctx, adapter, agent } = test

    humanPrompt(agent, 'Create a goal to refactor the parser, then pause it.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(4) })
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'paused' })
    await clearThroughRemote(test)
    inFlight.release()
    await turnsClosed(agent, 1)

    expect(eventsOf(agent, 'turn/end').map(event => event.data.reason)).toEqual([{ kind: 'completed' }])
    expect(eventsOf(agent, 'goal/change').map(event => event.data.operation)).toEqual(['create', 'pause', 'clear'])
    expect(ctx.goals.get(agent)).toBeUndefined()
  })

  it('keeps the human turn that runs while an already paused goal is cleared', async () => {
    const inFlight = gated(textResponse('The parser has three entry points.'))
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      slowToAbort(0),
      inFlight.entry,
    ])
    const { ctx, adapter, agent } = test

    humanPrompt(agent, 'Refactor the parser as a long-running goal.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    await pauseThroughRemote(test)
    await turnsClosed(agent, 1)

    humanPrompt(agent, 'How many entry points does the parser have?')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(3) })
    await clearThroughRemote(test)
    inFlight.release()
    await turnsClosed(agent, 2)

    expect(eventsOf(agent, 'turn/end').map(event => event.data.reason))
      .toEqual([{ kind: 'aborted', reason: { kind: 'user' } }, { kind: 'completed' }])
    expect(ctx.goals.get(agent)).toBeUndefined()
  })

  it.each([
    ['goal round', true],
    ['human turn', false],
  ] as const)('keeps a goal the human creates while the cancelled %s is still ending', async (_label, inRound) => {
    const nextRound = gated(textResponse('Never delivered.'))
    const test = await harness([
      toolCallResponse('create', 'create_goal', { objective: 'Refactor the parser' }),
      ...inRound ? [textResponse('Goal created.')] : [],
      slowToAbort(100),
      nextRound.entry,
    ])
    const { ctx, adapter, agent } = test
    const requestsBeforeClear = inRound ? 3 : 2

    humanPrompt(agent, 'Refactor the parser as a long-running goal.')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(requestsBeforeClear) })
    await runGoalCommand(test, 'clear')
    await runGoalCommand(test, 'Document the parser')
    expect(agent.status).toBe('running')

    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(requestsBeforeClear + 1) })
    expect(eventsOf(agent, 'turn/end').at(-1)?.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
    expect(eventsOf(agent, 'goal/change').map(event => event.data.operation)).toEqual(['create', 'clear', 'create'])
    expect(ctx.goals.get(agent)).toMatchObject({
      objective: 'Document the parser', phase: 'active', activation: 'armed', roundsStarted: 1,
    })
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
  })
})
