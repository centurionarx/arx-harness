/** Host BFF policy for resolving Remote Agent and Session identities. */

import type { Context } from '@arx-ai/cordis'
import type { Agent, AgentHandle, AgentOptions, AgentSetup } from '@arx-ai/arx-agent'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@arx-ai/arx-session'
import type {} from '@arx-ai/arx-session-persistence'
import { TypertLookupFailure } from '@arx-ai/arx-typert-protocol'
import type {} from '@arx-ai/arx-typert-registry'

/** Caller-facing failures preserved by the Gateway's RPC adapter. */
export type ApiRemoteLookupError =
  | { readonly code: 'agent-busy'; readonly message: string; readonly details: { readonly reason: string } }
  | { readonly code: 'session-not-found'; readonly message: string; readonly details: { readonly sessionId: SessionId } }
  | { readonly code: 'internal'; readonly message: string; readonly details: Record<never, never> }

/** Result of resolving one session identity to its live Agent. */
export type ApiRemoteAgentResult =
  | { readonly agent: Agent }
  | { readonly error: ApiRemoteLookupError }

/**
 * The one teardown method of the subagent seam this package reads,
 * structurally: an absent `subagents` service means nothing continuable was
 * materialized.
 */
interface ContinuableDrain {
  /**
   * Close admission below exact host-owned parents, then dispose only their
   * continuable descendants child-first.
   */
  drainContinuableDescendants(parents: readonly Agent[]): Promise<void>
}

/**
 * The dispose capabilities of the session agents a Host creates, resumes, or
 * forks through generic routing, keyed by session id. A subagent child is
 * created by its parent agent and is never held here. A handle leaves the
 * store when its agent is disposed by any owner, so a later agent on the same
 * id is never torn down through a stale handle.
 */
export class ApiRemoteAgentHandles {
  readonly #handles = new Map<SessionId, AgentHandle>()
  readonly #ctx: Context

