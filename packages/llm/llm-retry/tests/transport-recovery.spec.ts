import { createUserMessage } from '@arx-ai/arx-llm'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import type { Socket } from 'node:net'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import type { Agent } from '@arx-ai/arx-agent'
import AgentLoop from '@arx-ai/arx-agent-loop'
import { mountAgentLoopTestDependencies } from '@arx-ai/arx-agent-loop-testkit'
import * as LlmPiAi from '@arx-ai/arx-llm-pi-ai'
import type { MockLlmBehavior, MockLlmServer } from '@arx-ai/arx-llm-mock-server'
import { startMockLlmServer } from '@arx-ai/arx-llm-mock-server'
import { SessionId } from '@arx-ai/arx-session'
import * as Retry from '../src/index.ts'

let context: Context | undefined
const servers: MockLlmServer[] = []

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  await Promise.all(servers.splice(0).map(server => server.close()))
})

async function start(
  sequence: readonly MockLlmBehavior[],
  options: Omit<Parameters<typeof startMockLlmServer>[0], 'sequence'> = {},
): Promise<MockLlmServer> {
  const server = await startMockLlmServer({ sequence, ...options })
  servers.push(server)
  return server
}

async function harness(
  baseURL: string,
  options: { streamIdleTimeoutMs?: number; initialDelayMs?: number } = {},
): Promise<Context> {
  vi.stubEnv('DEEPSEEK_API_KEY', 'mock-key')
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(LlmPiAi, {
    providers: {
      deepseek: {
        // Declared outright, not inherited: the endpoint is this spec's mock
        // server, and the catalog's model ids and request shape describe a
        // real provider this test never reaches.
        displayName: 'DeepSeek',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        api: 'openai-completions',
        compat: { maxTokensField: 'max_tokens' },
        models: [{ id: 'mock-model', name: 'Mock Model', contextWindow: 65_536, maxTokens: 4_096 }],
        baseURL,
        streamIdleTimeoutMs: options.streamIdleTimeoutMs ?? 1_000,
        retryPolicy: {
          mode: 'normal',
          maxRetries: 2,
          backoff: {
            initialDelayMs: options.initialDelayMs ?? 10,
            maxDelayMs: options.initialDelayMs ?? 10,
            jitterRatio: 0,
          },
        },
      },
    },
  })
  await ctx.plugin(Retry)
  await ctx.plugin(AgentLoop, { agents: [] })
  return ctx
}

function waitForIdle(_ctx: Context, agent: Agent): Promise<void> {
  return agent.whenIdle()
}

function sendAndWait(ctx: Context, agent: Agent): Promise<void> {
  const idle = waitForIdle(ctx, agent)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'recover through the provider boundary' }], source: { kind: 'user' } }))
  return idle
}

function finalAssistantText(agent: Agent): string | undefined {
  const message = agent.session.deriveMessages().at(-1)
  if (message?.role !== 'assistant') return undefined
  return message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

// The refused port lies below every default ephemeral range, so no parallel
// `listen(0)` can receive it; see
// .agents/notes/implemented/testing/2026-12-15-refused-port-comes-from-outside-the-ephemeral-range.md
const REFUSED_PORT_MIN = 20_000
const REFUSED_PORT_MAX = 32_767
const REFUSED_PORT_ATTEMPTS = 20

function listenOnce(port: number): Promise<boolean> {
  const server = createServer()
  return new Promise((resolve) => {
    server.once('error', () => { resolve(false) })
    server.listen(port, '127.0.0.1', () => {
      server.close(() => { resolve(true) })
    })
  })
}

function refusesConnection(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', (error: NodeJS.ErrnoException) => { resolve(error.code === 'ECONNREFUSED') })
  })
}

// `listenOnce` proves the recovery server can bind the port. Only a refused
// connection proves that no listener holds it: on macOS a `127.0.0.1` bind
// succeeds beside another process's wildcard listener on the same port.
async function refusedPort(): Promise<number> {
  for (let attempt = 0; attempt < REFUSED_PORT_ATTEMPTS; attempt++) {
    const port = REFUSED_PORT_MIN + Math.floor(Math.random() * (REFUSED_PORT_MAX - REFUSED_PORT_MIN + 1))
    if (await listenOnce(port) && await refusesConnection(port)) return port
  }
  throw new Error(`no bindable refused port in ${String(REFUSED_PORT_MIN)}-${String(REFUSED_PORT_MAX)} after ${String(REFUSED_PORT_ATTEMPTS)} attempts`)
}

