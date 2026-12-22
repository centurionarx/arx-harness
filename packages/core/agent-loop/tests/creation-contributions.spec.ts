import { describe, expect, it } from 'vitest'
import { Context } from '@arx-ai/cordis'
import LlmRuntime, { createUserMessage } from '@arx-ai/arx-llm'
import type { ContentBlock } from '@arx-ai/arx-llm'
import SessionStore, { SessionId } from '@arx-ai/arx-session'
import SystemPrompt from '@arx-ai/arx-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@arx-ai/arx-tools'
import AgentRegistry from '@arx-ai/arx-agent'
import type { Agent } from '@arx-ai/arx-agent'
import AgentLoop from '@arx-ai/arx-agent-loop'
import { MockAdapter, textResponse } from './mock-adapter.ts'

const ROUTE = { provider: 'mock', model: 'm' }
const userText = (text: string): ContentBlock[] => [{ type: 'text', text }]

async function harness(responses: number): Promise<{ ctx: Context; adapter: MockAdapter; warnings: string[] }> {
  const ctx = new Context()
  const warnings: string[] = []
  ctx.logger.warn = ((message: unknown) => { warnings.push(String(message)) }) as typeof ctx.logger.warn
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: 'Persona.' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter(Array.from({ length: responses }, () => textResponse('ok')))
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx, adapter, warnings }
}

/** Register one agent-scoped tool and prompt section. */
function contribute(agent: Agent): void {
  agent.ctx.tools.register(defineContentToolFixture({
    name: 'late_tool',
    description: 'installed asynchronously',
    parameters: {},
    execute: () => Promise.resolve(userText('done')),
  }))
  agent.ctx.systemPrompt.section({ name: 'late', order: 50, text: 'Late section.' })
}

describe('asynchronous agent/created contributions', () => {
  it('reach the first model request when input arrives before the listener settles', async () => {
    const { ctx, adapter } = await harness(1)
    const release = Promise.withResolvers<undefined>()
    ctx.on('agent/created', async ({ agent }) => {
      await release.promise
      contribute(agent)
    })
    const { agent } = await ctx.agents.create({ sessionId: SessionId('late'), agentOptions: ROUTE })

    agent.followup(createUserMessage({ content: userText('hi'), source: { kind: 'user' } }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adapter.requests).toHaveLength(0)
    release.resolve(undefined)
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]?.tools?.map(tool => tool.name)).toEqual(['late_tool'])
    expect(adapter.requests[0]?.system).toContain('Late section.')
  })

  it('do not block the first request after the listener rejects', async () => {
    const { ctx, adapter, warnings } = await harness(1)
    ctx.on('agent/created', () => Promise.reject(new Error('install failed')))
    const { agent } = await ctx.agents.create({ sessionId: SessionId('rejected'), agentOptions: ROUTE })

    agent.followup(createUserMessage({ content: userText('hi'), source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(warnings).toEqual(['agent "rejected": agent/created listener rejected: Error: install failed'])
  })

  it('release a cancelled turn and a disposal while a listener never settles', async () => {
    const { ctx, adapter } = await harness(1)
    ctx.on('agent/created', () => new Promise<void>(() => {}))
    const handle = await ctx.agents.create({ sessionId: SessionId('stuck'), agentOptions: ROUTE })
    const { agent } = handle

    agent.followup(createUserMessage({ content: userText('first'), source: { kind: 'user' } }))
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    const ends = (): unknown[] => agent.session.events
      .filter(event => event.type === 'turn/end')
      .map(event => event.data.reason)
    expect(ends()).toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])

    agent.followup(createUserMessage({ content: userText('second'), source: { kind: 'user' } }))
    await new Promise(resolve => setTimeout(resolve, 0))
    await handle.dispose()
    expect(ends()).toEqual([
      { kind: 'aborted', reason: { kind: 'user' } },
      { kind: 'aborted', reason: { kind: 'disposed' } },
    ])
    expect(adapter.requests).toHaveLength(0)
  })

  it('keep the waiting prompt queued when a cancellation keeps the inbox', async () => {
    const { ctx, adapter } = await harness(2)
    const release = Promise.withResolvers<undefined>()
    ctx.on('agent/created', async ({ agent }) => {
      await release.promise
      contribute(agent)
    })
    const { agent } = await ctx.agents.create({ sessionId: SessionId('stopped'), agentOptions: ROUTE })

    agent.followup(createUserMessage({ content: userText('first'), source: { kind: 'user' } }))
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    await agent.whenIdle()
    expect(agent.inbox.nextTurn.map(message => message.content)).toEqual([userText('first')])

    release.resolve(undefined)
    agent.followup(createUserMessage({ content: userText('second'), source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests.map(request => request.messages.at(-1)?.content))
      .toEqual([userText('first'), userText('second')])
    expect(adapter.requests[0]?.tools?.map(tool => tool.name)).toEqual(['late_tool'])
  })
})