  /**
   * Release handles whose agents another owner disposed.
   * @param ctx - Host Context that receives `agent/disposed` and may carry `subagents`.
   */
  constructor(ctx: Context) {
    this.#ctx = ctx
    ctx.on('agent/disposed', ({ agent }) => {
      if (this.#handles.get(agent.id)?.agent === agent) this.#handles.delete(agent.id)
    })
  }

  /**
   * Hold the handle of an agent the Host just created or resumed.
   * @param handle - the owner handle returned by `ctx.agents`.
   * @returns the handle's agent.
   */
  retain(handle: AgentHandle): Agent {
    this.#handles.set(handle.agent.id, handle)
    return handle.agent
  }

  /**
   * Dispose the held agent of one session. Its continuable subagent forest is
   * drained child-first before the agent, because those children belong to
   * the subagent continuation manager rather than to the agent's scope; a
   * drain failure is logged and disposal proceeds. Disposal then stops the
   * loop and the jobs and schedules the agent's scope owns, and removes the
   * session from the live store. The handle leaves this store before
   * disposal starts, so a rejected disposal reaches the caller and is not
   * retried. Resolves without effect when no handle is held for the id.
   * @param sessionId - the session whose agent is torn down.
   * @returns resolution once the agent is disposed.
   */
  async dispose(sessionId: SessionId): Promise<void> {
    const handle = this.#handles.get(sessionId)
    if (handle === undefined) return
    this.#handles.delete(sessionId)
    const subagents = this.#ctx.get('subagents') as ContinuableDrain | undefined
    if (subagents !== undefined) {
      try {
        await subagents.drainContinuableDescendants([handle.agent])
      } catch (error: unknown) {
        this.#ctx.logger.warn(`session '${sessionId}' continuable subagent teardown failed: ${String(error)}`)
      }
    }
    await handle.dispose()
  }
}

/** Resume configuration supplied by the owning Host composition. */
export interface ApiRemoteAgentOptions {
  /** Read the per-Agent defaults when a cold identity must resume. */
  readonly agentOptions?: () => AgentOptions
  /** Holds the handle of every agent this resolver resumes; without it the handle is dropped. */
  readonly handles?: ApiRemoteAgentHandles
  /**
   * Whether a session is archived. An archived session without a live agent is
   * not cold-resumed: resuming it would re-arm work its archive stopped, such
   * as a durable reminder, so lookups answer `session-not-found`.
   * @param sessionId - the identity about to be resumed.
   * @returns true when the identity is in the Host's archive set.
   */
  readonly archived?: (sessionId: SessionId) => boolean
  /**
   * Build the Host-specific Agent-scope composition completed before
   * publication. Keyed by the resumed session itself because what a Host
   * installs may depend on what that session recorded: an agent preset fixes
   * the tools its history was produced under, so rebuilding it under another
   * composition would replay tool calls the agent can no longer make. The
   * events come along because a session's own record of such a choice may be
   * an event rather than a header field.
   * @param session - the resumed session's persisted header and event log.
   * @returns the Agent-scope setup to run before publication.
   */
  readonly setup?: (
    session: { meta: SessionHeader; events: readonly SessionEvent[] },
  ) => AgentSetup | Promise<AgentSetup>
}

/** Cold identity absent from the durable session store. */
export class ApiRemoteSessionNotFound extends Error {}

/** Cold identity in the Host's archive set, which generic routing does not resume. */
export class ApiRemoteArchivedSession extends ApiRemoteSessionNotFound {
  /**
   * Construct the archived-session refusal.
   * @param sessionId - the archived identity.
   * @param options - the failure of disposing an agent resumed during the archive, as `cause`.
   */
  constructor(readonly sessionId: SessionId, options?: ErrorOptions) {
    super(`session "${sessionId}" is archived`, options)
  }
}

/**
 * Resume one cold session, then refuse it if it was archived meanwhile.
 * Callers refuse an already archived session before they start; this check
 * covers an archive that lands while the resume is in flight, which finds no
 * agent to stop. The resumed handle is held before the check, so an archive
 * that lands after it finds the handle in `handles`; a session archived by the
 * check has its agent disposed before the refusal.
 * @param sessionId - the identity to resume.
 * @param archived - the Host's archive-set membership test, when the Host has one.
 * @param resume - performs the resume and returns the owner handle.
 * @param handles - the Host's handle store, which keeps the resumed handle; without it the handle is dropped.
 * @returns the resumed agent.
 * @throws {@link ApiRemoteArchivedSession} when the session was archived during the resume,
 *   with a failed disposal as its `cause`.
 */
export async function resumeApiRemoteSession(
  sessionId: SessionId,
  archived: ((sessionId: SessionId) => boolean) | undefined,
  resume: () => Promise<AgentHandle>,
  handles?: ApiRemoteAgentHandles,
): Promise<Agent> {
  const handle = await resume()
  const agent = handles === undefined ? handle.agent : handles.retain(handle)
  if (archived?.(sessionId) !== true) return agent
  try {
    await (handles === undefined ? handle.dispose() : handles.dispose(sessionId))
  } catch (error: unknown) {
    throw new ApiRemoteArchivedSession(sessionId, { cause: error })
  }
  throw new ApiRemoteArchivedSession(sessionId)
}

/** Session identity whose lifecycle belongs to subagent routing. */
export class ApiRemoteSubagentSessionOwnership extends Error {
  /**
   * Construct the ownership fence.
   * @param sessionId - identity reserved to subagent routing.
   */
  constructor(readonly sessionId: SessionId) {
    super(`session "${sessionId}" is a subagent session; use subagent delivery`)
  }
}

/**
 * Test whether generic Host routing must leave an identity to subagent routing.
 * @param ctx - Host Context carrying the live Agent registry.
 * @param session - attached or live Session metadata.
 * @param agent - live Agent when one is registered.
 * @returns whether generic Remote and legacy API calls must reject the identity.
 */
export function hasApiRemoteSubagentOwner(
  ctx: Context,
  session: Pick<Session, 'header'>,
  agent: Agent | undefined,
): boolean {
  if (session.header.origin === 'subagent') return true
  const parentId = session.header.parentSession
  if (parentId === undefined || agent === undefined) return false
  const parent = ctx.agents.get(parentId)
  return parent !== undefined && ctx.agents.isOwnedBy(agent.id, parent)
}

/**
 * Build the stable caller-facing ownership rejection.
 * @param sessionId - identity reserved to subagent routing.
 * @returns the existing `agent-busy` RPC shape.
 */
export function apiRemoteSubagentOwnershipError(sessionId: SessionId): ApiRemoteLookupError {
  return {
    code: 'agent-busy',
    message: `session "${sessionId}" is owned by subagent routing`,
    details: { reason: 'use subagent delivery for this child session' },
  }
}

/**
 * Inspect one cold served session without repairing, resuming, or publishing it.
 * @param ctx - Host Context carrying the optional persistence provider.
 * @param sessionId - durable identity to inspect.
 * @returns detached metadata and events for a servable session.
 * @throws {@link ApiRemoteSessionNotFound} when the identity has no project-backed session.
 */
export async function inspectApiRemoteSession(
  ctx: Context,
  sessionId: SessionId,
): Promise<{ meta: SessionHeader; events: SessionEvent[] }> {
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) {
    throw new Error('session persistence is not configured (load a arx-session-persistence backend)')
  }
  const meta = (await persistence.list()).find(candidate => candidate.id === sessionId)
  if (meta === undefined || meta.cwd === undefined) {
    throw new ApiRemoteSessionNotFound(`session "${sessionId}" not found`)
  }
  const inspected = await persistence.inspect(sessionId)
  if (inspected.meta.cwd === undefined) {
    throw new ApiRemoteSessionNotFound(`session "${sessionId}" not found`)
  }
  return { meta: inspected.meta, events: [...inspected.events] }
}