/**
 * Record how each outbound TCP connection to `port` ends: `connected` when a
 * listener accepted it, otherwise the socket error code.
 */
function watchConnections(port: number): { outcomes: string[]; stop: () => void } {
  const outcomes: string[] = []
  const onSocket = (message: unknown): void => {
    const { socket } = message as { socket: Socket }
    socket.once('connect', () => {
      if (socket.remotePort === port) outcomes.push('connected')
    })
    socket.once('error', (error: NodeJS.ErrnoException & { port?: number }) => {
      if (error.port === port) outcomes.push(error.code ?? error.message)
    })
  }
  subscribe('net.client.socket', onSocket)
  return { outcomes, stop: () => { unsubscribe('net.client.socket', onSocket) } }
}

describe('bounded retry through the real HTTP/SSE adapter', () => {
  it('recovers from a true refused connection after the endpoint starts during backoff', async () => {
    const port = await refusedPort()
    const connections = watchConnections(port)
    onTestFinished(connections.stop)
    context = await harness(`http://127.0.0.1:${port}`, { initialDelayMs: 100 })
    const agent = context.agentLoop.create(SessionId('wire-refused'), {
      provider: 'deepseek',
      model: 'mock-model',
    })
    let recoveryServer: Promise<MockLlmServer> | undefined
    let bindError: unknown
    context.on('session/event', (session, event) => {
      if (session !== agent.session || event.type !== 'llm/retry' || event.data.retry !== 1) return
      recoveryServer = start(['success'], { port, apiKey: 'mock-key', successText: 'connected after retry' })
      // A bind failure rejects while the turn still runs, before the `await`
      // below. The assertion after the turn reports it with the outcomes.
      recoveryServer.catch((error: unknown) => { bindError = error })
    })

    await sendAndWait(context, agent)

    // The first attempt must reach no listener. A first `connected` means that
    // another process accepted it or, on a host whose ephemeral range includes
    // the port, that TCP connected the socket to itself; either way refusal was
    // not misclassified. This runs before the recovery server is awaited, whose
    // bind fails instead when the port is still taken.
    expect({ outcomes: connections.outcomes, bindError })
      .toEqual({ outcomes: ['ECONNREFUSED', 'connected'], bindError: undefined })
    const server = await recoveryServer
    expect(server).toBeDefined()
    expect(server?.requests).toHaveLength(1)
    expect(agent.session.events.filter(event => event.type === 'step/start')
      .map(event => [event.data.turn, event.data.step]))
      .toEqual([[1, 1]])
    expect(agent.session.events.filter(event => event.type === 'llm/retry').map(event => event.data.failure.code))
      .toEqual(['TRANSPORT'])
    expect(finalAssistantText(agent)).toBe('connected after retry')
  })

  // The chunk counts belong to the adapter's stream decoder, not to retry: what
  // this scenario pins is that none of them is committed. They moved by one
  // when the bespoke adapter gave way to the pi-ai route.
  it.each([
    ['stream_disconnect', 2] as const,
    ['partial_disconnect', 4] as const,
  ])('retries %s without committing failed chunks', async (behavior, failedChunkCount) => {
    const server = await start([behavior, 'success'], {
      apiKey: 'mock-key',
      partialText: 'discard me',
      chunkSize: 100,
      disconnectDelayMs: 20,
      successText: 'recovered response',
    })
    context = await harness(server.baseURL)
    const agent = context.agentLoop.create(SessionId(`wire-${behavior}`), {
      provider: 'deepseek',
      model: 'mock-model',
    })

    await sendAndWait(context, agent)

    expect(server.requests).toHaveLength(2)
    expect(server.requests[0]?.body).toEqual(server.requests[1]?.body)
    const retryEvent = agent.session.events.find(event => event.type === 'llm/retry')
    expect(agent.session.events.filter(event =>
      event.type === 'assistant/chunk'
      && retryEvent !== undefined
      && event.seq < retryEvent.seq,
    )).toHaveLength(failedChunkCount)
    expect(agent.session.events.filter(event => event.type === 'assistant/message')
      .map(event => [event.data.turn, event.data.step]))
      .toEqual([[1, 1]])
    expect(agent.session.events.filter(event => event.type === 'llm/retry').map(event => event.data.failure.code))
      .toEqual(['TRANSPORT'])
    expect(finalAssistantText(agent)).toBe('recovered response')
  })

  it('retries a wire-valid content-less completion without committing an empty message', async () => {
    const server = await start(['empty', 'success'], {
      apiKey: 'mock-key',
      successText: 'recovered from empty',
    })
    context = await harness(server.baseURL)
    const agent = context.agentLoop.create(SessionId('wire-empty'), {
      provider: 'deepseek',
      model: 'mock-model',
    })

    await sendAndWait(context, agent)

    expect(server.requests).toHaveLength(2)
    expect(server.requests[0]?.body).toEqual(server.requests[1]?.body)
    expect(agent.session.events.filter(event => event.type === 'llm/retry').map(event => event.data.failure.code))
      .toEqual(['EMPTY_RESPONSE'])
    expect(agent.session.events.filter(event => event.type === 'assistant/message')
      .map(event => [event.data.turn, event.data.step]))
      .toEqual([[1, 1]])
    expect(agent.session.events.at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })
    expect(finalAssistantText(agent)).toBe('recovered from empty')
  })

  // BEHAVIOR CHANGE with the pi-ai route: the bespoke adapter reported a
  // cleanly truncated SSE as STREAM_CLOSED, which is absent from the default
  // retryable set, so the turn failed. pi-ai surfaces the same truncation as a
  // transport failure, which IS retryable by default — the request is reissued
  // and the turn completes. What this scenario still pins is that the
  // truncated attempt commits no message of its own.
  it('retries a clean partial EOF as a transport failure and completes', async () => {
    const server = await start(['partial_eof', 'success'], {
      apiKey: 'mock-key',
      partialText: 'discarded clean eof',
      chunkSize: 100,
    })
    context = await harness(server.baseURL)
    const agent = context.agentLoop.create(SessionId('wire-partial-eof'), {
      provider: 'deepseek',
      model: 'mock-model',
    })

    await sendAndWait(context, agent)

    expect(server.requests).toHaveLength(2)
    // One committed message for the whole turn: the truncated attempt's chunks
    // stream but never become a message of their own.
    expect(agent.session.events.filter(event => event.type === 'assistant/message')).toHaveLength(1)
    expect(agent.session.events.filter(event => event.type === 'llm/retry')).toHaveLength(1)
    expect(agent.session.events.at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    })
  })

  it('turns a stalled body into TIMEOUT and succeeds on the next request', async () => {
    const server = await start(['stall', 'success'], {
      apiKey: 'mock-key',
      successText: 'recovered after timeout',
    })
    // This crosses the real HTTP idle timer, so leave scheduler slack between
    // the stalled attempt and the mock server's immediate successful response.
    context = await harness(server.baseURL, { streamIdleTimeoutMs: 1_000 })
    const agent = context.agentLoop.create(SessionId('wire-stall'), {
      provider: 'deepseek',
      model: 'mock-model',
    })

    await sendAndWait(context, agent)

    expect(server.requests.map(record => record.behavior)).toEqual(['stall', 'success'])
    expect(agent.session.events.filter(event => event.type === 'llm/retry').map(event => event.data.failure.code))
      .toEqual(['TIMEOUT'])
    expect(finalAssistantText(agent)).toBe('recovered after timeout')
  }, 10_000)

  it('stops after the configured transport retry budget is exhausted', async () => {
    const server = await start(['connection_reset', 'connection_reset', 'connection_reset'], {
      apiKey: 'mock-key',
    })
    context = await harness(server.baseURL)
    const agent = context.agentLoop.create(SessionId('wire-exhausted'), {
      provider: 'deepseek',
      model: 'mock-model',
    })

    await sendAndWait(context, agent)

    expect(server.requests).toHaveLength(3)
    expect(agent.session.events.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect(agent.session.events.filter(event => event.type === 'llm/retry')).toHaveLength(2)
    const end = agent.session.events.at(-1)
    expect(end).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'TRANSPORT' } } },
    })
    if (end?.type === 'turn/end' && end.data.reason.kind === 'error') {
      // The adapter owns this text; the assertion is that the transport
      // failure reaches the turn, not which vendor phrased it.
      expect(end.data.reason.error.message).toContain('Connection error')
    }
  })
})
