# Agent Note: A fork is the root of its own subagent forest

Status: implemented

## Problem

`SessionHeader.parentSession` has two writers: an ordinary session fork records its source there, and a subagent child records its delegating parent. Only the child also carries `origin: 'subagent'`. The subagent runtime and the SDK server looked at `parentSession` alone and treated a fork as a subagent of its source:

- `SubagentContinuationManager.liveLineage` walked from a fork into its source. Draining the source, which [archiving](2026-12-01-archiving-a-session-stops-its-work.md) and an ACP close do, cancelled the background subagents of the fork, and later starts and deliveries in the fork failed with `DRAINING` for as long as the source's Agent stayed registered. The source was also accepted as an `ancestor` authority to interrupt the fork's children.
- The SDK JSON-RPC server sent `subagent.started` for every created session with a `parentSession`, so both SDK clients could place a fork inside its source's session tree.

## Decision

- `liveLineage` follows `parentSession` only from a session whose header origin is `subagent`. Drain selection, the admission cutoff, interrupt authority, and the no-wake rule for settlement notices all derive from that walk, so one condition corrects them.
- The SDK server sends `subagent.started` only for a session with that origin.
- The origin is sufficient evidence. Every in-process child, one-shot or continuable, is created with `childSessionMeta`, which stamps it; both persistence backends store and restore it; and it predates the first arx release (1.0.1), so no released build wrote a child without it. [Session listing](../architecture/2026-08-06-subagent-list-identity-projection.md) already relies on the same field.
- The session log format and `arx-session` are unchanged.

## Testing

- `continuation.spec.ts` drains a source while its fork has a running child: the child is not cancelled, the fork starts another, the source stays closed, and the source cannot interrupt the fork's child. `server.spec.ts` creates a child and a fork and expects one notification. Both fail on the previous source.
- The keyless Web scenario [archive-fork-source](../../../../apps/web/tests/archive-fork-source.e2e.ts) forks and archives through the session row menu and pins the held child still running, a later child completing, and its settlement notice opening a turn in the fork. With the origin condition removed from the built package, the held child is disposed.

## Alternatives considered

**Test the runtime owner with `ctx.agents.isOwnedBy`.** Continuable children are created through the manager's own scope, not their parent's, so the registry does not record the parent as their owner.

**Record a fork's source in a separate header field.** That changes the persisted format and every reader of fork lineage for a distinction the header already makes.

## Consequences

- Archiving or closing a conversation no longer affects the subagents of its forks; the fork's own teardown still drains them.
- A subagent of a subagent keeps its full ancestry, up to and including the first ordinary session.
- The experimental Agent Team projection still takes `parentSession` as the Team lead without testing the origin, so it drops the events of a Team that a fork creates. That defect is outside this decision.
- A JSON-RPC client that used `subagent.started` to discover ordinary forks no longer receives them.
