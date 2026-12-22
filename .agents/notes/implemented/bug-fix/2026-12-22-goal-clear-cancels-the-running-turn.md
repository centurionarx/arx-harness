# Agent Note: Clearing an active goal cancels the running turn

Status: implemented

## Problem

A human clears a goal through the Web goal bar, the `goal.clear` API, or `/goal clear`. All three call `GoalService.clear`, which only wrote the tombstone and disarmed continuation. The running turn went on, although [pausing the same goal stops it](2026-12-08-goal-pause-cancels-the-running-turn.md).

In a direct human turn the clear could also be undone. The [goal tools](../feature/2026-07-19-model-facing-goal-tools.md) allow `create_goal` when the open turn holds a direct human message, and the message that opened the turn satisfies that rule although the human wrote it before clearing. With the real agent loop, a turn that created a goal and was cleared through the Remote endpoint went on to call `get_goal` and `create_goal`, ended `completed`, and the [round driver](../feature/2026-07-19-same-session-goal-round-driver.md) then admitted rounds of the new goal. An automatic goal round cannot create a goal, but it still ran to its end after the clear.

## Decision

- [`GoalService.clear`](../../../../packages/goal/goal/src/index.ts) commits the tombstone and then, when the cleared goal was `active` and the agent is a `running` runtime root, calls `agent.cancel({ kind: 'user' }, { keepInbox: true })`. The terms are those of `pause`: a rejected ref cancels nothing, pending inbox input stays queued, a live child agent keeps its turn, and the cancelled turn can be a human turn unrelated to the goal.
- Clearing a `paused`, `blocked`, or `complete` goal leaves the running turn untouched. `pause` accepts only an active goal, so both controls stop work under the same condition. A human who paused a goal, asked an unrelated question, and then removed the paused goal would otherwise lose the answer. An active goal that a stop request only disarmed still counts as active, so clearing it cancels the turn, as pausing it does.
- The [goal tools](../../../../packages/goal/tool-goal/src/authority.ts) count a human message as authority only when it follows the last clear in the open turn. A turn that survives the clear, because the model itself had paused, blocked, or completed the goal, therefore cannot create it again; a human message steered in after the clear restores the authority. Only human controls clear a goal, so the existing `goal/change` tombstone identifies the revocation and no event changes.
- The `goal/changed` notification of a cancelling clear carries `cancelsRunningTurn`. The round driver otherwise answers the `aborted` ending by pausing or disarming whatever goal is current at the next idle edge, which would stop a goal the human creates while the cancelled turn is still ending.
- The behavior belongs to the existing `clear` verb and its `@Remote('clear')` export, so the Web goal bar, the API proxy's `goal.clear`, and `/goal clear` receive it without a change to their own call sites.
- No phase-only clear exists, because no model tool or policy clears a goal. A plugin that clears an active goal from inside a running turn of a root agent ends that turn.
- The Client [connection fixture](../../../../packages/client/connection/src/client/fixture.ts) mirrors the host: an accepted `goals/clear` of an active goal interrupts its replayed turn.

## Testing

[`user-pause.spec.ts`](../../../../packages/goal/goal-round-driver/tests/user-pause.spec.ts) mounts the real agent loop, goal service, goal tools, `/goal` command, and round driver with only the model scripted. For both the Remote `clear` endpoint and `/goal clear` it proves that a clear during the human turn that created the goal aborts that turn before the scripted `create_goal` runs, and that a clear during an automatic round aborts the round and schedules no further one. It also proves that a goal created while the cancelled round or human turn is still ending stays armed, and that clearing an already paused goal keeps the running human turn. All of these except the last fail on the previous implementation. A further case has the model pause the goal in the turn that created it; after the human clears it, the scripted `create_goal` is refused and the turn completes. The goal service suite covers the idle, stale-ref, stopped-phase, and child-agent branches, and the goal tool suite covers the authority a newer human message restores.

The keyless Web journey [`goal-stop-running-turn.e2e.ts`](../../../../apps/web/tests/goal-stop-running-turn.e2e.ts) runs once per control. For the clear it clicks the goal bar's clear control while a model call is open, pins the session log projection, and checks that the bar is gone.

## Alternatives considered

- **Cancel the running turn whatever the phase of the cleared goal.** Rejected, because it discards the answer to an unrelated question.
- **Only revoke the message authority, without cancelling.** Rejected. The turn would go on with the work the human stopped.
- **Cancel on a human `complete` as well.** Not adopted. No button or command completes a goal; only the `goal.complete` API and the Remote endpoint reach the verb, and the model's own completion must keep its turn to report the result.

## Consequences

- A human clear of an active goal stops the agent's work at once on all three entry points, and the model cannot create the goal again in the turn that was running.
- When the model itself pauses, blocks, or completes a goal and its turn is still running, a human clear at that moment does not stop the turn.
- The message authority follows admission order. A human message steered in before the clear but admitted after it still authorizes a goal change in a turn that survives the clear.
- A goal the human creates with `/goal` after the clear, in the turn that survives it, cannot be completed or blocked in that turn; its first automatic round has that authority.
- A stop request issued after a clear and a new goal, while the cancelled turn is still ending, does not disarm the new goal. The pause decision records the same limit for a resume.
- `complete` and `edit` from a human control leave the running turn untouched.
