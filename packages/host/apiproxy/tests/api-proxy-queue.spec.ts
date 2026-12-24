/**
 * `session/queue` frames for a session that attaches while a mux stream is
 * open: the resumed agent's restored inbox reaches the client without a later
 * inbox change, and a session with nothing pending sends no frame.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@arx-ai/cordis'
import AgentRegistry, { Inbox } from '@arx-ai/arx-agent'
import type { Agent } from '@arx-ai/arx-agent'
import { createUserMessage } from '@arx-ai/arx-llm'
import SessionStore from '@arx-ai/arx-session'
import type { SessionEvent, SessionId } from '@arx-ai/arx-session'
import UserQuestionService from '@arx-ai/arx-user-questions'
import type { MuxFrame } from '../src/api/index.ts'
import { RpcId } from '../src/api/rpc.ts'
import { createApiProxy } from '../src/api-proxy.ts'

const sid = (id: string): SessionId => id as SessionId

/** One persisted splice that left `text` pending in `target`. */
function pendingSplice(seq: number, target: 'next-turn' | 'next-step', text: string): SessionEvent {
  return {
    type: 'agent/inbox/spliced', seq, time: seq,
    data: {
      target, start: 0,
      inserted: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })],
    },
  }
}

/**
 * Publish a session restored from `events` with its agent, in the order the
 * agent loop publishes a resumed one: both registries hold their entry before
 * either announcement.
 */
function publishRestored(ctx: Context, id: string, events: SessionEvent[]): Agent {
  const session = ctx.sessions.prepare(sid(id), { seed: events, meta: { cwd: '/proj' } })
  const inbox = new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} })
  const agent = { id: session.id, session, status: 'idle', ctx, inbox } as unknown as Agent
  ctx.sessions.enter(session)
  ctx.agents.enter(agent, undefined)
  ctx.sessions.announce(session)
  ctx.agents.announce(agent)
  return agent
}

describe('session/queue after a cold resume', () => {
  it('sends the restored inbox after the subscribed frame of a session that attaches to an open stream', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const abort = new AbortController()
    const frames: MuxFrame[] = []
    const stream = api.events.mux({ rpcId: RpcId('queue-mux'), payload: {} }, abort.signal)
    const consume = (async () => { for await (const envelope of stream) frames.push(envelope.payload) })()

    publishRestored(ctx, 'restored', [
      pendingSplice(0, 'next-turn', 'queued before the restart'),
      pendingSplice(1, 'next-step', 'steering before the restart'),
    ])
    publishRestored(ctx, 'nothing-pending', [])
    await new Promise(resolve => setTimeout(resolve, 0))
    abort.abort()
    await consume

    expect(frames.map(frame => [frame.type, 'sessionId' in frame ? frame.sessionId : undefined])).toEqual([
      ['session/subscribed', 'restored'],
      ['session/queue', 'restored'],
      ['session/subscribed', 'nothing-pending'],
    ])
    expect(frames[1]).toMatchObject({
      items: [
        { placement: 'queued', message: { content: [{ type: 'text', text: 'queued before the restart' }] } },
        { placement: 'steering', message: { content: [{ type: 'text', text: 'steering before the restart' }] } },
      ],
    })
    await ctx.fiber.dispose()
  })
})