/**
 * Create the Host's shared Agent resolver and configure Agent/Session Typert lookups.
 * Live Agents are reused, ordinary cold sessions resume once per identity,
 * archived cold sessions answer `session-not-found` when `archived` is given,
 * and subagent-owned identities retain the legacy `agent-busy` fence.
 * @param ctx - owning Host Context.
 * @param options - defaults and Agent-scope setup used only for cold resume.
 * @returns resolver shared by legacy API Proxy methods and Typert lookups.
 */
export function createApiRemoteAgentResolver(
  ctx: Context,
  options: ApiRemoteAgentOptions,
): (sessionId: SessionId) => Promise<ApiRemoteAgentResult> {
  const resumes = new Map<SessionId, Promise<Agent>>()

  const fencedLiveAgent = (sessionId: SessionId): ApiRemoteAgentResult | undefined => {
    const live = ctx.agents.get(sessionId)
    if (live === undefined) return undefined
    if (hasApiRemoteSubagentOwner(ctx, live.session, live)) {
      return { error: apiRemoteSubagentOwnershipError(sessionId) }
    }
    return { agent: live }
  }

  const agentFor = async (sessionId: SessionId): Promise<ApiRemoteAgentResult> => {
    const fenced = fencedLiveAgent(sessionId)
    if (fenced !== undefined) return fenced
    const attached = ctx.sessions.get(sessionId)
    if (attached !== undefined && hasApiRemoteSubagentOwner(ctx, attached, undefined)) {
      return { error: apiRemoteSubagentOwnershipError(sessionId) }
    }
    let resume = resumes.get(sessionId)
    if (resume === undefined) {
      resume = (async () => {
        try {
          // Checked before the inspection as well, so an archived identity
          // costs no persistence read.
          if (options.archived?.(sessionId) === true) throw new ApiRemoteArchivedSession(sessionId)
          const inspected = await inspectApiRemoteSession(ctx, sessionId)
          if (hasApiRemoteSubagentOwner(ctx, { header: inspected.meta }, undefined)) {
            throw new ApiRemoteSubagentSessionOwnership(sessionId)
          }
          // Built from the inspected session before the published re-checks
          // below, so those stay adjacent to `resume` and a Host setup that
          // awaits (composing a preset, say) does not widen the collision
          // window.
          const setup = options.setup === undefined ? undefined : await options.setup(inspected)
          const publishedSession = ctx.sessions.get(sessionId)
          const publishedAgent = ctx.agents.get(sessionId)
          if (publishedSession !== undefined
            && hasApiRemoteSubagentOwner(ctx, publishedSession, publishedAgent)) {
            throw new ApiRemoteSubagentSessionOwnership(sessionId)
          }
          return await resumeApiRemoteSession(sessionId, options.archived, () => ctx.agents.resume({
            resumeSessionId: sessionId,
            ...options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions() },
            ...setup === undefined ? {} : { setup },
          }), options.handles)
        } finally {
          resumes.delete(sessionId)
        }
      })()
      resumes.set(sessionId, resume)
    }
    try {
      return { agent: await resume }
    } catch (error: unknown) {
      if (error instanceof ApiRemoteSessionNotFound) {
        return { error: { code: 'session-not-found', message: error.message, details: { sessionId } } }
      }
      if (error instanceof ApiRemoteSubagentSessionOwnership) {
        return { error: apiRemoteSubagentOwnershipError(error.sessionId) }
      }
      const fenced = fencedLiveAgent(sessionId)
      if (fenced !== undefined) return fenced
      const attached = ctx.sessions.get(sessionId)
      if (attached !== undefined && hasApiRemoteSubagentOwner(ctx, attached, undefined)) {
        return { error: apiRemoteSubagentOwnershipError(sessionId) }
      }
      return {
        error: {
          code: 'internal',
          message: `resume failed for session "${sessionId}": ${String(error)}`,
          details: {},
        },
      }
    }
  }

  ctx.inject(['typert'], (typeCtx) => {
    const resolveAgent = async (sessionId: SessionId): Promise<Agent> => {
      const found = await agentFor(sessionId)
      if ('error' in found) throw new TypertLookupFailure(found.error)
      return found.agent
    }
    typeCtx.typert.lookups.configure('agent', resolveAgent)
    typeCtx.typert.lookups.configure('session', async sessionId => (await resolveAgent(sessionId)).session)
    typeCtx.typert.contexts.configureHost('agent', async sessionId => (await resolveAgent(sessionId)).ctx)
  })

  return agentFor
}
