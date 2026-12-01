# Agent Note: Archiving a session stops its work

Status: implemented

## Problem

The [archive set](../feature/2026-07-31-session-archive-global-set.md) only hides a session. `WorkspaceRegistry.archiveSession` added the id to the durable set and returned, and the `workspace.archiveSession` RPC relays to it without touching the agent. A session archived in the middle of a turn kept running: the agent loop went on requesting the model, its tool subprocesses kept running, and its background jobs went on, all without any sign in the interface, because grouping surfaces no longer showed the session.

## Decision

- [`WorkspaceRegistry.archiveSession`](../../../../packages/workspace/workspace/src/index.ts) stops a live session's work before it writes the archive:
  - it kills every running job the session owns, through `ctx.jobs` when that service is mounted, with the reason `session archived`;
  - it calls `agent.cancel({ kind: 'user' })` on the session's live agent, the same cancellation the `session.cancel` RPC uses. The active turn aborts its model request and tool calls and ends with a cancelled `turn/end` in the session log, and queued and steering work is cleared so no new turn starts.
- A session without a live agent, persisted only, has nothing to stop.
- The enforcement sits in the registry operation, not in the RPC handler, so every caller of `archiveSession` stops the session's work. `@arx-ai/arx-workspace` gains peer dependencies on `@arx-ai/arx-agent` and `@arx-ai/arx-jobs`; neither depends on the workspace package.
- No event type changes: the cancellation reuses the user cause.
- Evidence:
  - [workspace.spec.ts](../../../../packages/workspace/workspace/tests/workspace.spec.ts) checks that archiving kills only the session's running jobs, cancels the turn before the archive is written, leaves a session without a live agent alone, and cancels the turn when no job registry is mounted;
  - [api-proxy-workspace.spec.ts](../../../../packages/host/apiproxy/tests/api-proxy-workspace.spec.ts) archives through the real RPC, session, agent, and workspace services and observes the cancellation. Both tests fail on the earlier source.

## Alternatives considered

**Cancel in the `workspace.archiveSession` RPC handler.** The handler lives in a file frozen for this work, and other callers of the registry would still hide a running session.

**A new `archived` cancel cause.** It would change `AgentCancelCause` and the durable `turn/end` cause, which every SDK projects. Archiving is a user action, and the user cause already says the user stopped the turn.

**Keep queued work for an unarchive.** The agent would start the next queued turn as soon as the cancelled one settles, so the archived session would keep running.

## Consequences

- Archiving a running session stops its model requests, tool processes, and background jobs; its log shows the turn cancelled by the user.
- Queued and steering messages of an archived session are discarded.
- A subagent child session that a user archives is cancelled like any other session.
