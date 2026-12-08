import { describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import AgentRegistry from '@arx-ai/arx-agent'
import type { Agent } from '@arx-ai/arx-agent'
import SessionStore from '@arx-ai/arx-session'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@arx-ai/arx-session'
import { ApiRemoteAgentHandles, createApiRemoteAgentResolver } from '@arx-ai/arx-api-remotes'
import { TypertLookupFailure } from '@arx-ai/arx-typert-protocol'
import TypertRegistry from '@arx-ai/arx-typert-registry'

const sid = (value: string): SessionId => value as SessionId

function header(id: SessionId): SessionHeader {
  return { version: 0, id, createdAt: 1, cwd: '/proj' }
}

async function createContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  return ctx
}

function provideSession(
  ctx: Context,
  meta: SessionHeader,
  inspect: () => Promise<{ meta: SessionHeader; events: SessionEvent[] }>,
): void {
  ctx.provide('sessionPersistence', {
    list: () => Promise.resolve([meta]),
    inspect,
    locate: () => undefined,
  } as never)
}

function stubAgent(ctx: Context, session: Session): Agent {
  return { id: session.id, session, status: 'idle', ctx } as Agent
}

describe('API Remote Agent resolver races', () => {
  it('maps an inspected session without a cwd to session-not-found', async () => {
    const ctx = await createContext()
    const sessionId = sid('missing-after-inspect')
    const meta = header(sessionId)
    provideSession(ctx, meta, () => Promise.resolve({
      meta: { ...meta, cwd: undefined } as unknown as SessionHeader,
      events: [],
    }))

    const result = await createApiRemoteAgentResolver(ctx, { handles: new ApiRemoteAgentHandles(ctx) })(sessionId)

    expect(result).toMatchObject({ error: { code: 'session-not-found', details: { sessionId } } })
    await ctx.fiber.dispose()
  })

  it('resumes through a concurrently attached ordinary Session without optional defaults', async () => {
    const ctx = await createContext()
    const sessionId = sid('ordinary-attach-race')
    const meta = header(sessionId)
    let published: Session | undefined
    provideSession(ctx, meta, () => {
      published = ctx.sessions.create(sessionId, { meta: { cwd: '/proj' } })
      return Promise.resolve({ meta, events: [] })
    })
    const resume = vi.spyOn(ctx.agents, 'resume').mockImplementation(async () => {
      if (published === undefined) throw new Error('Session was not published')
      return { agent: stubAgent(ctx, published), dispose: () => Promise.resolve() }
    })

    const result = await createApiRemoteAgentResolver(ctx, { handles: new ApiRemoteAgentHandles(ctx) })(sessionId)

    expect(result).toMatchObject({ agent: { id: sessionId } })
    expect(resume).toHaveBeenCalledWith({ resumeSessionId: sessionId })
    await ctx.fiber.dispose()
  })

  it('rejects a subagent Session published after durable inspection', async () => {
    const ctx = await createContext()
    const sessionId = sid('owned-attach-race')
    const meta = header(sessionId)
    provideSession(ctx, meta, () => {
      ctx.sessions.create(sessionId, { meta: { cwd: '/proj', origin: 'subagent' } })
      return Promise.resolve({ meta, events: [] })
    })
    const resume = vi.spyOn(ctx.agents, 'resume')

    const result = await createApiRemoteAgentResolver(ctx, { handles: new ApiRemoteAgentHandles(ctx) })(sessionId)

    expect(result).toMatchObject({ error: { code: 'agent-busy' } })
    expect(resume).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('reclassifies failed resumes after a live or attached subagent wins publication', async () => {
    for (const winner of ['agent', 'session'] as const) {
      const ctx = await createContext()
      const sessionId = sid(`owned-${winner}-resume-race`)
      const meta = header(sessionId)
      provideSession(ctx, meta, () => Promise.resolve({ meta, events: [] }))
      vi.spyOn(ctx.agents, 'resume').mockImplementationOnce(async () => {
        const session = ctx.sessions.create(sessionId, { meta: { cwd: '/proj', origin: 'subagent' } })
        if (winner === 'agent') ctx.agents.register(stubAgent(ctx, session))
        throw new Error('session id already published')
      })

      const result = await createApiRemoteAgentResolver(ctx, { handles: new ApiRemoteAgentHandles(ctx) })(sessionId)

      expect(result).toMatchObject({ error: { code: 'agent-busy' } })
      await ctx.fiber.dispose()
    }
  })

  it('uses the shared cold-resume policy for the Agent Host Context', async () => {
    const ctx = await createContext()
    const sessionId = sid('context-cold-resume')
    const meta = header(sessionId)
    let published: Session | undefined
    provideSession(ctx, meta, () => {
      published = ctx.sessions.create(sessionId, { meta: { cwd: '/proj' } })
      return Promise.resolve({ meta, events: [] })
    })
    const agentCtx = ctx.extend()
    vi.spyOn(ctx.agents, 'resume').mockImplementation(async () => {
      if (published === undefined) throw new Error('Session was not published')
      return { agent: stubAgent(agentCtx, published), dispose: () => Promise.resolve() }
    })
    const defaultProvider = ctx.typert.contexts.getHost('agent')
    createApiRemoteAgentResolver(ctx, { handles: new ApiRemoteAgentHandles(ctx) })
    await vi.waitFor(() => { expect(ctx.typert.contexts.getHost('agent')).not.toBe(defaultProvider) })
    const provider = ctx.typert.contexts.getHost('agent')
    if (provider === undefined) throw new Error('Agent Host Context provider was not mounted')

    await expect(provider.resolve(sessionId)).resolves.toBe(agentCtx)
    await ctx.fiber.dispose()
  })

  it('applies the subagent ownership fence to the Agent Host Context', async () => {
    const ctx = await createContext()
    const sessionId = sid('context-owned-subagent')
    const session = ctx.sessions.create(sessionId, { meta: { cwd: '/proj', origin: 'subagent' } })
    ctx.agents.register(stubAgent(ctx.extend(), session))
    const defaultProvider = ctx.typert.contexts.getHost('agent')
    createApiRemoteAgentResolver(ctx, { handles: new ApiRemoteAgentHandles(ctx) })
    await vi.waitFor(() => { expect(ctx.typert.contexts.getHost('agent')).not.toBe(defaultProvider) })
    const provider = ctx.typert.contexts.getHost('agent')
    if (provider === undefined) throw new Error('Agent Host Context provider was not mounted')

    const resolution = provider.resolve(sessionId)
    await expect(resolution).rejects.toBeInstanceOf(TypertLookupFailure)
    await expect(resolution).rejects.toMatchObject({ failure: { code: 'agent-busy' } })
    await ctx.fiber.dispose()
  })
})

describe('API Remote agent handles', () => {
  function handleFor(ctx: Context, id: string, events: string[]) {
    const agent = stubAgent(ctx.extend(), ctx.sessions.create(sid(id), { meta: { cwd: '/proj' } }))
    return { agent, dispose: vi.fn(() => { events.push(`dispose ${id}`); return Promise.resolve() }) }
  }

  it('drains the continuable forest of a held agent, then disposes it once', async () => {
    const ctx = await createContext()
    const events: string[] = []
    const drainContinuableDescendants = vi.fn((parents: readonly Agent[]) => {
      events.push(`drain ${parents.map(parent => parent.id).join(',')}`)
      return Promise.resolve()
    })
    ctx.provide('subagents', { drainContinuableDescendants } as never)
    const handles = new ApiRemoteAgentHandles(ctx)
    const handle = handleFor(ctx, 'archived', events)

    expect(handles.retain(handle)).toBe(handle.agent)
    await handles.dispose(sid('archived'))
    await handles.dispose(sid('archived'))
    await handles.dispose(sid('never-held'))
    expect(events).toEqual(['drain archived', 'dispose archived'])
    await ctx.fiber.dispose()
  })

  it('disposes the agent when its continuable teardown fails, and logs the failure', async () => {
    const ctx = await createContext()
    const events: string[] = []
    ctx.provide('subagents', { drainContinuableDescendants: () => Promise.reject(new Error('child stuck')) } as never)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const handles = new ApiRemoteAgentHandles(ctx)
    handles.retain(handleFor(ctx, 'archived', events))

    await handles.dispose(sid('archived'))
    expect(events).toEqual(['dispose archived'])
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "session 'archived' continuable subagent teardown failed: Error: child stuck",
    )
    await ctx.fiber.dispose()
  })

  it('releases a handle whose exact agent another owner disposed', async () => {
    const ctx = await createContext()
    const events: string[] = []
    const handles = new ApiRemoteAgentHandles(ctx)
    const held = handleFor(ctx, 'kept', events)
    handles.retain(held)

    // A different agent instance on the held id leaves the handle in place.
    ctx.emit('agent/disposed', { agent: stubAgent(ctx.extend(), held.agent.session) })
    ctx.emit('agent/disposed', { agent: handles.retain(handleFor(ctx, 'released-again', events)) })
    await handles.dispose(sid('released-again'))
    await handles.dispose(sid('kept'))
    expect(events).toEqual(['dispose kept'])
    await ctx.fiber.dispose()
  })

  it('holds the handle of an agent the resolver resumes', async () => {
    const ctx = await createContext()
    const sessionId = sid('resumed-and-archived')
    const meta = header(sessionId)
    provideSession(ctx, meta, () => Promise.resolve({ meta, events: [] }))
    const dispose = vi.fn(() => Promise.resolve())
    vi.spyOn(ctx.agents, 'resume').mockImplementation(() => Promise.resolve({
      agent: stubAgent(ctx.extend(), ctx.sessions.create(sessionId, { meta: { cwd: '/proj' } })),
      dispose,
    }))
    const handles = new ApiRemoteAgentHandles(ctx)

    const result = await createApiRemoteAgentResolver(ctx, { handles })(sessionId)
    expect(result).toHaveProperty('agent')
    await handles.dispose(sessionId)
    expect(dispose).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('serves a live archived agent but never cold-resumes an archived session', async () => {
    const ctx = await createContext()
    const coldId = sid('archived-cold')
    const liveId = sid('archived-live')
    const meta = header(coldId)
    provideSession(ctx, meta, () => Promise.resolve({ meta, events: [] }))
    const resume = vi.spyOn(ctx.agents, 'resume')
    const live = stubAgent(ctx.extend(), ctx.sessions.create(liveId, { meta: { cwd: '/proj' } }))
    ctx.agents.register(live)
    const resolve = createApiRemoteAgentResolver(ctx, { handles: new ApiRemoteAgentHandles(ctx), archived: () => true })

    expect(await resolve(coldId)).toEqual({
      error: { code: 'session-not-found', message: 'session "archived-cold" is archived', details: { sessionId: coldId } },
    })
    expect(resume).not.toHaveBeenCalled()
    expect(await resolve(liveId)).toEqual({ agent: live })
    await ctx.fiber.dispose()
  })

  it('disposes a resume that completes after its session is archived', async () => {
    const ctx = await createContext()
    const sessionId = sid('archived-mid-resume')
    const meta = header(sessionId)
    provideSession(ctx, meta, () => Promise.resolve({ meta, events: [] }))
    let archived = false
    const dispose = vi.fn(() => Promise.resolve())
    vi.spyOn(ctx.agents, 'resume').mockImplementation(() => {
      archived = true
      return Promise.resolve({ agent: stubAgent(ctx.extend(), ctx.sessions.create(sessionId, { meta: { cwd: '/proj' } })), dispose })
    })
    const handles = new ApiRemoteAgentHandles(ctx)

    expect(await createApiRemoteAgentResolver(ctx, { handles, archived: () => archived })(sessionId)).toEqual({
      error: { code: 'session-not-found', message: 'session "archived-mid-resume" is archived', details: { sessionId } },
    })
    expect(dispose).toHaveBeenCalledOnce()
    await handles.dispose(sessionId)
    expect(dispose).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('logs a rejected disposal once and does not retry it', async () => {
    const ctx = await createContext()
    const handles = new ApiRemoteAgentHandles(ctx)
    const agent = stubAgent(ctx.extend(), ctx.sessions.create(sid('stuck'), { meta: { cwd: '/proj' } }))
    ctx.agents.register(agent)
    const dispose = vi.fn(() => Promise.reject(new Error('loop stuck')))
    handles.retain({ agent, dispose })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})

    await handles.dispose(sid('stuck'))
    await handles.dispose(sid('stuck'))
    expect(dispose).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledExactlyOnceWith("session 'stuck' could not dispose its agent: Error: loop stuck")
    await ctx.fiber.dispose()
  })

  it('keeps the archived refusal and logs when disposing the agent resumed during the archive fails', async () => {
    const ctx = await createContext()
    const sessionId = sid('archived-dispose-fails')
    const meta = header(sessionId)
    provideSession(ctx, meta, () => Promise.resolve({ meta, events: [] }))
    let archived = false
    vi.spyOn(ctx.agents, 'resume').mockImplementation(() => {
      archived = true
      return Promise.resolve({
        agent: stubAgent(ctx.extend(), ctx.sessions.create(sessionId, { meta: { cwd: '/proj' } })),
        dispose: () => Promise.reject(new Error('loop stuck')),
      })
    })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const handles = new ApiRemoteAgentHandles(ctx)

    expect(await createApiRemoteAgentResolver(ctx, { handles, archived: () => archived })(sessionId)).toEqual({
      error: { code: 'session-not-found', message: 'session "archived-dispose-fails" is archived', details: { sessionId } },
    })
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "session 'archived-dispose-fails' could not dispose its agent: Error: loop stuck",
    )
    await ctx.fiber.dispose()
  })

  it('publishes no agent for a session archived while its resume was being prepared', async () => {
    const ctx = await createContext()
    const sessionId = sid('archived-during-setup')
    const meta = header(sessionId)
    provideSession(ctx, meta, () => Promise.resolve({ meta, events: [] }))
    let archived = false
    const resume = vi.spyOn(ctx.agents, 'resume')
    const resolve = createApiRemoteAgentResolver(ctx, {
      handles: new ApiRemoteAgentHandles(ctx),
      archived: () => archived,
      setup: () => {
        archived = true
        return () => {}
      },
    })

    expect(await resolve(sessionId)).toEqual({
      error: { code: 'session-not-found', message: 'session "archived-during-setup" is archived', details: { sessionId } },
    })
    expect(resume).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('holds a resumed handle before its last archive check, so an archive landing at that check disposes it', async () => {
    const ctx = await createContext()
    const sessionId = sid('archived-after-check')
    const meta = header(sessionId)
    provideSession(ctx, meta, () => Promise.resolve({ meta, events: [] }))
    const dispose = vi.fn(() => Promise.resolve())
    let resumed = false
    vi.spyOn(ctx.agents, 'resume').mockImplementation(() => {
      resumed = true
      return Promise.resolve({
        agent: stubAgent(ctx.extend(), ctx.sessions.create(sessionId, { meta: { cwd: '/proj' } })),
        dispose,
      })
    })
    const handles = new ApiRemoteAgentHandles(ctx)
    let archiveLanded = false
    // The predicate stands in for an archive that disposes from inside the
    // check after the resume: the store must already hold the handle for that
    // disposal to find it. The Host's predicate only reads the archive set, so
    // in production the order matters because the refusal itself disposes
    // through the store.
    const archived = (): boolean => {
      if (resumed && !archiveLanded) {
        archiveLanded = true
        void handles.dispose(sessionId)
      }
      return false
    }

    expect(await createApiRemoteAgentResolver(ctx, { handles, archived })(sessionId)).toHaveProperty('agent')
    expect(dispose).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })
})
