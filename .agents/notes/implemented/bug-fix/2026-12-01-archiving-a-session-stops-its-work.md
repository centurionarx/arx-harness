# Agent Note: Archiving a session stops its work

Status: implemented

## Problem

The [archive set](../feature/2026-07-31-session-archive-global-set.md) only hides a session. `WorkspaceRegistry.archiveSession` added the id to the durable set and returned, and the `workspace.archiveSession` RPC relays to it without touching the agent. A session archived in the middle of a turn kept running: the agent loop went on requesting the model, its tool subprocesses kept running, and its background jobs went on, all without any sign in the interface, because grouping surfaces no longer showed the session.

## Decision

- [`WorkspaceRegistry.archiveSession`](../../../../packages/workspace/workspace/src/index.ts) stops a live session's work on every call, before it writes the archive:
  - it calls `agent.cancel({ kind: 'user' })` on the session's live agent. The active turn aborts its model request and tool calls and ends with a cancelled `turn/end` in the session log. Unlike `sessions.cancel`, which keeps the inbox, the archive also drops queued and steering messages, so no new turn starts from them;
  - it then kills every running job the session owns, through `ctx.jobs` when that service is mounted, with the reason `session archived`. A kill that throws is logged as a warning, leaves that job running, and does not stop the other kills or the archive write.
- A session without a live agent, persisted only, has nothing to stop.
- An already archived id stops the work of a live session again and resolves without writing, so archiving a session that was reopened after its archive stops it.
- A subagent child session is only hidden. Its header origin is `subagent`, or its live agent was created by its parent session's live agent; its parent owns its lifecycle, the same fence `sessions.cancel` applies through `hasApiRemoteSubagentOwner`. The registry repeats that check instead of importing it, because `@arx-ai/arx-api-remotes` is a Remote assembly above the workspace domain.
- The enforcement sits in the registry operation, not in the RPC handler, so every caller of `archiveSession` stops the session's work. `@arx-ai/arx-workspace` gains peer dependencies on `@arx-ai/arx-agent` and `@arx-ai/arx-jobs`; neither depends on the workspace package.
- No event type changes: the cancellation reuses the user cause.
- Evidence:
  - [workspace.spec.ts](../../../../packages/workspace/workspace/tests/workspace.spec.ts) checks that archiving cancels the turn before the archive is written and then kills only the session's running jobs, archives and kills the remaining jobs when one kill throws, stops a reopened session whose id is already archived without writing, leaves subagent child sessions and sessions without a live agent alone, and cancels the turn when no job registry is mounted. On the earlier source the ordering, throwing-kill, re-archive, and subagent cases fail;
  - [api-proxy-workspace.spec.ts](../../../../packages/host/apiproxy/tests/api-proxy-workspace.spec.ts) archives through the real RPC, session, agent, and workspace services and observes the cancellation, which fails on the source before this change;
  - the keyless web scenario [archive-running-turn](../../../../apps/web/tests/archive-running-turn.e2e.ts) replays one model call that starts a background Bash job and a foreground Bash call that waits, archives the session from its row menu while both run, and pins the log in [session-log.expected.txt](../../../../apps/web/tests/snapshots/archive-running-turn/session-log.expected.txt): the waiting call ends with `tool call aborted` and the turn ends aborted by the user, the job is killed, and no second model call is issued. With the work stop removed from the built registry, the turn never ends.

## Alternatives considered

**Cancel in the `workspace.archiveSession` RPC handler.** The handler lives in a file frozen for this work, and other callers of the registry would still hide a running session.

**Dispose the archived session's agent.** Disposal would also stop continuable background subagents and scheduled reminders, but only the creator of the agent handle may dispose it, and that creator is the API proxy, a file frozen for this work. It stays open as the complete fix.

**A new `archived` cancel cause.** It would change `AgentCancelCause` and the durable `turn/end` cause, which every SDK projects. Archiving is a user action, and the user cause already says the user stopped the turn.

**Keep queued work for an unarchive.** The agent would start the next queued turn as soon as the cancelled one settles, so the archived session would keep running.

**Kill jobs before cancelling the turn.** A kill that throws would then leave the turn running and the archive unwritten.

**Fail the archive when a kill throws.** The session would stay visible with its turn already cancelled, and the user could not hide it while the job's producer keeps refusing.

## Consequences

- Archiving a running session cancels its turn and kills its background jobs; its log shows the turn cancelled by the user.
- Queued and steering messages of an archived session are discarded.
- A job whose kill throws keeps running after the archive, with only a host log warning.
- A continuable background subagent of the archived session keeps running after the cancel; when it settles it delivers a follow-up to its parent, and a scheduled reminder does the same, so either can start a new turn in the archived session until the agent is disposed on archive.
- A subagent child session that a user archives keeps running until its parent stops or cancels it.
