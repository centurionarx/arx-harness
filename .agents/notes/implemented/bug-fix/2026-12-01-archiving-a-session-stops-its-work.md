# Agent Note: Archiving a session stops its work

Status: implemented

## Problem

The [archive set](../feature/2026-07-31-session-archive-global-set.md) only hid a session. `WorkspaceRegistry.archiveSession` added the id to the durable set and returned, and the `workspace.archiveSession` RPC relayed to it without touching the agent. A session archived in the middle of a turn kept running: the agent loop went on requesting the model, its tool subprocesses kept running, and its background jobs went on, all without any sign in the interface, because grouping surfaces no longer showed the session. An idle archived session could also start new turns later: a continuable background subagent delivers a follow-up to its parent when it settles, and a Schedule reminder does the same when it falls due.

## Decision

- [`WorkspaceRegistry.archiveSession`](../../../../packages/workspace/workspace/src/index.ts) stops a live session's work on every call, before it writes the archive:
  - it calls `agent.cancel({ kind: 'user' })` on the session's live agent. The active turn aborts its model request and tool calls and ends with a cancelled `turn/end` in the session log. Unlike `sessions.cancel`, which keeps the inbox, the archive also drops queued and steering messages, so no new turn starts from them;
  - it then kills every running job the session owns, through `ctx.jobs` when that service is mounted, with the reason `session archived`. A kill that throws is logged as a warning, leaves that job running, and does not stop the other kills or the archive write.
- A session without a live agent, persisted only, has nothing to stop.
- The cancellation and the kills are requested before the archive is written, so no new step or turn starts once a client sees the session archived; the cancelled turn ends asynchronously and its `turn/end` can follow the published archive. A storage failure leaves the session visible with its work already stopped, and a repeated archive completes it.
- An already archived id stops the work of a live session again and resolves without writing.
- A subagent child session is only hidden. Its header origin is `subagent`, or its live agent was created by its parent session's live agent; its parent owns its lifecycle, the same fence `sessions.cancel` applies through `hasApiRemoteSubagentOwner`. The registry repeats that check instead of importing it, because `@arx-ai/arx-api-remotes` is a Remote assembly above the workspace domain.
- The registry cannot dispose an agent, because only an agent's creator holds its `AgentHandle`. The Host that created it does that part:
  - [`ApiRemoteAgentHandles`](../../../../packages/api/remotes/src/agent-lookup.ts) holds the handle of every session agent the [API Proxy](../../../../packages/host/apiproxy/src/api-proxy.ts) creates, resumes, or forks, and the shared resolver's cold resumes. It releases a handle when another owner disposes that exact agent. Subagent children are created by their parents and are never held;
  - after the registry writes the archive, the `workspace.archiveSession` handler calls `ApiRemoteAgentHandles.dispose`. It first drains the session's continuable subagents child-first through `subagents.drainContinuableDescendants`, as the ACP session close does, because those children belong to the subagent continuation manager rather than to the parent's scope. It then disposes the agent, which stops its loop and the jobs and schedules its scope owns and removes its session from the live store. A drained child's settlement notice reaches the closing parent without a wake and is cleared with its inbox. A failed drain or disposal is logged, and the archive still answers, because it is already durable;
  - the handle leaves the store before disposal starts, so a rejected disposal is logged and not retried: the agent registry has already detached the agent;
  - generic routing does not resume an archived session. The shared resolver refuses before it reads persistence, and an explicit-id `session.create` refuses before it resumes or creates anything, so an archived blank session without a log gets no new agent either. After a resume, `resumeApiRemoteSession` holds the handle and checks again, disposing an agent whose session was archived while the resume was in flight, because that archive found no agent to stop. Each refusal answers `session-not-found`, also when that disposal fails. Without this, the Web client's own `commands/list` for the session it had open resumed the archived session right after the archive, and the resume re-armed its durable reminder.
