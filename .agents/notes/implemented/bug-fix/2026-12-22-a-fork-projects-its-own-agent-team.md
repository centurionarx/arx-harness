# Agent Note: A fork projects its own Agent Team

Status: implemented

## Problem

The runtime treats an ordinary session fork as the Lead of its own [Agent Team](../feature/2026-08-05-agent-teams.md) and writes its Team events with the fork's id. The `agentTeam` projection took the lead from `parentSession` for every session that has one. For a fork it therefore selected the source's Team, dropped the fork's own events, and reported a lead that is not the open session, so the Web Team action stayed hidden in the fork.

## Decision

- The projection takes `parentSession` as the lead only when the session header's origin is `subagent`. Every teammate is a continuable subagent and carries that origin. Any other session leads its own Team, and inherited events of the source's Team fold out by `TeamId`.
- `stateVersion` goes from 1 to 2, so a cached projection row that holds the source's Team for a fork is folded again from the log.
- The session log and the Team event format are unchanged.

## Testing

`projection.spec.ts` folds a source event and an own event over a fork header. The keyless Web scenario [agent-team-fork](../../../../apps/web/tests/agent-team-fork.e2e.ts) forks a seeded conversation under the [Agent Teams overlay](../../../../examples/web-agent-team/README.md), records one task in the fork, and pins the opened Team action. Both fail on the previous source.

## Alternatives considered

**Compare the lead in the Web action instead.** The projection would still drop the fork's events, so the action would have no roster or task to show.

## Consequences

- The first read of each session after the update folds its Team projection from the log once.
