# Agent Note: Completion wakes are bounded by chain depth

Status: implemented

## Problem

[`tool-jobs`](../../../../packages/jobs/tool-jobs/src/index.ts) bounded completion wakes with one counter per owner: each turn a completion notice opened on an idle owner spent one unit of `maxConsecutiveWakes` (default 3), and only a claimed user message refilled it. The counter did not distinguish the self-exciting chain it was meant to stop from independent work. When one user turn started four background jobs and they settled one at a time while the owner was idle, the first three opened turns and the fourth notice was injected. An injected notice waits in the owner's logged inbox until other input opens a turn, so an unattended agent never acted on the fourth result.

## Decision

The limit applies to the depth of the chain, not to the number of wakes. A job started outside a completion-opened turn has depth 0. A job started in the turn that a depth-`d` job's notice opened has depth `d + 1`. A settled job wakes its idle owner only while its depth is below `maxConsecutiveWakes`; otherwise its notice is injected as before. Claiming a user-authored message returns the owner to depth 0; claiming plugin input does not.

The plugin records state at three points, all under `wakeup` delivery only:

- When it sends a wake notice, it records the depth the notice's turn will have, keyed by message id.
- When the owner claims that notice (`agent/inbox/claimed`), the owner's turn takes that depth. A discarded notice (`agent/inbox/discarded`) is forgotten.
- When a job becomes visible through `onJobsChanged`, which the registry calls synchronously at registration, the job takes the depth of the owner's latest turn.

The field keeps its name, default, `Config` validation, and safe-integer check, so existing cordis.yml values stay valid. A value of 3 stops the same runaway chain at the same link as before.

## Alternatives considered

- **No limit.** Every notice reaches the model, but a woken turn that starts a job whose completion wakes it again loops with nobody watching, one model request per link.
- **A larger default count.** Any count fails the same way for a turn that starts more independent jobs than the count.
- **Refill the count when a woken turn starts no job.** This needs turn-end tracking and still charges independent jobs to one counter; depth attaches the cause to the job that carries it.

## Consequences

N independent jobs that settle while the owner is idle open up to N turns, one model request each. The model chose to start those jobs, so the cost is bounded by its own fan-out. Jobs that settle while a turn runs are still injected into that turn and cost no extra request. `arx run` still terminates: every chain stops at the depth limit and the fan-out at each depth is finite.

Two limits remain and are listed in the [package README](../../../../packages/jobs/tool-jobs/README.md#known-limitations-and-deferred-work):

- Depth lives only in memory. A resumed session, a replacement agent, or a remounted plugin starts every job at depth 0, so a chain that crosses a resume or reload gets a fresh limit. The counter it replaces had the same property.
- A job started outside any turn, for example by a host while the owner is idle, inherits the depth of the owner's latest turn, because the plugin cannot tell it from a job that turn started. Such a job may wake less often than an independent one would.

Unit tests cover independent fan-out, fan-out from a woken turn, the depth limit on a chain, chain end on user input, plugin input that does not end the chain, a discarded notice, and unowned jobs. The keyless ACP scenario `background-job-wake-fanout` replays four staggered background jobs through the assembled application and waits for the fourth wake turn to close; with the per-owner counter that turn never opens.

This note partially supersedes the wake-budget paragraphs of [the completion-wake note](../feature/2026-08-11-background-job-completion-wakes-an-idle-owner.md), which remains current for the wake-versus-inject decision.