- `@arx-ai/arx-workspace` gains peer dependencies on `@arx-ai/arx-agent` and `@arx-ai/arx-jobs`; neither depends on the workspace package.
- No event type changes: the cancellation reuses the user cause, and a drained child ends with the parent cause.
- Evidence:
  - [workspace.spec.ts](../../../../packages/workspace/workspace/tests/workspace.spec.ts) checks that archiving cancels the turn before the archive is written and then kills only the session's running jobs, archives and kills the remaining jobs when one kill throws, stops a reopened session whose id is already archived without writing, leaves subagent child sessions and sessions without a live agent alone, and cancels the turn when no job registry is mounted. On the earlier source the ordering, throwing-kill, re-archive, and subagent cases fail;
  - [agent-lookup.spec.ts](../../../../packages/api/remotes/tests/agent-lookup.spec.ts) checks that a held agent's continuable forest drains before its single disposal, that a failed drain is logged and disposal proceeds, that a rejected disposal is reported once and not retried, that a handle is released only when its exact agent is disposed elsewhere, that resumed handles are held, that an archived cold session is never resumed while a live archived agent is still served, and that a resume completing after its session was archived is disposed and refused even when that disposal fails;
  - [api-proxy-workspace.spec.ts](../../../../packages/host/apiproxy/tests/api-proxy-workspace.spec.ts) archives through the real RPC and observes the cancel, then the drain while the agent is still live, then the disposal; a later `sessions.models` answers that the session is archived; a subagent child keeps its agent; and a failed disposal is logged while the archive answers. The disposal and logging cases fail on the source before this change. [api-proxy-fork.spec.ts](../../../../packages/host/apiproxy/tests/api-proxy-fork.spec.ts) disposes an archived forked child, and [api-proxy-cold.spec.ts](../../../../packages/host/apiproxy/tests/api-proxy-cold.spec.ts) refuses an explicit-id create of an archived session, persisted or without a log, without resuming or creating an agent;
  - the keyless web scenario [archive-running-turn](../../../../apps/web/tests/archive-running-turn.e2e.ts) replays one model call that starts a background Bash job and a foreground Bash call that waits, archives the session from its row menu while both run, and pins the log in [session-log.expected.txt](../../../../apps/web/tests/snapshots/archive-running-turn/session-log.expected.txt): the waiting call ends with `tool call aborted` and the turn ends aborted by the user, the job reaches `killed`, the agent is disposed, and no second model call is issued. With the work stop removed from the built registry, the turn never ends;
  - the keyless web scenario [archive-background-work](../../../../apps/web/tests/archive-background-work.e2e.ts) archives an idle session whose continuable child holds a model turn open and whose Schedule reminder is due 15 seconds later, and pins in [background-log.expected.txt](../../../../apps/web/tests/snapshots/archive-background-work/background-log.expected.txt) the child turn aborted by its parent and the parent's settlement notice cleared without a turn. Both agents are disposed and stay disposed past the reminder's due time. With the disposal removed from the built API Proxy, the parent stays live; without the resolver check, the client's lookup resumed it and the reminder opened a turn.

## Alternatives considered

**Stop the work only in the `workspace.archiveSession` RPC handler.** Other callers of the registry would still hide a running session; the registry keeps the cancel and kill, and the Host adds what only it can do.

**Dispose the agent without draining its continuable children.** The children belong to the subagent continuation manager, so they would keep running with no parent; their settlement notices would be dropped, but their model requests and tools would go on.

**Stop the Web client from reading an archived session.** Any client, tab, or Typert lookup reaching the shared resolver would still resume it; the decision is enforced where the resume happens.

**A new `archived` cancel cause.** It would change `AgentCancelCause` and the durable `turn/end` cause, which every SDK projects. Archiving is a user action, and the user cause already says the user stopped the turn.

**Keep queued work for an unarchive.** The agent would start the next queued turn as soon as the cancelled one settles, so the archived session would keep running.

**Kill jobs before cancelling the turn.** A kill that throws would then leave the turn running and the archive unwritten.

**Fail the archive when a kill or the disposal fails.** The session would stay visible with its turn already cancelled and the archive already durable, and the user could not hide it while the failure persists.

## Consequences

- Archiving a session through the API Proxy cancels its turn, kills its background jobs, ends its continuable subagents and schedules, and disposes its agent; its log shows the turn cancelled by the user and each child's turn ended by its parent.
- Queued and steering messages of an archived session are discarded.
- A job whose kill throws keeps running after the archive, with only a host log warning.
- An archived session is not resumed by generic routing; reads that need its agent answer `session-not-found`, while `session.list` and `session.history` still read it. Its durable Schedule records stay in the log, so an unarchive surface that resumes the session must decide whether its reminders re-arm.
- A caller of the registry outside the API Proxy stops the turn and jobs only; disposal needs the agent's creator. A session whose agent another Host package created, such as a webhook session, keeps its continuable subagents and schedules after an archive through the API Proxy.
- The archive answer waits for the drain and the disposal, with no time bound.
- A subagent child session that a user archives keeps running until its parent stops or cancels it.
